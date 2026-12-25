/**
 * LLM tool proposer — authors a candidate tool with the agent's own model from a
 * REDACTED scenario view (capability + visible cases only; never the held-out
 * cases). The behavioural held-out gate validates every draft, so even a gamed or
 * broken draft is caught — the LLM is a generator, not a trusted oracle.
 *
 * Lazy + graceful: if no provider is configured the proposer declines (null) and
 * the engine simply finds no proposal.
 *
 * Two opt-in ideas taken from ShinkaEvolve (Sakana AI, Apache-2.0; ideas only, no
 * line copied): kept tools of other scenarios as prompt inspirations
 * (CODEBUDDY_SELF_IMPROVE_TOOL_INSPIRATIONS) and `draft()` with a repair turn used
 * by the engine's bounded repair (CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR). Off ⇒ the
 * prompt and the single chat call are byte-identical.
 *
 * @module agent/self-improvement/llm-tool-proposer
 */

import { AUTHORED_LANGUAGES, toAuthoredName, type AuthoredToolSpec } from './authored-tool-runtime.js';
import { resolveToolInspirationCount } from './tool-evolution-options.js';
import {
  formatInspirationSection,
  loadToolInspirationInputs,
  selectToolInspirations,
  type ToolInspiration,
  type ToolInspirationInputs,
} from './tool-inspirations.js';
import type { ProposerScenarioView, ToolDraftResult, ToolProposer, ToolRepairRequest } from './tool-proposer.js';
import type { ToolProposal } from './tool-types.js';
import type { ExecuteCodeLanguage } from '../../tools/execute-code-runner.js';

interface MinimalClient {
  chat(
    messages: Array<{ role: string; content: string }>,
    tools?: unknown[],
  ): Promise<{ choices?: Array<{ message?: { content?: string | null } }> }>;
}

export function buildToolDraftPrompt(view: ProposerScenarioView, inspirations: ToolInspiration[] = []): string {
  const examples = view.visibleCases
    .map(
      (c, i) =>
        `  ${i + 1}. input ${JSON.stringify(c.input)} → output must equal ${JSON.stringify(c.expectedOutput)}`,
    )
    .join('\n');
  return [
    `Author a small, self-contained tool for this capability:`,
    `  ${view.capability}`,
    ``,
    `Example behaviour (these are ONLY examples — the tool must GENERALIZE to any valid input;`,
    `do NOT hardcode these outputs, that will be rejected by a held-out check):`,
    examples,
    ``,
    `The tool runs as a standalone script: it reads its arguments as JSON from the`,
    `environment variable CODEBUDDY_TOOL_INPUT and prints ONLY its result to stdout.`,
    `It must not touch the network or the filesystem.`,
    ``,
    ...formatInspirationSection(inspirations),
    `Return ONLY a JSON object (no prose, no code fence) with exactly these fields:`,
    `{"name": "<short_snake_case>", "description": "<one line>",`,
    ` "params": <JSON Schema for the input object>,`,
    ` "language": "javascript" | "python",`,
    ` "code": "<the full script source>"}`,
  ].join('\n');
}

const REPAIR_FEEDBACK_MAX_LINES = 8;
const REPAIR_FEEDBACK_MAX_CHARS = 300;

/** Follow-up turn asking the model to fix a refused draft (pre-check feedback only). */
export function buildToolRepairPrompt(repair: ToolRepairRequest): string {
  const lines = repair.feedback
    .slice(0, REPAIR_FEEDBACK_MAX_LINES)
    .map((f) => `- ${f.length > REPAIR_FEEDBACK_MAX_CHARS ? `${f.slice(0, REPAIR_FEEDBACK_MAX_CHARS)}…` : f}`);
  return [
    `Your previous draft was refused by the pre-checks (repair attempt ${repair.attempt}):`,
    ...lines,
    ``,
    `Fix these problems. Keep the tool GENERAL: do not hardcode the example outputs.`,
    `Return ONLY the corrected JSON object with the same fields (no prose, no code fence).`,
  ].join('\n');
}


/** Extract the first balanced top-level JSON object from a model response. */
function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Precise reason why `parseToolDraft` refused an answer, for the repair turn. Small
 * local models often leave a regex `\s` unescaped inside the JSON string (observed
 * with qwen2.5:3b-instruct on 12/10/2026); a generic "not JSON" never fixes that.
 */
export function explainToolDraftFailure(text: string): string {
  const json = extractJsonObject(text);
  if (!json) return 'no JSON object found in the answer (answer with the JSON object only, no prose)';
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json) as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const hint = /escape/i.test(message)
      ? ' — inside a JSON string every backslash must be doubled (write \\\\s for the regex \\s)'
      : '';
    return `invalid JSON: ${message}${hint}`;
  }
  const missing = ['name', 'description', 'code'].filter((k) => !String(raw[k] ?? '').trim());
  if (missing.length > 0) return `missing or empty field(s): ${missing.join(', ')}`;
  const language = String(raw.language ?? 'javascript').toLowerCase();
  if (!AUTHORED_LANGUAGES.includes(language as ExecuteCodeLanguage)) {
    return `unsupported language "${language}" (use ${AUTHORED_LANGUAGES.join(' or ')})`;
  }
  return 'the JSON object could not be turned into a tool';
}

/** Parse + validate a model draft into an AuthoredToolSpec, or null. */
export function parseToolDraft(text: string): AuthoredToolSpec | null {
  const json = extractJsonObject(text);
  if (!json) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  const name = String(raw.name ?? '').trim();
  const description = String(raw.description ?? '').trim();
  const code = typeof raw.code === 'string' ? raw.code : '';
  const language = String(raw.language ?? 'javascript').toLowerCase() as ExecuteCodeLanguage;
  if (!name || !description || !code.trim()) return null;
  if (!AUTHORED_LANGUAGES.includes(language)) return null;
  const parameters =
    raw.params && typeof raw.params === 'object'
      ? (raw.params as Record<string, unknown>)
      : { type: 'object', properties: {} };
  return { name: toAuthoredName(name), description, parameters, language, code };
}

export interface LlmToolProposerOptions {
  /** Override the chat client (tests). Defaults to provider-detected CodeBuddyClient. */
  client?: MinimalClient | null;
  /** Inspirations per draft; defaults to CODEBUDDY_SELF_IMPROVE_TOOL_INSPIRATIONS (0 = off). */
  inspirationCount?: number;
  /** Kept tools + archive to pick inspirations from (tests). Read only when inspirations are on. */
  inspirationSource?: () => Promise<ToolInspirationInputs>;
  /** Workspace of the default inspiration source (default cwd, like the engine's archive). */
  workDir?: string;
}

export class LlmToolProposer implements ToolProposer {
  private clientPromise: Promise<MinimalClient | null> | null;

  constructor(private readonly options: LlmToolProposerOptions = {}) {
    this.clientPromise = options.client !== undefined ? Promise.resolve(options.client) : null;
  }

  private getClient(): Promise<MinimalClient | null> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        try {
          const { createAuxiliaryClient } = await import('../../providers/auxiliary-llm.js');
          return createAuxiliaryClient('tools') as unknown as MinimalClient;
        } catch {
          return null;
        }
      })();
    }
    return this.clientPromise;
  }

  async propose(view: ProposerScenarioView): Promise<ToolProposal | null> {
    return (await this.draft(view)).proposal;
  }

  async draft(view: ProposerScenarioView, repair?: ToolRepairRequest): Promise<ToolDraftResult> {
    const client = await this.getClient();
    if (!client) return { proposal: null };
    try {
      const prompt = buildToolDraftPrompt(view, await this.inspirationsFor(view));
      const messages = repair
        ? [
            { role: 'user', content: prompt },
            { role: 'assistant', content: repair.previousDraft },
            { role: 'user', content: buildToolRepairPrompt(repair) },
          ]
        : [{ role: 'user', content: prompt }];
      const response = await client.chat(messages, []);
      const text = response?.choices?.[0]?.message?.content?.trim();
      if (!text) return { proposal: null, rawDraft: '', parseError: 'the answer was empty' };
      const spec = parseToolDraft(text);
      if (!spec) return { proposal: null, rawDraft: text, parseError: explainToolDraftFailure(text) };
      const id = repair ? `llm-tool:${view.id}:repair-${repair.attempt}` : `llm-tool:${view.id}`;
      return { proposal: { id, targetScenarioId: view.id, spec }, rawDraft: text };
    } catch {
      return { proposal: null };
    }
  }

  /** Off (count 0) ⇒ the source is never read. Fail-open: an unreadable store gives none. */
  private async inspirationsFor(view: ProposerScenarioView): Promise<ToolInspiration[]> {
    const count = this.options.inspirationCount ?? resolveToolInspirationCount();
    if (count <= 0) return [];
    try {
      const source = this.options.inspirationSource ?? (() => loadToolInspirationInputs(this.options.workDir));
      return selectToolInspirations(await source(), view.id, count);
    } catch {
      return [];
    }
  }
}
