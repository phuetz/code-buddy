/**
 * Enterprise-grade Smart Context Compaction System
 *
 * Intelligently reduces conversation history while preserving essential context:
 * - Provider-specific message validation (Gemini/Anthropic/OpenAI have different rules)
 * - Channel-based history limits (DM vs group contexts)
 * - Token verification after compaction
 * - Multi-stage compaction strategies
 */

import { EventEmitter } from 'events';
import { logger } from '../utils/logger.js';
import type { CodeBuddyMessage } from '../codebuddy/client.js';
import { repairToolCallPairs } from './transcript-repair.js';
import { lastTurnStart, recentStart, partitionHistory } from './turn-boundary.js';
import { wireCompactionProgress } from './progress-compaction-bridge.js';
import { isFailedToolResultContent } from './enhanced-compression.js';
import { estimateImageUrlTokens, textFromMessageContent } from './token-counter.js';
import { getModelToolConfig } from '../config/model-tools.js';

// ============================================================================
// Types & Interfaces
// ============================================================================

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export type Provider = 'openai' | 'anthropic' | 'gemini' | 'grok' | 'ollama' | 'lmstudio';

export type ChannelType = 'dm' | 'group' | 'api' | 'cli';

export interface CompactionConfig {
  /** Maximum tokens allowed after compaction */
  maxTokens: number;
  /** Target token count (aim for this after compaction) */
  targetTokens?: number;
  /** Provider for validation rules */
  provider: Provider;
  /** Channel type for history limits */
  channelType: ChannelType;
  /** Custom instructions for summarization */
  customInstructions?: string;
  /** Minimum messages to keep */
  minMessages?: number;
  /** Whether to preserve system message */
  preserveSystem?: boolean;
  /** Whether to preserve tool calls */
  preserveToolCalls?: boolean;
}

export interface CompactionResult {
  success: boolean;
  originalTokens: number;
  compactedTokens: number;
  messagesRemoved: number;
  strategy: CompactionStrategy;
  error?: string;
}

export type CompactionStrategy =
  | 'none'           // No compaction needed
  | 'truncate'       // Remove oldest messages
  | 'summarize'      // Summarize older messages
  | 'hybrid'         // Combination of strategies
  | 'aggressive';    // Maximum compression

export interface ProviderRules {
  /** Maximum consecutive messages of same role */
  maxConsecutiveSameRole: number;
  /** Whether tool results must follow tool calls */
  toolResultMustFollowCall: boolean;
  /** Whether empty content is allowed */
  allowEmptyContent: boolean;
  /** Maximum message content length */
  maxContentLength: number;
  /** Required message patterns */
  patterns: {
    mustStartWith?: 'system' | 'user';
    mustEndWith?: 'user' | 'assistant';
  };
}

// ============================================================================
// Provider-Specific Rules
// ============================================================================

const PROVIDER_RULES: Record<Provider, ProviderRules> = {
  openai: {
    maxConsecutiveSameRole: 1,
    toolResultMustFollowCall: true,
    allowEmptyContent: true,
    maxContentLength: 128000,
    patterns: {},
  },
  anthropic: {
    maxConsecutiveSameRole: 1,
    toolResultMustFollowCall: true,
    allowEmptyContent: false,
    maxContentLength: 200000,
    patterns: {
      mustStartWith: 'user',
    },
  },
  gemini: {
    maxConsecutiveSameRole: 1,
    toolResultMustFollowCall: true,
    allowEmptyContent: false,
    maxContentLength: 1000000,
    patterns: {
      mustStartWith: 'user',
    },
  },
  grok: {
    maxConsecutiveSameRole: 1,
    toolResultMustFollowCall: true,
    allowEmptyContent: true,
    maxContentLength: 131072,
    patterns: {},
  },
  ollama: {
    maxConsecutiveSameRole: 10, // More lenient
    toolResultMustFollowCall: false,
    allowEmptyContent: true,
    maxContentLength: 32000,
    patterns: {},
  },
  lmstudio: {
    maxConsecutiveSameRole: 10,
    toolResultMustFollowCall: false,
    allowEmptyContent: true,
    maxContentLength: 32000,
    patterns: {},
  },
};

// ============================================================================
// Channel-Based History Limits
// ============================================================================

const CHANNEL_HISTORY_LIMITS: Record<ChannelType, { maxTurns: number; maxTokens: number }> = {
  dm: { maxTurns: 50, maxTokens: 32000 },
  group: { maxTurns: 20, maxTokens: 16000 },
  api: { maxTurns: 100, maxTokens: 64000 },
  cli: { maxTurns: 100, maxTokens: 64000 },
};

// ============================================================================
// Smart Compaction Engine
// ============================================================================

export class SmartCompactionEngine extends EventEmitter {
  private config: CompactionConfig;
  private rules: ProviderRules;
  private channelLimits: { maxTurns: number; maxTokens: number };

  constructor(config: CompactionConfig) {
    super();
    this.config = {
      minMessages: 4,
      preserveSystem: true,
      preserveToolCalls: true,
      ...config,
    };
    this.rules = PROVIDER_RULES[config.provider];
    this.channelLimits = CHANNEL_HISTORY_LIMITS[config.channelType];
  }

  /**
   * Main compaction entry point
   */
  async compact(messages: Message[]): Promise<{ messages: Message[]; result: CompactionResult }> {
    const startTime = Date.now();
    const originalTokens = this.estimateTokens(messages);

    this.emit('compaction:start', { messageCount: messages.length, tokens: originalTokens });

    // 1. Validate and sanitize messages
    let processed = this.sanitizeMessages(messages);

    // 2. Check if compaction is needed
    const targetTokens = this.config.targetTokens || this.config.maxTokens * 0.8;
    if (originalTokens <= targetTokens) {
      return {
        messages: processed,
        result: {
          success: true,
          originalTokens,
          compactedTokens: originalTokens,
          messagesRemoved: 0,
          strategy: 'none',
        },
      };
    }

    // 3. Determine compaction strategy
    const strategy = this.determineStrategy(originalTokens, targetTokens);
    this.emit('compaction:strategy', { strategy });

    // 4. Apply compaction
    let result: CompactionResult;

    switch (strategy) {
      case 'truncate':
        processed = this.truncateMessages(processed, targetTokens);
        break;
      case 'summarize':
        processed = await this.summarizeMessages(processed, targetTokens);
        break;
      case 'hybrid':
        processed = await this.hybridCompaction(processed, targetTokens);
        break;
      case 'aggressive':
        processed = await this.aggressiveCompaction(processed);
        break;
    }

    const compactedTokens = this.estimateTokens(processed);

    result = {
      success: compactedTokens <= this.config.maxTokens,
      originalTokens,
      compactedTokens,
      messagesRemoved: Math.max(0, messages.length - processed.length),
      strategy,
    };

    if (!result.success) {
      result.error = `Compaction insufficient: ${compactedTokens} > ${this.config.maxTokens}`;
    }

    this.emit('compaction:complete', {
      ...result,
      durationMs: Date.now() - startTime,
    });

    return { messages: processed, result };
  }

  /**
   * Sanitize messages according to provider rules
   */
  sanitizeMessages(messages: Message[]): Message[] {
    // Null content is normal on parallel tool requests. Repair before any
    // filtering, and never merge the active request into an earlier one.
    const canonical = repairToolCallPairs(messages as CodeBuddyMessage[]) as Message[];
    const start = lastTurnStart(canonical);
    const active = canonical.slice(start);
    let sanitized = canonical.slice(0, start);

    // 1. Remove empty content if not allowed
    if (!this.rules.allowEmptyContent) {
      sanitized = sanitized.filter(m => m.tool_calls?.length || m.role === 'tool' || (m.content !== null && m.content !== ''));
    }

    // 2. Merge consecutive same-role messages
    sanitized = this.mergeConsecutiveMessages(sanitized);

    // 3. Truncate overly long messages
    sanitized = sanitized.map(m => ({
      ...m,
      content: m.content && m.content.length > this.rules.maxContentLength
        ? m.content.slice(0, this.rules.maxContentLength) + '... [truncated]'
        : m.content,
    }));

    // 4. Ensure correct start/end patterns
    sanitized = this.ensureMessagePatterns([...sanitized, ...active]);

    return sanitized;
  }

  /**
   * Merge consecutive messages from the same role
   */
  private mergeConsecutiveMessages(messages: Message[]): Message[] {
    const result: Message[] = [];

    for (const message of messages) {
      const last = result[result.length - 1];

      if (last && last.role === message.role && message.role !== 'system' && message.role !== 'tool' && !message.tool_calls && !last.tool_calls) {
        // Merge content
        last.content = `${last.content || ''}\n\n${message.content || ''}`.trim();
      } else {
        result.push({ ...message });
      }
    }

    return result;
  }

  private ensureMessagePatterns(messages: Message[]): Message[] {
    const result = [...messages];
    const { patterns } = this.rules;

    // Ensure correct starting message
    if (patterns.mustStartWith === 'user') {
      const first = result.findIndex(message => message.role !== 'system');
      if (first >= 0 && result[first]?.role !== 'user') {
        result.splice(first, 0, { role: 'user', content: '[Conversation continued]' });
      }
    }

    return result;
  }

  /**
   * Determine the best compaction strategy
   */
  private determineStrategy(currentTokens: number, targetTokens: number): CompactionStrategy {
    const reduction = currentTokens - targetTokens;
    const reductionRatio = reduction / currentTokens;

    if (reductionRatio < 0.2) {
      return 'truncate';
    } else if (reductionRatio < 0.5) {
      return 'hybrid';
    } else if (reductionRatio < 0.7) {
      return 'summarize';
    } else {
      return 'aggressive';
    }
  }

  /**
   * Truncate oldest messages to fit token limit
   */
  private truncateMessages(messages: Message[], targetTokens: number): Message[] {
    let tokens = 0;
    let count = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      tokens += this.estimateMessageTokens(messages[i]!);
      if (tokens > targetTokens && count >= (this.config.minMessages ?? 4)) break;
      count++;
    }
    const { conversation, restoreCompacted } = partitionHistory(messages);
    const tail = conversation.slice(recentStart(conversation, count));
    const result = restoreCompacted(tail);
    if (this.config.preserveSystem) return result;
    const active = lastTurnStart(result);
    return result.filter((m, i) => i >= active || m.role !== 'system');
  }

  /**
   * Summarize older messages
   */
  private async summarizeMessages(messages: Message[], _targetTokens: number): Promise<Message[]> {
    // Keep recent messages
    const recentCount = Math.max(this.config.minMessages || 4, 10);
    const start = recentStart(messages, recentCount);
    const recent = messages.slice(start);
    const toSummarize = messages.slice(0, start);

    if (toSummarize.length === 0) {
      return messages;
    }

    // Create summary of older messages
    const summary = await this.createSummary(toSummarize.filter(m => m.role !== 'system'));

    // Build result
    const result: Message[] = [];

    if (this.config.preserveSystem) result.push(...toSummarize.filter(m => m.role === 'system'));

    // Add summary as user message
    result.push({
      role: 'user',
      content: `[Previous conversation summary: ${summary}]`,
    });

    // Add assistant acknowledgment
    result.push({
      role: 'assistant',
      content: 'I understand the context from our previous conversation. How can I help you now?',
    });

    result.push(...recent);

    return result;
  }

  /**
   * Hybrid compaction: truncate + summarize
   */
  private async hybridCompaction(messages: Message[], targetTokens: number): Promise<Message[]> {
    // First, try truncation
    let result = this.truncateMessages(messages, targetTokens * 1.2);
    let tokens = this.estimateTokens(result);

    // If still over, summarize
    if (tokens > targetTokens) {
      result = await this.summarizeMessages(result, targetTokens);
    }

    return result;
  }

  /**
   * Aggressive compaction: maximum compression
   */
  private async aggressiveCompaction(messages: Message[]): Promise<Message[]> {
    const result: Message[] = [];

    // Preserve the active exchange even when it exceeds the budget.
    const start = lastTurnStart(messages);
    if (this.config.preserveSystem) {
      result.push(...messages.slice(0, start).filter(m => m.role === 'system'));
    }
    const older = messages.slice(0, start).filter(m => m.role !== 'system');
    if (!older.length) return [...result, ...messages.slice(start)];
    const summary = await this.createSummary(older);

    result.push({
      role: 'user',
      content: `[Conversation context: ${summary}]\n\nPlease continue from where we left off.`,
    });

    result.push({
      role: 'assistant',
      content: 'I have the context. What would you like me to do next?',
    });

    return [...result, ...messages.slice(start)];
  }

  /**
   * Create a summary of messages using an LLM if available, fallback to basic logic
   */
  private async createSummary(messages: Message[]): Promise<string> {
    // Extract key points
    const points: string[] = [];

    for (const msg of messages) {
      const contentText = textFromMessageContent(msg.content);
      if (!contentText && !msg.tool_calls) continue;

      // Extract tool calls
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          points.push(`Used tool: ${tc.function.name}`);
        }
      }

      // Extract key content (first sentence or 100 chars)
      const content = contentText.trim();
      if (content.length > 0) {
        const firstSentence = content.match(/^[^.!?]*[.!?]/)?.[0] || content.slice(0, 100);
        if (msg.role === 'user') {
          points.push(`User asked about: ${firstSentence}`);
        } else if (msg.role === 'assistant') {
          points.push(`Assistant: ${firstSentence}`);
        }
      }
    }

    const basicSummary = [...new Set(points)].slice(-10).join('. ');

    // Manus AI error preservation: failed tool attempts must SURVIVE this
    // fallback compaction (error context-length retry path) so the agent
    // doesn't blindly retry a call it already knows is broken. Built the same
    // way as ContextManagerV2.createSummary — shared `isFailedToolResultContent`
    // predicate, attributed to the tool via tool_call_id, bounded to the last N
    // failures and truncated per entry — and appended AFTER the summary body so
    // it can't be crowded out (whether the body is extractive or LLM-rewritten).
    const failuresSection = this.buildFailedToolAttemptsSection(messages);

    // Résumé LLM uniquement sur la session ou un rôle explicite. Une clé Gemini
    // présente dans l'environnement ne doit pas emporter l'historique ailleurs.
    try {
      const { clientFromDecision, resolveAuxiliaryLlm } = await import('../providers/auxiliary-llm.js');
      const decision = resolveAuxiliaryLlm({ role: 'compression', allowAmbient: false });
      const prompt = `Summarize the following chat history densely in one short paragraph. Focus on the core problem, tools used, and final resolution. Do not include pleasantries. If a "Failed tool attempts (do not retry)" section is present, preserve it verbatim at the end.\n\nChat History:\n${basicSummary}`;
      const messages = [{ role: 'user' as const, content: prompt }];
      let summary: string | null = null;
      if (decision.status !== 'blocked' && process.env.CODEBUDDY_LOCAL_SUBTASKS === 'true') {
        const { tryLocalSubtask } = await import('../providers/local-subtasks.js');
        summary = await tryLocalSubtask(messages);
      }
      if (!summary) {
        const client = clientFromDecision(decision);
        const raw = (await client?.chat(messages))?.choices[0]?.message?.content;
        summary = typeof raw === 'string' ? raw.trim() : null;
      }
      if (summary) return failuresSection ? `${summary}\n${failuresSection}` : summary;
    } catch (_e) {
        logger.debug("LLM summarization failed, falling back to basic summary");
    }

    return failuresSection ? `${basicSummary}\n${failuresSection}` : basicSummary;
  }

  /**
   * Build the bounded "Failed tool attempts (do not retry):" section from the
   * failed `role:'tool'` results in the message window, attributing each to the
   * tool that produced it. Returns '' when there are no failures (no parasitic
   * empty section). Mirrors ContextManagerV2.createSummary for consistency.
   */
  private buildFailedToolAttemptsSection(messages: Message[]): string {
    const MAX_PRESERVED_TOOL_FAILURES = 5;
    const MAX_TOOL_FAILURE_CHARS = 200;

    // Map tool_call_id -> function name from assistant tool_calls (these
    // messages may have null content, so this pass is independent of the
    // content-gated extraction loop above).
    const toolNameById = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc && tc.type === 'function' && typeof tc.id === 'string') {
            toolNameById.set(tc.id, tc.function.name);
          }
        }
      }
    }

    const failedAttempts: string[] = [];
    for (const msg of messages) {
      if (msg.role !== 'tool') continue;
      const content = textFromMessageContent(msg.content);
      if (!content || !isFailedToolResultContent(content)) continue;
      const id = msg.tool_call_id;
      const name = (id ? toolNameById.get(id) : undefined) ?? 'tool';
      const snippet = content.replace(/\s+/g, ' ').trim().slice(0, MAX_TOOL_FAILURE_CHARS);
      failedAttempts.push(`- ${name}: ${snippet}`);
    }

    if (failedAttempts.length === 0) return '';
    return [
      'Failed tool attempts (do not retry):',
      ...failedAttempts.slice(-MAX_PRESERVED_TOOL_FAILURES),
    ].join('\n');
  }

  /**
   * Estimate tokens for messages
   */
  estimateTokens(messages: Message[]): number {
    return messages.reduce((sum, m) => sum + this.estimateMessageTokens(m), 0);
  }

  /**
   * Estimate tokens for a single message
   */
  private estimateMessageTokens(message: Message): number {
    let tokens = 4; // Base overhead per message

    const text = textFromMessageContent(message.content);
    if (text) {
      // Rough estimate: ~4 chars per token
      tokens += Math.ceil(text.length / 4);
    }
    tokens += estimateImageUrlTokens(message.content);

    if (message.tool_calls) {
      for (const tc of message.tool_calls) {
        tokens += 10; // Function call overhead
        tokens += Math.ceil(tc.function.arguments.length / 4);
      }
    }

    return tokens;
  }

  /**
   * Apply channel-specific limits
   */
  limitByChannel(messages: Message[]): Message[] {
    const { maxTurns } = this.channelLimits;

    let start = lastTurnStart(messages);
    let remaining = maxTurns - 1;
    for (let i = start - 1; i >= 0 && remaining > 0; i--) {
      if (messages[i]?.role === 'user') {
        start = i;
        remaining--;
      }
    }
    const messagesToKeep = messages.filter((m, i) => i >= start || m.role === 'system');
    return messagesToKeep;
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<CompactionConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.provider) {
      this.rules = PROVIDER_RULES[config.provider];
    }
    if (config.channelType) {
      this.channelLimits = CHANNEL_HISTORY_LIMITS[config.channelType];
    }
  }

  /**
   * Get current configuration
   */
  getConfig(): CompactionConfig {
    return { ...this.config };
  }
}

// ============================================================================
// Singleton & Convenience Functions
// ============================================================================

let compactionEngineInstance: SmartCompactionEngine | null = null;

function resolveDefaultCompactionMaxTokens(): number {
  const model = process.env.GROK_MODEL?.trim() || process.env.CODEBUDDY_MODEL?.trim();
  if (model) {
    const window = getModelToolConfig(model).contextWindow;
    if (window && window > 0) return window;
  }
  return 128_000;
}

/** Default config used when the singleton is constructed without one. */
function defaultCompactionConfig(): CompactionConfig {
  return {
    maxTokens: resolveDefaultCompactionMaxTokens(),
    provider: 'openai',
    channelType: 'cli',
    preserveSystem: true,
    preserveToolCalls: true,
  };
}

export function getSmartCompactionEngine(config?: CompactionConfig): SmartCompactionEngine {
  if (!compactionEngineInstance) {
    compactionEngineInstance = new SmartCompactionEngine(config ?? defaultCompactionConfig());
    // Surface compaction as a progress task in any renderer (CLI / Cowork).
    wireCompactionProgress(compactionEngineInstance);
  } else if (config) {
    compactionEngineInstance.updateConfig(config);
  }
  return compactionEngineInstance;
}

export function resetSmartCompactionEngine(): void {
  compactionEngineInstance = null;
}

/**
 * Convenience function for quick compaction
 */
export async function compactMessages(
  messages: Message[],
  config: CompactionConfig
): Promise<{ messages: Message[]; result: CompactionResult }> {
  const engine = new SmartCompactionEngine(config);
  return engine.compact(messages);
}

/**
 * Convenience function to check if compaction is needed
 */
export function needsCompaction(messages: Message[], maxTokens: number): boolean {
  const engine = new SmartCompactionEngine({
    maxTokens,
    provider: 'grok',
    channelType: 'cli',
  });
  return engine.estimateTokens(messages) > maxTokens;
}
