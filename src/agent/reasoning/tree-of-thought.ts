import { sessionResource } from '../../providers/session-llm-route.js';
/**
 * Tree-of-Thought Reasoner
 *
 * High-level reasoning engine that uses MCTS with LLM integration
 * for solving complex problems through structured exploration.
 *
 * Based on:
 * - Tree of Thoughts (Yao et al., 2023)
 * - RethinkMCTS (arXiv 2409.09584)
 */

import { isTurnCancelled, TURN_CANCELLED_FEEDBACK } from '../../utils/turn-cancellation.js';
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import { logger } from "../../utils/logger.js";
import { CodeBuddyClient, CodeBuddyMessage } from "../../codebuddy/client.js";
import { requireModelForEndpoint } from "../../providers/auxiliary-llm.js";
import { ToolResult, getErrorMessage } from "../../types/index.js";
import {
  ThoughtNode,
  Problem,
  ReasoningResult,
  MCTSConfig,
  ExecutionResult,
  ThinkingMode,
  THINKING_MODE_CONFIG,
  DEFAULT_MCTS_CONFIG,
  CoTResult,
  CoTStep,
} from "./types.js";
import { createMCTS } from "./mcts.js";
import type { MCTSProgressEvent } from "./types.js";

/**
 * Format an MCTSProgressEvent into a human-readable progress line.
 */
function formatProgressEvent(event: MCTSProgressEvent): string {
  const prefix = {
    iteration: 'Iteration',
    expansion: 'Expanding',
    evaluation: 'Evaluating',
    refinement: 'Refining',
    solution_found: 'Solution found',
  }[event.type] ?? event.type;

  const score = event.bestScore > 0 ? ` (best: ${event.bestScore.toFixed(2)})` : '';
  const tokens = event.tokensUsed > 0 ? ` [~${event.tokensUsed} tokens]` : '';
  const msg = event.message ? ` — ${event.message}` : '';
  return `[${prefix}] iter=${event.iteration} nodes=${event.nodesCreated}/${event.nodesEvaluated}${score}${tokens}${msg}`;
}

/**
 * Configuration for the ToT reasoner
 */
export interface ToTConfig {
  mode: ThinkingMode;
  model?: string;
  temperature?: number;
  verbose?: boolean;
  executeCode?: boolean;
  /**
   * Maximum time per individual LLM rollout call, in milliseconds.
   * Prevents the MCTS search from hanging indefinitely on a slow or
   * unresponsive provider. Defaults to 60 s — a generous upper bound for
   * a single thought generation / evaluation / refinement call.
   */
  llmTimeoutMs?: number;
}

const DEFAULT_TOT_CONFIG: ToTConfig = {
  mode: "medium",
  temperature: 0.7,
  verbose: false,
  executeCode: true,
  llmTimeoutMs: 60_000,
};

/**
 * Tree-of-Thought Reasoner
 */
export class TreeOfThoughtReasoner extends EventEmitter {
  private client: CodeBuddyClient;
  private config: ToTConfig;
  private mctsConfig: MCTSConfig;
  private executeCommand?: (cmd: string) => Promise<ToolResult>;

  constructor(
    apiKey: string,
    baseURL?: string,
    config: Partial<ToTConfig> = {},
    executeCommand?: (cmd: string) => Promise<ToolResult>
  ) {
    super();
    this.config = { ...DEFAULT_TOT_CONFIG, ...config };
    this.mctsConfig = {
      ...DEFAULT_MCTS_CONFIG,
      ...THINKING_MODE_CONFIG[this.config.mode],
    };
    this.client = new CodeBuddyClient(
      apiKey,
      config.model || requireModelForEndpoint(baseURL, "reasoning"),
      baseURL,
      { enableFallbacks: false }
    );
    this.executeCommand = executeCommand;
  }

  /**
   * Invoke the LLM with a hard timeout.
   *
   * MCTS rollouts fan out to dozens of `client.chat()` calls (generate /
   * evaluate / refine thoughts). Without a per-call timeout, a single
   * slow or stuck provider response freezes the entire reasoning search
   * — and `/think deep` / `/think exhaustive` become uninterruptible.
   * We wrap each call in a `Promise.race` against a timer so the
   * generator can continue or fail gracefully after `llmTimeoutMs`.
   *
   * Throws a `reasoning:llm-timeout` error whose message the caller's
   * try/catch handles (all four reasoning methods already have a
   * try/catch with a sensible fallback).
   */
  private chatWithTimeout(
    messages: CodeBuddyMessage[],
    tools: Parameters<CodeBuddyClient['chat']>[1],
    opts?: Parameters<CodeBuddyClient['chat']>[2],
  ): Promise<Awaited<ReturnType<CodeBuddyClient['chat']>>> {
    const timeoutMs = this.config.llmTimeoutMs ?? 60_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`reasoning:llm-timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return Promise.race([
      this.client.chat(messages, tools, opts),
      timeoutPromise,
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Solve a problem using Tree-of-Thought reasoning
   */
  async solve(problem: Problem): Promise<ReasoningResult> {
    this.emit("reasoning:start", { problem });

    const mcts = createMCTS(this.mctsConfig, {
      generateThoughts: (node, prob) => this.generateThoughts(node, prob),
      evaluateThought: (node, prob) => this.evaluateThought(node, prob),
      executeCode: (code) => this.executeCodeSafely(code),
      refineThought: (node, feedback) => this.refineThought(node, feedback),
    });

    const result = await mcts.search(problem);

    this.emit("reasoning:complete", { result });

    if (this.config.verbose) {
      logger.debug("=== Reasoning Tree ===");
      logger.debug(mcts.formatTree());
    }

    return result;
  }

  /**
   * Solve a problem with streaming progress updates.
   *
   * Yields human-readable progress strings as MCTS explores the tree,
   * then returns the final ReasoningResult.
   */
  async *solveStreaming(
    problem: Problem,
  ): AsyncGenerator<string, ReasoningResult, undefined> {
    this.emit("reasoning:start", { problem });

    // Progress events are collected into a queue and drained by the generator
    const progressQueue: string[] = [];
    let resolveWaiting: (() => void) | null = null;

    const onProgress = (event: import('./types.js').MCTSProgressEvent): void => {
      const line = formatProgressEvent(event);
      progressQueue.push(line);
      if (resolveWaiting) {
        resolveWaiting();
        resolveWaiting = null;
      }
    };

    const configWithProgress: MCTSConfig = {
      ...this.mctsConfig,
      onProgress,
    };

    // The search runs beside the generator: closing the generator does not stop
    // it. Each step checks the turn, so a cancelled one makes no further call.
    const unlessCancelled = async <T>(step: () => Promise<T>): Promise<T> => {
      if (isTurnCancelled()) throw new Error(TURN_CANCELLED_FEEDBACK);
      return step();
    };
    const mcts = createMCTS(configWithProgress, {
      generateThoughts: (node, prob) => unlessCancelled(() => this.generateThoughts(node, prob)),
      evaluateThought: (node, prob) => unlessCancelled(() => this.evaluateThought(node, prob)),
      executeCode: (code) => unlessCancelled(() => this.executeCodeSafely(code)),
      refineThought: (node, feedback) => unlessCancelled(() => this.refineThought(node, feedback)),
    });

    // Start search in background
    let searchDone = false;
    let searchResult: ReasoningResult | null = null;
    let searchError: Error | null = null;

    const searchPromise = mcts.search(problem).then(
      (result) => { searchResult = result; searchDone = true; },
      (err) => { searchError = err instanceof Error ? err : new Error(String(err)); searchDone = true; },
    ).finally(() => {
      // Wake up the generator if it's waiting
      if (resolveWaiting) {
        resolveWaiting();
        resolveWaiting = null;
      }
    });

    // Yield progress events as they arrive
    while (!searchDone) {
      if (progressQueue.length > 0) {
        yield progressQueue.shift()!;
      } else {
        // Wait for next progress event or search completion
        await new Promise<void>((resolve) => { resolveWaiting = resolve; });
      }
    }

    // Drain remaining queued events
    while (progressQueue.length > 0) {
      yield progressQueue.shift()!;
    }

    // Ensure the promise is settled
    await searchPromise;

    if (searchError) {
      throw searchError;
    }

    const result = searchResult!;
    this.emit("reasoning:complete", { result });

    if (this.config.verbose) {
      logger.debug("=== Reasoning Tree ===");
      logger.debug(mcts.formatTree());
    }

    return result;
  }

  /**
   * Quick Chain-of-Thought reasoning (single pass)
   */
  async chainOfThought(problem: Problem): Promise<CoTResult> {
    const systemPrompt = `You are an expert problem solver. Think through problems step by step.

For each step:
1. State your current thought
2. Describe any action you would take
3. Note observations or results

Format each step as:
Step N: [Your thought]
Action: [What you do, if any]
Observation: [What you observe, if any]

After all steps, provide:
Final Answer: [Your solution]
Confidence: [0-100]%`;

    const userPrompt = `Problem: ${problem.description}

${problem.context ? `Context: ${problem.context}` : ""}
${problem.constraints?.length ? `Constraints:\n${problem.constraints.map(c => `- ${c}`).join("\n")}` : ""}

Think through this step by step:`;

    const messages: CodeBuddyMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    const response = await this.chatWithTimeout(messages, []);
    const content = response.choices[0]?.message?.content || "";

    return this.parseCoTResponse(content);
  }

  /**
   * Generate child thoughts for a node
   */
  private async generateThoughts(
    node: ThoughtNode,
    problem: Problem
  ): Promise<string[]> {
    const systemPrompt = `You are a problem-solving AI that generates multiple possible next steps.
Given the current state of reasoning, propose ${this.mctsConfig.expansionCount} different approaches.
Each approach should be a complete thought that advances toward solving the problem.
Be creative and consider different strategies.`;

    const userPrompt = `Problem: ${problem.description}

Current reasoning state:
${node.content}

Depth: ${node.depth}
Type: ${node.type}

Generate ${this.mctsConfig.expansionCount} different possible next steps.
Format each as a separate approach:

Approach 1:
[Your first approach]

Approach 2:
[Your second approach]

...`;

    const messages: CodeBuddyMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    try {
      const response = await this.chatWithTimeout(messages, [], {
        temperature: this.config.temperature,
      });

      const content = response.choices[0]?.message?.content || "";
      return this.parseApproaches(content);
    } catch (error) {
      logger.warn('LLM call failed during thought generation', { error: getErrorMessage(error) });
      // Return a single fallback thought so the search can continue
      return [`Continue analyzing: ${problem.description.slice(0, 200)}`];
    }
  }

  /**
   * Evaluate a thought node
   */
  private async evaluateThought(
    node: ThoughtNode,
    problem: Problem
  ): Promise<number> {
    const systemPrompt = `You are an evaluator for problem-solving approaches.
Rate the given thought on a scale of 0 to 1 based on:
- Correctness: Does it move toward solving the problem?
- Completeness: Does it consider all aspects?
- Feasibility: Can it be implemented?
- Clarity: Is it well-articulated?

Respond with ONLY a number between 0 and 1.`;

    const userPrompt = `Problem: ${problem.description}

Thought to evaluate:
${node.content}

Success criteria:
${problem.successCriteria?.map(c => `- ${c}`).join("\n") || "Solve the problem correctly"}

Rate this thought (0-1):`;

    const messages: CodeBuddyMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    try {
      const response = await this.chatWithTimeout(messages, [], {
        temperature: 0.1,
      });

      const content = response.choices[0]?.message?.content || "0.5";
      const score = parseFloat(content.match(/[\d.]+/)?.[0] || "0.5");

      return Math.max(0, Math.min(1, score));
    } catch (error) {
      logger.warn('LLM call failed during thought evaluation', { error: getErrorMessage(error) });
      // Return neutral score so the node isn't unfairly penalized or boosted
      return 0.5;
    }
  }

  /**
   * Execute code safely
   *
   * Writes code to a temporary file and executes it with `node`, avoiding
   * eval() and shell injection risks. The temp file is cleaned up afterward.
   */
  private async executeCodeSafely(code: string): Promise<ExecutionResult> {
    if (!this.config.executeCode || !this.executeCommand) {
      return {
        success: false,
        skipped: true,
        output: '[Code execution disabled]',
      };
    }

    // Write code to a temp file to avoid eval() and shell injection vectors.
    // Using a random UUID suffix ensures no collisions between concurrent executions.
    const tmpFile = path.join(os.tmpdir(), `codebuddy-tot-${randomUUID()}.js`);

    try {
      await fs.promises.writeFile(tmpFile, code, 'utf-8');

      const result = await this.executeCommand(`node ${tmpFile}`);

      return {
        success: result.success,
        output: result.output,
        error: result.error,
      };
    } catch (error) {
      return {
        success: false,
        error: getErrorMessage(error),
      };
    } finally {
      // Clean up temp file regardless of success or failure
      try {
        await fs.promises.unlink(tmpFile);
      } catch {
        // Ignore cleanup errors — file may not exist if writeFile failed
      }
    }
  }

  /**
   * Refine a thought based on feedback
   */
  private async refineThought(
    node: ThoughtNode,
    feedback: string
  ): Promise<string> {
    const systemPrompt = `You are an expert at improving solutions based on feedback.
Given a thought that didn't work as expected, provide an improved version.
Learn from the error and create a better approach.`;

    const userPrompt = `Original thought:
${node.content}

Feedback/Error:
${feedback}

Provide an improved version of this thought that addresses the feedback:`;

    const messages: CodeBuddyMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ];

    try {
      const response = await this.chatWithTimeout(messages, []);
      return response.choices[0]?.message?.content || node.content;
    } catch (error) {
      logger.warn('LLM call failed during thought refinement', { error: getErrorMessage(error) });
      // Return original content when refinement fails
      return node.content;
    }
  }

  /**
   * Parse approaches from LLM response
   */
  private parseApproaches(content: string): string[] {
    const approaches: string[] = [];

    // Try to parse "Approach N:" format
    const approachPattern = /Approach\s*\d+:\s*([\s\S]*?)(?=Approach\s*\d+:|$)/gi;
    let match;

    while ((match = approachPattern.exec(content)) !== null) {
      const approach = match[1]?.trim();
      if (approach) {
        approaches.push(approach);
      }
    }

    // If no approaches found, try numbered list
    if (approaches.length === 0) {
      const numberedPattern = /^\d+[.)]\s*([\s\S]*?)(?=^\d+[.)]|$)/gm;
      while ((match = numberedPattern.exec(content)) !== null) {
        const approach = match[1]?.trim();
        if (approach) {
          approaches.push(approach);
        }
      }
    }

    // If still nothing, split by paragraphs
    if (approaches.length === 0) {
      const paragraphs = content.split(/\n\n+/).filter(p => p.trim().length > 50);
      approaches.push(...paragraphs.slice(0, this.mctsConfig.expansionCount));
    }

    return approaches.slice(0, this.mctsConfig.expansionCount);
  }

  /**
   * Parse Chain-of-Thought response
   */
  private parseCoTResponse(content: string): CoTResult {
    const steps: CoTStep[] = [];

    // Parse steps
    const stepPattern = /Step\s*(\d+):\s*([\s\S]*?)(?=Step\s*\d+:|Final Answer:|$)/gi;
    let match;

    while ((match = stepPattern.exec(content)) !== null) {
      const stepNum = parseInt(match[1] ?? "", 10);
      const stepContent = (match[2] ?? "").trim();

      // Extract action and observation
      const actionMatch = stepContent.match(/Action:\s*([\s\S]*?)(?=Observation:|$)/i);
      const obsMatch = stepContent.match(/Observation:\s*([\s\S]*?)$/i);

      const thought = stepContent
        .replace(/Action:[\s\S]*$/i, "")
        .replace(/Observation:[\s\S]*$/i, "")
        .trim();

      steps.push({
        step: stepNum,
        thought,
        action: actionMatch?.[1]?.trim(),
        observation: obsMatch?.[1]?.trim(),
      });
    }

    // Parse final answer
    const answerMatch = content.match(/Final Answer:\s*([\s\S]*?)(?=Confidence:|$)/i);
    const confidenceMatch = content.match(/Confidence:\s*(\d+)/i);

    return {
      steps,
      finalAnswer: answerMatch?.[1]?.trim() || content,
      confidence: confidenceMatch?.[1]
        ? parseInt(confidenceMatch[1], 10) / 100
        : 0.5,
    };
  }

  /**
   * Set thinking mode
   */
  setMode(mode: ThinkingMode, mctsOverrides?: Partial<MCTSConfig>): void {
    this.config.mode = mode;
    this.mctsConfig = {
      ...DEFAULT_MCTS_CONFIG,
      ...THINKING_MODE_CONFIG[mode],
      ...mctsOverrides,
    };
  }

  /**
   * Get current configuration
   */
  getConfig(): ToTConfig {
    return { ...this.config };
  }

  /**
   * Format reasoning result for display
   */
  formatResult(result: ReasoningResult): string {
    let output = "\n" + "═".repeat(60) + "\n";
    output += "🧠 TREE-OF-THOUGHT REASONING RESULT\n";
    output += "═".repeat(60) + "\n\n";

    output += `Status: ${result.success ? "✅ Solution Found" : "❌ No Solution"}\n`;
    output += `Iterations: ${result.stats.iterations}\n`;
    output += `Nodes Created: ${result.stats.nodesCreated}\n`;
    output += `Nodes Evaluated: ${result.stats.nodesEvaluated}\n`;
    output += `Nodes Refined: ${result.stats.nodesRefined}\n`;
    output += `Max Depth: ${result.stats.maxDepthReached}\n`;
    output += `Best Score: ${result.stats.bestScore.toFixed(2)}\n`;
    output += `Time: ${(result.stats.totalTime / 1000).toFixed(2)}s\n\n`;

    if (result.solution) {
      output += "─".repeat(40) + "\n";
      output += "📋 SOLUTION:\n";
      output += "─".repeat(40) + "\n";
      output += result.solution.content + "\n\n";

      if (result.solution.metadata.codeGenerated) {
        output += "💻 Generated Code:\n";
        output += "```\n";
        output += result.solution.metadata.codeGenerated + "\n";
        output += "```\n\n";
      }
    }

    if (result.path.length > 0) {
      output += "─".repeat(40) + "\n";
      output += "🛤️  REASONING PATH:\n";
      output += "─".repeat(40) + "\n";
      result.path.forEach((node, i) => {
        output += `${i + 1}. [${node.type}] ${node.content.slice(0, 100)}...\n`;
        output += `   Score: ${node.score.toFixed(2)}\n`;
      });
      output += "\n";
    }

    if (result.alternatives.length > 0) {
      output += "─".repeat(40) + "\n";
      output += "🔄 ALTERNATIVES:\n";
      output += "─".repeat(40) + "\n";
      result.alternatives.forEach((alt, i) => {
        output += `${i + 1}. [Score: ${alt.score.toFixed(2)}] `;
        output += `${alt.content.slice(0, 80)}...\n`;
      });
    }

    output += "\n" + "═".repeat(60) + "\n";
    return output;
  }
}

/**
 * Create a ToT reasoner
 */
export function createTreeOfThoughtReasoner(
  apiKey: string,
  baseURL?: string,
  config: Partial<ToTConfig> = {},
  executeCommand?: (cmd: string) => Promise<ToolResult>
): TreeOfThoughtReasoner {
  return new TreeOfThoughtReasoner(apiKey, baseURL, config, executeCommand);
}

const reasoning = sessionResource<{ current?: TreeOfThoughtReasoner; target?: string }>(
  () => ({}), state => state.current?.removeAllListeners(),
);

export function getTreeOfThoughtReasoner(
  apiKey: string,
  baseURL?: string,
  config: Partial<ToTConfig> = {}
): TreeOfThoughtReasoner {
  // The session may have moved to another provider or model since the last call.
  const model = config.model || requireModelForEndpoint(baseURL, 'reasoning');
  const target = JSON.stringify([apiKey, baseURL, model]);
  const state = reasoning();
  if (!state.current || state.target !== target) {
    state.current?.removeAllListeners();
    state.current = createTreeOfThoughtReasoner(apiKey, baseURL, { ...config, model });
    state.target = target;
  } else if (config.mode) {
    state.current.setMode(config.mode);
  }
  return state.current;
}

export function resetTreeOfThoughtReasoner(): void {
  const state = reasoning();
  state.current?.removeAllListeners();
  delete state.current;
  delete state.target;
}
