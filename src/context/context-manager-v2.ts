import { isHeadlessProjectStateSuspended } from '../utils/headless-project-state.js';
/**
 * Advanced Context Manager for LLM conversations (Primary)
 *
 * This is the main context manager used by all agents (CodeBuddyAgent, BaseAgent).
 * For the server API routes, see context-manager-v3.ts.
 *
 * Implements multiple strategies based on research:
 * - Recurrent Context Compression (arxiv:2406.06110)
 * - Recursive Summarization (arxiv:2308.15022)
 * - Sliding Window Attention with Overlap
 * - Event-centric Memory (LoCoMo)
 * - Content-type-aware Compression
 * - Key Information Preservation
 */

import { truncateOutput } from '../utils/bounded-output.js';
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { CodeBuddyMessage } from '../codebuddy/client.js';
import { redactSecrets } from '../fleet/privacy-lint.js';
import { createTokenCounter, estimateImageUrlTokens, textFromMessageContent, TokenCounter } from './token-counter.js';
import { logger } from '../utils/logger.js';
import { getModelToolConfig } from '../config/model-tools.js';
import { DEFAULT_TOKENIZER_MODEL } from '../config/model-fallbacks.js';
import { RunStore } from '../observability/run-store.js';
import { partitionHistory, fitActiveRounds, lastTurnStart, recentStart } from './turn-boundary.js';
import { repairToolCallPairs } from './transcript-repair.js';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import {
  EnhancedContextCompressor,
  EnhancedCompressionConfig,
  isFailedToolResultContent,
  importantWindowMessages,
} from './enhanced-compression.js';
import { ImportanceScorer } from './importance-scorer.js';
import { computeAutoCompactThreshold } from './auto-compact-threshold.js';
import type {
  KeyInformation,
  ContextArchive,
  CompressionMetrics,
  CompressionResult,
  EnhancedCompressionResult,
} from './types.js';
import type { ContextEngine } from './context-engine.js';
import { isContextZoomEnabled, SegmentArchive } from './segment-archive.js';
import { getGlobalEventBus } from '../events/event-bus.js';
import type {
  ContextCompactionPayload,
  ContextCompactionReason,
} from '../events/types.js';
import { getUserHooksManager } from '../hooks/user-hooks.js';

// Lazy import memory monitor to avoid circular dependencies
let memoryMonitorModule: typeof import('../utils/memory-monitor.js') | null = null;
async function getMemoryMonitorModule() {
  if (!memoryMonitorModule) {
    memoryMonitorModule = await import('../utils/memory-monitor.js');
  }
  return memoryMonitorModule;
}

export interface ContextManagerConfig {
  baseURL?: string;
  /** Maximum tokens for the context window */
  maxContextTokens: number;
  /** Reserve tokens for model response */
  responseReserveTokens: number;
  /** Number of recent messages to always keep */
  recentMessagesCount: number;
  /** Enable automatic summarization */
  enableSummarization: boolean;
  /** Compression ratio target (e.g., 4 = compress to 1/4) */
  compressionRatio: number;
  /** Model name for token counting */
  model: string;
  /** Auto-compact threshold in tokens (like mistral-vibe's 200K) */
  autoCompactThreshold: number;
  /** Auto-compact threshold as percentage of context window (e.g., 80 = 80%). Overrides autoCompactThreshold if set. */
  autoCompactPercent?: number;
  /**
   * Phase post-audit (Claude Code source comparison): when `true`, use
   * the per-model adaptive buffer helper (`computeAutoCompactThreshold`)
   * INSTEAD of the percent/absolute logic. The helper subtracts a
   * model-specific buffer (e.g. 13K for Claude Sonnet, 8K for Haiku)
   * from `maxContextTokens` then optionally applies `autoCompactPercent`.
   * Default `false` to preserve the current backward-compatible behavior.
   */
  useAdaptiveBuffer?: boolean;
  /** Warning thresholds as percentages (e.g., [50, 75, 90]) */
  warningThresholds: number[];
  /** Enable context warnings */
  enableWarnings: boolean;
  /** Enable enhanced compression with key info preservation */
  enableEnhancedCompression: boolean;
  /** Configuration for enhanced compression */
  enhancedCompressionConfig?: Partial<EnhancedCompressionConfig>;
  /** Working directory used to load `.codebuddy/hooks.json`. */
  workingDirectory?: string;
}

export interface ContextStats {
  totalTokens: number;
  maxTokens: number;
  usagePercent: number;
  messageCount: number;
  summarizedSessions: number;
  isNearLimit: boolean;
  isCritical: boolean;
}

interface ConversationSummary {
  content: string;
  tokenCount: number;
  originalMessageCount: number;
  timestamp: Date;
}

export type ContextCompactionFailureCode =
  | 'CURRENT_REQUEST_EXCEEDS_BUDGET'
  | 'CURRENT_REQUEST_DROPPED'
  | 'COMPACTION_EXCEEDS_LIMIT';

/**
 * Typed compaction failure. `ok: false` tells the caller the provider call
 * must not proceed with a silently truncated or over-budget transcript.
 */
export class ContextCompactionError extends Error {
  readonly ok = false as const;
  readonly code: ContextCompactionFailureCode;
  readonly tokens: number;
  readonly limit: number;

  constructor(
    code: ContextCompactionFailureCode,
    tokens: number,
    limit: number,
    message?: string,
  ) {
    super(message ?? ContextCompactionError.defaultMessage(code, tokens, limit));
    this.name = 'ContextCompactionError';
    this.code = code;
    this.tokens = tokens;
    this.limit = limit;
  }

  static defaultMessage(
    code: ContextCompactionFailureCode,
    tokens: number,
    limit: number,
  ): string {
    if (code === 'CURRENT_REQUEST_EXCEEDS_BUDGET') {
      return (
        `Current user request exceeds the context budget ` +
        `(${tokens} tokens > ${limit} token limit). ` +
        `The request was not sent to the model because it cannot fit even alone.`
      );
    }
    if (code === 'CURRENT_REQUEST_DROPPED') {
      return (
        `Current user request was dropped during context compaction. ` +
        `The request was not sent to the model.`
      );
    }
    return (
      `Context compaction could not fit the conversation under the token limit ` +
      `(${tokens} tokens > ${limit} token limit). The request was not sent to the model.`
    );
  }
}

export function findLastUserMessage(
  messages: readonly CodeBuddyMessage[],
): CodeBuddyMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'user') return message;
  }
  return undefined;
}

export function isIntactUserMessage(
  candidate: CodeBuddyMessage,
  original: CodeBuddyMessage,
): boolean {
  if (candidate === original) return true;
  if (candidate.role !== 'user' || original.role !== 'user') return false;
  return JSON.stringify(candidate.content) === JSON.stringify(original.content);
}

function preparedContainsLastUser(
  prepared: readonly CodeBuddyMessage[],
  lastUser: CodeBuddyMessage,
): boolean {
  return prepared.some(message => isIntactUserMessage(message, lastUser));
}

/**
 * Periodic memory snapshot (WS3-T2) — a compact, persisted view of the
 * session so very long runs (12–15 h) survive crashes and aggressive
 * compaction without losing the thread.
 */
export interface ContextSnapshot {
  sessionId: string;
  takenAt: string;
  stats: {
    messageCount: number;
    tokenCount: number;
    compressionCount: number;
    totalTokensSaved: number;
  };
  /** Extractive, privacy-linted summary of the conversation so far. */
  summary: string;
}

/**
 * Memory metrics for monitoring context manager health
 */
export interface ContextMemoryMetrics {
  /** Current number of stored summaries */
  summaryCount: number;
  /** Total tokens in summaries */
  summaryTokens: number;
  /** Peak message count seen this session */
  peakMessageCount: number;
  /** Number of compression operations performed */
  compressionCount: number;
  /** Total tokens saved by compression */
  totalTokensSaved: number;
  /** Last compression timestamp */
  lastCompressionTime: Date | null;
  /** Number of warning thresholds triggered */
  warningsTriggered: number;
}

/** Mutable, conversation-owned state needed when one host agent serves many sessions. */
export interface ContextManagerConversationState {
  summaries: Array<{
    content: string;
    tokenCount: number;
    originalMessageCount: number;
    timestamp: Date;
  }>;
  systemMessage: CodeBuddyMessage | null;
  triggeredWarnings: number[];
  lastTokenCount: number;
  lastEnhancedResult: EnhancedCompressionResult | null;
  sessionId: string;
  peakMessageCount: number;
  compressionCount: number;
  totalTokensSaved: number;
  lastCompressionTime: Date | null;
  snapshotCount: number;
  enhancedCompression: {
    archives: ContextArchive[];
    archiveIdCounter: number;
  } | null;
}

/** Share of the usable window a request reserve can never take. */
const MIN_CONVERSATION_SHARE = 0.25;
/** Share kept for the summary that replaces the old exchanges. */
const SUMMARY_SHARE = 0.05;

/**
 * Advanced Context Manager with multiple compression strategies
 */
export class ContextManagerV2 {
  private config: ContextManagerConfig;
  private tokenCounter: TokenCounter;
  private requestReserve = 0;
  private summaries: ConversationSummary[] = [];
  private systemMessage: CodeBuddyMessage | null = null;
  /** Track which warning thresholds have been triggered (to avoid duplicate warnings) */
  private triggeredWarnings: Set<number> = new Set();
  /** Last token count for auto-compact tracking */
  private lastTokenCount: number = 0;
  /** Enhanced compressor for advanced compression strategies */
  private enhancedCompressor: EnhancedContextCompressor | null = null;
  /** Last enhanced compression result */
  private lastEnhancedResult: EnhancedCompressionResult | null = null;
  /** Session ID for archiving */
  private sessionId: string;
  /** Lazy-loaded importance scorer for sliding window decisions */
  private _importanceScorer: ImportanceScorer | null = null;
  /** Pluggable context engine (Native Engine v2026.3.7 alignment) */
  private contextEngine: ContextEngine | null = null;
  /** A slash `/compact` request is consumed by the next real compaction. */
  private manualCompactionRequested = false;
  /** Durable recovery store for opt-in hierarchical context summaries. */
  private readonly segmentArchive: SegmentArchive;

  // Memory metrics for monitoring
  /** Maximum number of summaries to keep (prevents unbounded growth) */
  private static readonly MAX_SUMMARIES = 50;
  /** Peak message count seen this session */
  private peakMessageCount: number = 0;
  /** Number of compression operations performed */
  private compressionCount: number = 0;
  /** Total tokens saved by compression */
  private totalTokensSaved: number = 0;
  /** Cached token count for getStats() */
  private _cachedStatsTokenCount = 0;
  /**
   * Content-aware cache key for getStats().
   *
   * Previously this was `messages.length` alone, which produced stale hits
   * when messages were mutated in place (common: tool results populated,
   * assistant content sanitized, tool_calls appended). Now we compute a
   * cheap O(N) fingerprint over the array: length + sum of content char
   * counts + serialized tool-call size. Any mutation of content or tool_calls
   * invalidates the cache. The scan is microseconds vs ~20–50 ms for a
   * full tiktoken recount.
   */
  private _cachedStatsFingerprint = '';
  /** Last compression timestamp */
  private lastCompressionTime: Date | null = null;
  /** WS3-T2 — periodic snapshot timer (unref'd, never keeps the process alive) */
  private snapshotTimer: NodeJS.Timeout | null = null;
  /** WS3-T2 — snapshots taken this session */
  private snapshotCount: number = 0;

  // Default configuration based on research recommendations
  static readonly DEFAULT_CONFIG: ContextManagerConfig = {
    maxContextTokens: 4096,
    responseReserveTokens: 512, // ~12.5% reserve for response
    recentMessagesCount: 10,
    enableSummarization: true,
    compressionRatio: 4,
    model: DEFAULT_TOKENIZER_MODEL,
    autoCompactThreshold: 200000, // Like mistral-vibe's 200K default
    warningThresholds: [50, 75, 90], // Warn at 50%, 75%, and 90%
    enableWarnings: true,
    enableEnhancedCompression: true, // Enable by default
  };

  constructor(
    config: Partial<ContextManagerConfig> = {},
    segmentArchive: SegmentArchive = new SegmentArchive(),
  ) {
    this.config = { ...ContextManagerV2.DEFAULT_CONFIG, ...config };
    if (config.model && config.maxContextTokens === undefined) {
      const toolConfig = getModelToolConfig(config.model, undefined, this.config.baseURL);
      if (toolConfig.contextWindow) {
        this.config.maxContextTokens = toolConfig.contextWindow;
        if (config.responseReserveTokens === undefined) {
          this.config.responseReserveTokens = Math.floor(toolConfig.contextWindow * 0.125);
        }
        if (config.autoCompactThreshold === undefined) {
          this.config.autoCompactThreshold = Math.min(200_000, toolConfig.contextWindow);
        }
      }
    }
    this.tokenCounter = createTokenCounter(this.config.model);
    this.sessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.segmentArchive = segmentArchive;

    // Initialize enhanced compressor if enabled
    if (this.config.enableEnhancedCompression) {
      this.enhancedCompressor = new EnhancedContextCompressor(
        this.tokenCounter,
        this.config.enhancedCompressionConfig,
        this.segmentArchive,
      );
    }
  }

  /**
   * Register a pluggable context engine (Native Engine v2026.3.7 alignment).
   * When set, prepareMessages() delegates to engine.assemble().
   */
  setContextEngine(engine: ContextEngine): void {
    this.contextEngine = engine;
    logger.info(`Context engine registered: ${engine.id}`);
  }

  /**
   * Get the active context engine (or null for default behavior)
   */
  getContextEngine(): ContextEngine | null {
    return this.contextEngine;
  }

  /** Active logical conversation identifier used by context_expand. */
  getSessionId(): string {
    return this.sessionId;
  }

  /** Request an explicit compaction on the next context preparation. */
  requestManualCompaction(): void {
    this.manualCompactionRequested = true;
  }

  /**
   * Raw message preparation — used by DefaultContextEngine to delegate
   * back to the built-in compression pipeline without infinite recursion.
   */
  prepareMessagesRaw(
    messages: CodeBuddyMessage[],
    options: { reason?: ContextCompactionReason } = {},
  ): CodeBuddyMessage[] {
    messages = repairToolCallPairs(messages);
    this.rejectIfCurrentRequestExceedsBudget(messages);
    const stats = this.getStats(messages);
    const automaticCompaction = this.shouldAutoCompact(messages);
    const shouldSoftCompact =
      this.config.enableSummarization &&
      this.effectiveLimit <= 1000 &&
      messages.length > this.config.recentMessagesCount * 2;
    const requestedCompaction = this.manualCompactionRequested || options.reason !== undefined;
    const shouldCompact = requestedCompaction || automaticCompaction || stats.isNearLimit || shouldSoftCompact;

    if (!shouldCompact) {
      this.lastTokenCount = stats.totalTokens;
      this.assertLastUserPreserved(messages, messages);
      return messages;
    }

    const reason = options.reason ?? (this.manualCompactionRequested ? 'manual' : 'auto');
    this.manualCompactionRequested = false;
    const preCompact: ContextCompactionPayload = {
      reason,
      tokensBefore: stats.totalTokens,
      messagesBefore: messages.length,
    };
    getGlobalEventBus().emit('context:pre_compact', preCompact);
    const preservedContext = getUserHooksManager(
      this.config.workingDirectory ?? process.cwd(),
    ).runPreCompact(preCompact);

    let compacted: CodeBuddyMessage[];
    if (this.config.enableEnhancedCompression && this.enhancedCompressor) {
      compacted = this.prepareMessagesEnhanced(messages, stats);
    } else {
      compacted = this.prepareMessagesLegacy(messages, stats);
    }
    compacted = this.injectPreservedContext(compacted, preservedContext);

    this.assertLastUserPreserved(messages, compacted);
    this.assertFitsTokenLimit(compacted);

    const newStats = this.getStats(compacted);
    const finalTokens = newStats.totalTokens;
    const tokensReduced = stats.totalTokens - finalTokens;
    const compressionRatio = stats.totalTokens / Math.max(1, finalTokens);
    const diagnostics = this.lastEnhancedResult;
    if (diagnostics) {
      this.lastEnhancedResult = {
        ...diagnostics,
        messages: compacted,
        compressed: tokensReduced > 0,
        tokensReduced,
        metrics: {
          ...diagnostics.metrics,
          originalTokens: stats.totalTokens,
          finalTokens,
          compressionRatio,
          estimatedRetention: finalTokens / Math.max(1, stats.totalTokens),
        },
        ...(diagnostics.qualityMetrics && {
          qualityMetrics: { ...diagnostics.qualityMetrics, compressionRatio },
        }),
      };
    }
    this.lastTokenCount = finalTokens;
    if (tokensReduced > 0) {
      this.compressionCount++;
      this.totalTokensSaved += tokensReduced;
      this.lastCompressionTime = new Date();
      try {
        const runStore = RunStore.getInstance();
        const activeRunId = runStore.getCurrentRunId();
        if (activeRunId) {
          runStore.forkRun(activeRunId, 'compaction');
        }
      } catch (err) {
        logger.warn('Failed to fork run on compaction:', { error: String(err) });
      }
    }

    // Re-arm warning thresholds we've dropped below so they can fire again.
    this.rearmWarningsAfterCompaction(stats, compacted);

    getGlobalEventBus().emit('context:post_compact', {
      ...preCompact,
      tokensAfter: newStats.totalTokens,
      messagesAfter: compacted.length,
    });

    return compacted;
  }

  private injectPreservedContext(
    messages: CodeBuddyMessage[],
    preservedContext: string | undefined,
  ): CodeBuddyMessage[] {
    if (!preservedContext) return messages;
    const block = `<preserved_context>\n${preservedContext}\n</preserved_context>`;
    const summaryIndex = messages.findIndex(message =>
      message.role === 'system' &&
      typeof message.content === 'string' &&
      /summary|summarized/i.test(message.content),
    );
    const index = summaryIndex >= 0 ? summaryIndex : messages.findIndex(message => message.role === 'system');
    if (index < 0) {
      return [{ role: 'system', content: block }, ...messages];
    }
    const target = messages[index];
    if (!target || typeof target.content !== 'string') return messages;
    return messages.map((message, messageIndex) =>
      messageIndex === index
        ? { ...message, content: `${target.content}\n${block}` }
        : message,
    );
  }

  /**
   * Get the effective token limit (accounting for response reserve + estimation safety margin)
   * The 5% safety margin compensates for token counting estimation drift.
   */
  get effectiveLimit(): number {
    const raw = this.config.maxContextTokens - this.config.responseReserveTokens;
    const limit = Math.floor(raw * 0.95);
    // The conversation keeps at least a quarter: context blocks and schemas
    // must not empty it, even when they fill the window by themselves.
    return this.requestReserve > 0
      ? Math.max(Math.floor(limit * MIN_CONVERSATION_SHARE), limit - this.requestReserve)
      : limit;
  }

  /**
   * Largest part of `reserved` that leaves room for what no compaction may
   * drop: standing instructions, the current request and its newest round.
   * Asking for more would fail after hooks and archives have already run, and
   * the old exchanges would then be sent whole.
   */
  fittingReserve(messages: CodeBuddyMessage[], reserved: number): number {
    const { system } = partitionHistory(messages);
    const active = fitActiveRounds(messages.slice(lastTurnStart(messages)), () => false);
    const limit = this.effectiveLimit;
    const summaryRoom = Math.floor(limit * SUMMARY_SHARE);
    return Math.max(0, Math.min(reserved, limit - this.countTokens([...system, ...active]) - summaryRoom));
  }

  /**
   * Run a preparation as if `tokens` of the window were already taken by what
   * the request carries besides the transcript. Synchronous on purpose: every
   * threshold, target and check of that preparation reads the same limit.
   */
  withReservedTokens<T>(tokens: number, work: () => T): T {
    const previous = this.requestReserve;
    const manualBefore = this.manualCompactionRequested;
    const summariesBefore = [...this.summaries];
    const resultBefore = this.lastEnhancedResult;
    this.requestReserve = Math.max(0, Math.floor(tokens));
    try {
      return work();
    } catch (error) {
      // The caller may prepare again without the reserve: keep the request,
      // forget the summaries of the attempt.
      this.manualCompactionRequested = manualBefore;
      this.summaries = summariesBefore;
      this.lastEnhancedResult = resultBefore;
      throw error;
    } finally {
      this.requestReserve = previous;
    }
  }

  /**
   * The current user request is inviolable. If it cannot fit even alone,
   * fail before any provider call rather than answering a truncated prompt.
   */
  private rejectIfCurrentRequestExceedsBudget(messages: CodeBuddyMessage[]): void {
    const lastUser = findLastUserMessage(messages);
    if (!lastUser) return;
    const tokens = this.countTokens([lastUser]);
    if (tokens > this.effectiveLimit) {
      throw new ContextCompactionError(
        'CURRENT_REQUEST_EXCEEDS_BUDGET',
        tokens,
        this.effectiveLimit,
      );
    }
  }

  private assertLastUserPreserved(
    original: CodeBuddyMessage[],
    prepared: CodeBuddyMessage[],
  ): void {
    const lastUser = findLastUserMessage(original);
    if (!lastUser) return;
    if (preparedContainsLastUser(prepared, lastUser)) return;
    throw new ContextCompactionError(
      'CURRENT_REQUEST_EXCEEDS_BUDGET',
      this.countTokens([lastUser]),
      this.effectiveLimit,
      'Current user request was dropped during context compaction. The request was not sent to the model.',
    );
  }

  private assertFitsTokenLimit(prepared: CodeBuddyMessage[]): void {
    const tokens = this.countTokens(prepared);
    if (tokens <= this.effectiveLimit) return;
    throw new ContextCompactionError(
      'COMPACTION_EXCEEDS_LIMIT',
      tokens,
      this.effectiveLimit,
    );
  }

  /** Diagnostics must describe the transcript actually sent, not a rejected attempt. */
  private recordLegacyCompressionResult(
    messages: CodeBuddyMessage[],
    originalTokens: number,
    originalMessageCount: number,
    outcome: ReturnType<ContextManagerV2['applyStrategies']>,
  ): void {
    const finalTokens = this.countTokens(messages);
    const remainingOriginal = messages.filter(message => !outcome.generated.has(message)).length;
    this.lastEnhancedResult = {
      compressed: originalTokens > finalTokens,
      messages,
      tokensReduced: originalTokens - finalTokens,
      strategy: outcome.strategies.at(-1) ?? 'none',
      metrics: {
        originalTokens,
        finalTokens,
        compressionRatio: originalTokens / Math.max(1, finalTokens),
        messagesRemoved: originalMessageCount - remainingOriginal,
        messagesSummarized: outcome.summarized,
        toolResultsTruncated: outcome.toolResultsTruncated,
        compressionTimeMs: 0,
        estimatedRetention: finalTokens / Math.max(1, originalTokens),
        strategiesApplied: ['legacy_auto_compact', ...outcome.strategies],
      },
      preservedInfo: {
        decisions: [],
        errors: [],
        modifiedFiles: [],
        codeSnippets: [],
        toolCalls: [],
      },
    };
  }

  /**
   * Count tokens in messages
   */
  countTokens(messages: CodeBuddyMessage[]): number {
    if (messages.length === 0) {
      return 0;
    }

    // Map CodeBuddyMessage to the format expected by TokenCounter
    const tokenMessages = messages.map(msg => ({
      role: msg.role,
      content: typeof msg.content === 'string' || Array.isArray(msg.content) ? msg.content : null,
      tool_calls: 'tool_calls' in msg ? msg.tool_calls : undefined,
    }));
    const imageTokens = messages.reduce(
      (total, message) => total + estimateImageUrlTokens(message.content),
      0,
    );
    return this.tokenCounter.countMessageTokens(tokenMessages) + imageTokens;
  }

  /**
   * Compute a content fingerprint of the messages array for cache invalidation.
   * Length-only keys collide for different text/token distributions (and for
   * different tool arguments of equal size), so hash the complete serialized
   * provider transcript before reusing a token count.
   */
  private computeStatsFingerprint(messages: CodeBuddyMessage[]): string {
    const serialized = JSON.stringify(messages);
    const digest = createHash('sha256').update(serialized).digest('base64url');
    return `${messages.length}:${serialized.length}:${digest}`;
  }

  /**
   * Get context statistics
   */
  getStats(messages: CodeBuddyMessage[]): ContextStats {
    let totalTokens: number;
    const fingerprint = this.computeStatsFingerprint(messages);
    if (fingerprint === this._cachedStatsFingerprint) {
      totalTokens = this._cachedStatsTokenCount;
    } else {
      totalTokens = this.countTokens(messages);
      this._cachedStatsTokenCount = totalTokens;
      this._cachedStatsFingerprint = fingerprint;
    }
    const maxTokens = this.effectiveLimit;
    const usagePercent = (totalTokens / maxTokens) * 100;

    // Track peak message count for memory metrics
    if (messages.length > this.peakMessageCount) {
      this.peakMessageCount = messages.length;
    }

    return {
      totalTokens,
      maxTokens,
      usagePercent,
      messageCount: messages.length,
      summarizedSessions: this.summaries.length,
      isNearLimit: usagePercent > 75,
      isCritical: usagePercent > 90,
    };
  }

  /**
   * Get a breakdown of context budget usage per layer.
   * Useful for diagnosing which layer consumes the most context.
   */
  getContextBudgetBreakdown(messages: CodeBuddyMessage[]): Record<string, { chars: number; tokens: number; percent: number }> {
    const layers = new Map<string, { messages: CodeBuddyMessage[]; chars: number }>();
    for (const msg of messages) {
      const content = textFromMessageContent(msg.content);
      let layer: string;
      switch (msg.role) {
        case 'system':
          if (content.includes('<lessons_context>')) layer = 'lessons';
          else if (content.includes('<decisions_context>')) layer = 'decisions';
          else if (content.includes('code_graph')) layer = 'code_graph';
          else layer = 'system';
          break;
        case 'tool': layer = 'tool_results'; break;
        case 'user': layer = 'user_messages'; break;
        case 'assistant': layer = 'assistant_messages'; break;
        default: layer = 'other';
      }
      const group = layers.get(layer) ?? { messages: [], chars: 0 };
      group.messages.push(msg);
      group.chars += content.length;
      layers.set(layer, group);
    }

    const result: Record<string, { chars: number; tokens: number; percent: number }> = {};
    // countTokens includes reply priming once per transcript. Charge it to the
    // first layer only so layer totals match the original transcript exactly.
    const priming = this.tokenCounter.countMessageTokens([]);
    let totalTokens = 0;
    for (const [layer, group] of layers) {
      const tokens = this.countTokens(group.messages) - (totalTokens === 0 ? 0 : priming);
      result[layer] = { chars: group.chars, tokens, percent: 0 };
      totalTokens += tokens;
    }
    for (const layer of Object.values(result)) {
      layer.percent = Math.round(100 * layer.tokens / totalTokens);
    }
    return result;
  }

  /**
   * Prepare messages for API call, managing context as needed
   * Returns optimized message array that fits within token limits
   *
   * Implements auto-compact like mistral-vibe's AutoCompactMiddleware
   * Now supports enhanced compression with key info preservation
   */
  prepareMessages(
    messages: CodeBuddyMessage[],
    options: { reason?: ContextCompactionReason } = {},
  ): CodeBuddyMessage[] {
    this.rejectIfCurrentRequestExceedsBudget(messages);
    // Delegate to pluggable context engine if registered (Native Engine v2026.3.7)
    if (this.contextEngine) {
      const source = this.contextEngine.ownsCompaction
        ? repairToolCallPairs(messages) : this.prepareMessagesRaw(messages, options);
      const { system, restoreCompacted } = partitionHistory(source);
      const active = source.slice(lastTurnStart(source));
      const { messages: assembled } = this.contextEngine.assemble([...source], this.effectiveLimit);
      // Put historical instructions back at their original boundaries, including
      // duplicates, even if a plugin returned clones or only the newest turn.
      const remaining = system.map(m => m.content);
      const activeStart = lastTurnStart(assembled);
      const retained = assembled.filter((m, i) => {
        if (m.role !== 'system' || i >= activeStart) return true;
        const index = remaining.indexOf(m.content);
        if (index < 0) return true;
        remaining.splice(index, 1);
        return false;
      });
      const output = repairToolCallPairs(restoreCompacted(retained,
        candidate => this.countTokens(candidate) <= this.effectiveLimit));
      this.assertFitsTokenLimit(output);
      this.assertLastUserPreserved(source, output);
      if (active.length && JSON.stringify(output.slice(-active.length)) !== JSON.stringify(active)) {
        throw new ContextCompactionError('CURRENT_REQUEST_DROPPED', this.countTokens(active),
          this.effectiveLimit, 'Context engine modified the active exchange. The request was not sent.');
      }
      this.lastTokenCount = this.countTokens(output);
      return output;
    }

    // Default pipeline (no engine registered)
    return this.prepareMessagesRaw(messages, options);
  }

  /**
   * @deprecated Use prepareMessages() — this is kept for backwards compatibility
   */
  private _prepareMessagesInternal(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
    return this.prepareMessagesRaw(messages);
  }

  /**
   * Prepare messages using enhanced compression with key info preservation
   */
  private prepareMessagesEnhanced(
    messages: CodeBuddyMessage[],
    stats: ContextStats
  ): CodeBuddyMessage[] {
    if (!this.enhancedCompressor) {
      return this.prepareMessagesLegacy(messages, stats);
    }

    // Use enhanced compression
    const result = this.enhancedCompressor.compress(
      messages,
      this.effectiveLimit,
      this.sessionId
    );

    // Guardrail: if enhanced compression cannot produce a usable result,
    // fall back to legacy deterministic strategies.
    const finalTokens = result.metrics.finalTokens;
    const hadToolMessages = messages.some(m => m.role === 'tool');
    const lostToolMessages = hadToolMessages && !result.messages.some(m => m.role === 'tool');
    const shouldPreferLegacySummarization =
      this.config.enableSummarization &&
      this.effectiveLimit <= 1000 &&
      messages.length > this.config.recentMessagesCount * 2 &&
      result.messages.length >= messages.length;
    const lastUser = findLastUserMessage(messages);
    const lostLastUser = !!lastUser && !preparedContainsLastUser(result.messages, lastUser);
    const shouldFallback =
      (messages.length > 0 && result.messages.length === 0) ||
      (stats.totalTokens > this.effectiveLimit && finalTokens > this.effectiveLimit) ||
      (!result.compressed && stats.totalTokens > this.effectiveLimit) ||
      lostToolMessages ||
      lostLastUser ||
      shouldPreferLegacySummarization;

    if (shouldFallback) {
      logger.debug('Enhanced compression fallback to legacy strategy');
      return this.prepareMessagesLegacy(messages, stats);
    }

    const recounted = this.countTokens(result.messages);
    this.lastEnhancedResult = {
      ...result,
      tokensReduced: stats.totalTokens - recounted,
      metrics: {
        ...result.metrics,
        finalTokens: recounted,
        compressionRatio: stats.totalTokens / Math.max(1, recounted),
      },
    };

    // Track metrics
    if (result.compressed) {
      const tokensReduced = this.lastEnhancedResult.tokensReduced;
      logger.info(
        `Enhanced compression: Reduced ${tokensReduced.toLocaleString()} tokens ` +
        `(${stats.totalTokens.toLocaleString()} -> ${recounted.toLocaleString()}) ` +
        `using ${result.metrics.strategiesApplied.join(', ')}`
      );

      // Log preserved key information
      const preserved = result.preservedInfo;
      const preservedCount =
        preserved.decisions.length +
        preserved.errors.length +
        preserved.modifiedFiles.length;
      if (preservedCount > 0) {
        logger.debug(
          `Preserved: ${preserved.decisions.length} decisions, ` +
          `${preserved.errors.length} errors, ` +
          `${preserved.modifiedFiles.length} file operations`
        );
      }
    }

    return result.messages;
  }

  /**
   * Legacy compression (original implementation)
   */
  private prepareMessagesLegacy(
    messages: CodeBuddyMessage[],
    stats: ContextStats
  ): CodeBuddyMessage[] {
    // Reserve historical instructions without moving active injections.
    const { system: systemMsgs, conversation: conversationMsgs, restoreCompacted: restore } = partitionHistory(messages);
    const lastUser = findLastUserMessage(conversationMsgs);
    const systemTokens = this.countTokens(systemMsgs);
    const conversationBudget = this.effectiveLimit - systemTokens;

    // Apply compression strategies against the room left after system prompts.
    const outcome = this.applyStrategies(
      conversationMsgs,
      conversationBudget,
      systemMsgs.length > 0,
    );
    let optimizedMsgs = outcome.messages;
    if (lastUser && !preparedContainsLastUser(optimizedMsgs, lastUser)) {
      optimizedMsgs = this.reinsertLastUser(optimizedMsgs, conversationMsgs, lastUser);
    }

    optimizedMsgs = restore(optimizedMsgs, candidate => this.countTokens(candidate) <= this.effectiveLimit);

    // Track token reduction for metrics — only if the result actually fits.
    const newStats = this.getStats(optimizedMsgs);
    if (newStats.totalTokens > this.effectiveLimit) {
      throw new ContextCompactionError(
        'COMPACTION_EXCEEDS_LIMIT',
        newStats.totalTokens,
        this.effectiveLimit,
      );
    }
    const tokensReduced = stats.totalTokens - newStats.totalTokens;
    if (tokensReduced > 0) {
      logger.info(`Auto-compact: Reduced ${tokensReduced.toLocaleString()} tokens (${stats.totalTokens.toLocaleString()} -> ${newStats.totalTokens.toLocaleString()})`);
    }

    this.recordLegacyCompressionResult(optimizedMsgs, stats.totalTokens, messages.length, outcome);
    return optimizedMsgs;
  }

  /**
   * Apply compression strategies in order of priority
   */
  private applyStrategies(
    messages: CodeBuddyMessage[],
    tokenLimit: number = this.effectiveLimit,
    hasOriginalSystem: boolean = true,
  ) {
    let result = [...messages];
    let currentTokens = this.countTokens(result);
    const strategies: CompressionResult['strategy'][] = [];
    const generated = new Set<CodeBuddyMessage>();
    let summarized = 0;
    let toolResultsTruncated = 0;
    const shouldSoftSummarize =
      this.config.enableSummarization &&
      this.effectiveLimit <= 1000 &&
      result.length > this.config.recentMessagesCount * 2;

    if (currentTokens > tokenLimit) {
      const window = this.applySlidingWindow(result, hasOriginalSystem);
      if (window[0]?.role === 'system') generated.add(window[0]);
      if (window.length - generated.size < result.length) strategies.push('sliding_window');
      result = window;
      currentTokens = this.countTokens(result);
    }

    if (currentTokens > tokenLimit) {
      const start = lastTurnStart(result);
      const truncated = [...this.truncateToolResults(result.slice(0, start)), ...result.slice(start)];
      toolResultsTruncated = truncated.filter((message, index) => message !== result[index]).length;
      if (toolResultsTruncated > 0) strategies.push('tool_truncation');
      result = truncated;
      currentTokens = this.countTokens(result);
    }

    if ((currentTokens > tokenLimit || shouldSoftSummarize) && this.config.enableSummarization) {
      const summary = this.applySummarization(result, hasOriginalSystem);
      if (summary !== result && summary[0]) {
        summarized = result.slice(0, result.length - summary.length + 1)
          .filter(message => !generated.has(message)).length;
        generated.add(summary[0]);
        strategies.push('summarization');
      }
      result = summary;
      currentTokens = this.countTokens(result);
    }

    if (currentTokens > tokenLimit) {
      result = this.hardTruncate(result, tokenLimit);
      strategies.push('hard_truncation');
    }

    return { messages: result, strategies, generated, summarized, toolResultsTruncated };
  }

  /**
   * Put the intact current user request back after strategies that dropped it
   * (e.g. a short recent window that only kept trailing tool results).
   */
  private reinsertLastUser(
    compacted: CodeBuddyMessage[],
    originalConversation: CodeBuddyMessage[],
    lastUser: CodeBuddyMessage,
  ): CodeBuddyMessage[] {
    const originalIndex = originalConversation.lastIndexOf(lastUser);
    const following = originalIndex >= 0
      ? new Set(originalConversation.slice(originalIndex + 1))
      : new Set<CodeBuddyMessage>();
    const trailing = compacted.filter(message => following.has(message));
    const head = compacted.filter(message => !following.has(message));
    return [...head, lastUser, ...trailing];
  }

  /**
   * Get or create the importance scorer (lazy-loaded).
   */
  private get importanceScorer(): ImportanceScorer {
    if (!this._importanceScorer) {
      this._importanceScorer = new ImportanceScorer();
    }
    return this._importanceScorer;
  }

  /**
   * Strategy 1: Sliding Window - Keep N most recent messages
   * Uses ImportanceScorer to preserve high-importance messages outside the window.
   */
  private applySlidingWindow(
    messages: CodeBuddyMessage[],
    hasOriginalSystem: boolean = true,
  ): CodeBuddyMessage[] {
    const keepCount = this.config.recentMessagesCount;

    if (messages.length <= keepCount) {
      return messages;
    }

    // Score all messages using the importance scorer
    const scores = this.importanceScorer.scoreMessages(messages);

    // Always keep the most recent messages
    const start = recentStart(messages, keepCount);
    const recentMessages = messages.slice(start);

    // For messages outside the window, keep any with score > 0.8 (high importance)
    const oldMessages = messages.slice(0, start);
    const kept = importantWindowMessages(oldMessages, start, i => (scores[i]?.score ?? 0) > 0.8);
    const importantOldMessages = oldMessages.filter(message => kept.has(message));
    const removedMessages = oldMessages.filter(message => !kept.has(message));

    // Create a summary marker for removed messages only if system messages originally existed
    const removedCount = removedMessages.length;
    const parts: CodeBuddyMessage[] = [];

    if (removedCount > 0 && hasOriginalSystem) {
      const marker = `[Previous ${removedCount} messages summarized due to context limits]`;
      parts.push({
        role: 'system',
        content: this.withSegmentMarker(marker, removedMessages),
      });
    }

    return [...parts, ...importantOldMessages, ...recentMessages];
  }

  /**
   * Strategy 2: Truncate verbose tool results
   */
  private truncateToolResults(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
    const MAX_TOOL_RESULT_LENGTH = 500;

    return messages.map(msg => {
      if (msg.role === 'tool' && typeof msg.content === 'string') {
        if (msg.content.length > MAX_TOOL_RESULT_LENGTH) {
          return {
            ...msg,
            content: truncateOutput(msg.content, MAX_TOOL_RESULT_LENGTH),
          };
        }
      }
      return msg;
    });
  }

  /**
   * Strategy 3: Summarize older messages
   * Based on Recursive Summarization (arxiv:2308.15022)
   */
  private applySummarization(
    messages: CodeBuddyMessage[],
    hasOriginalSystem: boolean = true,
  ): CodeBuddyMessage[] {
    const keepRecent = Math.min(this.config.recentMessagesCount, messages.length);

    if (messages.length <= keepRecent) {
      return messages;
    }

    // Split into old (to summarize) and recent (to keep)
    const start = recentStart(messages, keepRecent);
    if (start === 0) return messages;
    const oldMessages = messages.slice(0, start);
    const recentMessages = messages.slice(start);

    // Create a condensed summary of old messages
    const summaryContent = this.createSummary(oldMessages);

    // Store summary for metrics tracking (with bounded array)
    const summaryTokenCount = this.tokenCounter.countTokens(summaryContent);
    this.summaries.push({
      content: summaryContent,
      tokenCount: summaryTokenCount,
      originalMessageCount: oldMessages.length,
      timestamp: new Date(),
    });

    // Enforce maximum summaries limit to prevent memory leak
    if (this.summaries.length > ContextManagerV2.MAX_SUMMARIES) {
      // Remove oldest summaries, keeping the most recent
      const removeCount = this.summaries.length - ContextManagerV2.MAX_SUMMARIES;
      this.summaries.splice(0, removeCount);
      logger.debug(`Cleaned up ${removeCount} old summaries to prevent memory growth`);
    }

    // Keep the extractive summary, but do not invent a system role when the
    // original transcript had none (same contract as applySlidingWindow).
    const summaryMessage: CodeBuddyMessage = {
      role: hasOriginalSystem ? 'system' : 'user',
      content: this.withSegmentMarker(
        `[Conversation Summary]\n${summaryContent}`,
        oldMessages,
      ),
    };

    return [summaryMessage, ...recentMessages];
  }

  private withSegmentMarker(summary: string, originalMessages: CodeBuddyMessage[]): string {
    if (!isContextZoomEnabled()) return summary;
    const segmentId = this.segmentArchive.archive(this.sessionId, originalMessages, summary);
    return segmentId ? `[segment:${segmentId}] ${summary}` : summary;
  }

  /**
   * Create a condensed summary of messages
   * This is a simple extractive summary - for production, use LLM-based summarization
   */
  private createSummary(messages: CodeBuddyMessage[]): string {
    // Bounds for the "failed tool attempts" section carried through the
    // extractive summary — keep it small so it never bloats the budget.
    const MAX_PRESERVED_TOOL_FAILURES = 5;
    const MAX_TOOL_FAILURE_CHARS = 200;

    const summaryParts: string[] = [];

    // Attribute a failed tool_result to the tool that produced it by mapping
    // tool_call_id -> function name from the assistant tool_calls.
    const toolNameById = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role === 'assistant' && 'tool_calls' in msg && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc && tc.type === 'function' && typeof tc.id === 'string') {
            toolNameById.set(tc.id, tc.function.name);
          }
        }
      }
    }

    // Manus AI error preservation: failed tool attempts must SURVIVE extractive
    // compaction so the agent doesn't blindly retry them. Keep ONLY failures
    // (successful tool_results would be noise) — the successes' role:'tool'
    // messages are otherwise dropped here, which is exactly what we want.
    const failedAttempts: string[] = [];

    for (const msg of messages) {
      if (msg.role === 'user' && typeof msg.content === 'string') {
        // Extract key user requests (first 100 chars)
        const truncated = msg.content.substring(0, 100);
        summaryParts.push(`User: ${truncated}${msg.content.length > 100 ? '...' : ''}`);
      } else if (msg.role === 'assistant' && typeof msg.content === 'string') {
        // Extract key assistant responses (first 100 chars)
        const truncated = msg.content.substring(0, 100);
        summaryParts.push(`Assistant: ${truncated}${msg.content.length > 100 ? '...' : ''}`);
      } else if (msg.role === 'tool' && typeof msg.content === 'string') {
        if (isFailedToolResultContent(msg.content)) {
          const id = (msg as { tool_call_id?: string }).tool_call_id;
          const name = (id ? toolNameById.get(id) : undefined) ?? 'tool';
          const snippet = msg.content.replace(/\s+/g, ' ').trim().slice(0, MAX_TOOL_FAILURE_CHARS);
          failedAttempts.push(`- ${name}: ${snippet}`);
        }
      }
    }

    // Limit conversation lines to target size based on compression ratio.
    const maxSummaryItems = Math.ceil(messages.length / this.config.compressionRatio);
    const lines = summaryParts.slice(0, maxSummaryItems);

    // Append the bounded failed-tool-attempts section AFTER the slice so a long
    // conversation can't push it out — the whole point is that failures survive.
    if (failedAttempts.length > 0) {
      lines.push('Failed tool attempts (do not retry):');
      lines.push(...failedAttempts.slice(-MAX_PRESERVED_TOOL_FAILURES));
    }

    return lines.join('\n');
  }

  /**
   * Strategy 4: Hard truncation as last resort
   */
  private hardTruncate(
    messages: CodeBuddyMessage[],
    tokenLimit: number = this.effectiveLimit,
  ): CodeBuddyMessage[] {
    // Drop complete groups, charging reply priming only once. The caller
    // recounts the final transcript before sending it to the provider.
    let tokens = this.countTokens(messages);
    const priming = this.tokenCounter.countMessageTokens([]);
    const skipGroup = (index: number): number => {
      do {
        tokens -= this.countTokens([messages[index]!]) - priming;
        index++;
      } while (messages[index]?.role === 'tool');
      return index;
    };
    const active = lastTurnStart(messages);
    let start = 0;
    while (start < active && tokens > tokenLimit) start = skipGroup(start);
    const request = messages[active];
    if (tokens <= tokenLimit || request?.role !== 'user') return messages.slice(start);

    // One request can drive dozens of tool rounds. When that turn alone
    // overflows, keep the request, newest complete round and its follow-up.
    return fitActiveRounds(messages.slice(active), candidate => this.countTokens(candidate) <= tokenLimit);
  }

  /**
   * Check if context is approaching limits and emit warning
   * Implements multi-threshold warnings with deduplication (like mistral-vibe's ContextWarningMiddleware)
   */
  shouldWarn(messages: CodeBuddyMessage[]): { warn: boolean; message: string; threshold?: number } {
    if (!this.config.enableWarnings) {
      return { warn: false, message: '' };
    }

    const stats = this.getStats(messages);

    // Check each threshold in descending order (highest first)
    const sortedThresholds = [...this.config.warningThresholds].sort((a, b) => b - a);

    for (const threshold of sortedThresholds) {
      if (stats.usagePercent >= threshold && !this.triggeredWarnings.has(threshold)) {
        // Mark this threshold as triggered (don't warn again)
        this.triggeredWarnings.add(threshold);

        // Generate appropriate message based on threshold level
        let emoji = '📊';
        let level = 'Info';
        if (threshold >= 90) {
          emoji = '🔴';
          level = 'Critical';
        } else if (threshold >= 75) {
          emoji = '🟡';
          level = 'Warning';
        } else if (threshold >= 50) {
          emoji = '🟢';
          level = 'Notice';
        }

        const message = `${emoji} Context ${level}: You have used ${stats.usagePercent.toFixed(1)}% of your total context (${stats.totalTokens.toLocaleString()}/${stats.maxTokens.toLocaleString()} tokens)`;

        return {
          warn: true,
          message,
          threshold,
        };
      }
    }

    return { warn: false, message: '' };
  }

  /**
   * Check if auto-compact should be triggered.
   *
   * CC17: Supports percentage-based threshold via autoCompactPercent config
   * or CODEBUDDY_AUTOCOMPACT_PCT env var. Falls back to absolute token threshold.
   */
  shouldAutoCompact(messages: CodeBuddyMessage[]): boolean {
    const stats = this.getStats(messages);

    // Phase post-audit V1.3: opt-in adaptive buffer (per-model lookup)
    // Subtracts a model-specific buffer from maxContextTokens before
    // applying optional percent. Default off — backward compat with
    // the existing percent/threshold path below.
    if (this.config.useAdaptiveBuffer) {
      const envPctAdaptive = process.env.CODEBUDDY_AUTOCOMPACT_PCT;
      const pctAdaptive = this.config.autoCompactPercent ?? (envPctAdaptive ? parseFloat(envPctAdaptive) : undefined);
      const threshold = computeAutoCompactThreshold(
        this.config.maxContextTokens,
        this.config.model,
        pctAdaptive !== undefined && !isNaN(pctAdaptive) ? { percent: pctAdaptive } : undefined,
      );
      return stats.totalTokens >= threshold;
    }

    // CC17: Check percentage-based threshold first
    const envPct = process.env.CODEBUDDY_AUTOCOMPACT_PCT;
    const pct = this.config.autoCompactPercent ?? (envPct ? parseFloat(envPct) : undefined);
    if (pct !== undefined && !isNaN(pct) && pct > 0 && pct <= 100) {
      const threshold = Math.floor(this.config.maxContextTokens * (pct / 100));
      return stats.totalTokens >= threshold;
    }

    // Fallback: absolute token threshold
    return stats.totalTokens >= this.config.autoCompactThreshold;
  }

  /**
   * Reset warning triggers (call when starting new conversation)
   */
  resetWarnings(): void {
    this.triggeredWarnings.clear();
  }

  /**
   * Export conversation-owned caches and compression recovery state.
   * Configuration, tokenizer instances, and the pluggable engine stay on the
   * host agent; mutable data that could reveal another session does not.
   */
  exportConversationState(): ContextManagerConversationState {
    return structuredClone({
      summaries: this.summaries,
      systemMessage: this.systemMessage,
      triggeredWarnings: [...this.triggeredWarnings],
      lastTokenCount: this.lastTokenCount,
      lastEnhancedResult: this.lastEnhancedResult,
      sessionId: this.sessionId,
      peakMessageCount: this.peakMessageCount,
      compressionCount: this.compressionCount,
      totalTokensSaved: this.totalTokensSaved,
      lastCompressionTime: this.lastCompressionTime,
      snapshotCount: this.snapshotCount,
      enhancedCompression: this.enhancedCompressor?.exportConversationState() ?? null,
    });
  }

  /** Restore a logical conversation and always invalidate derived token stats. */
  importConversationState(state: ContextManagerConversationState): void {
    const cloned = structuredClone(state);
    this.summaries = cloned.summaries;
    this.systemMessage = cloned.systemMessage;
    this.triggeredWarnings = new Set(cloned.triggeredWarnings);
    this.lastTokenCount = cloned.lastTokenCount;
    this.lastEnhancedResult = cloned.lastEnhancedResult;
    this.sessionId = cloned.sessionId;
    this.peakMessageCount = cloned.peakMessageCount;
    this.compressionCount = cloned.compressionCount;
    this.totalTokensSaved = cloned.totalTokensSaved;
    this.lastCompressionTime = cloned.lastCompressionTime;
    this.snapshotCount = cloned.snapshotCount;
    this._cachedStatsFingerprint = '';
    this._cachedStatsTokenCount = 0;

    if (this.enhancedCompressor && cloned.enhancedCompression) {
      this.enhancedCompressor.importConversationState(cloned.enhancedCompression);
    } else {
      this.enhancedCompressor?.clearArchives();
    }
  }

  /**
   * After a compaction reduces context usage, re-arm any warning threshold we've
   * now dropped BELOW so it can fire again when usage climbs back up. Without
   * this, `triggeredWarnings` only ever grew, so a threshold warned at most once
   * per conversation — on a long session with multiple compaction cycles the
   * user stopped getting context warnings exactly when they matter most.
   */
  private rearmWarningsAfterCompaction(before: ContextStats, compacted: CodeBuddyMessage[]): void {
    const after = this.getStats(compacted);
    if (after.totalTokens >= before.totalTokens) return; // compaction didn't reduce usage
    for (const threshold of [...this.triggeredWarnings]) {
      if (threshold > after.usagePercent) this.triggeredWarnings.delete(threshold);
    }
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<ContextManagerConfig>): void {
    this.config = { ...this.config, ...config };
    if (config.model) {
      if (config.maxContextTokens === undefined) {
        const toolConfig = getModelToolConfig(config.model, undefined, this.config.baseURL);
        if (toolConfig.contextWindow) {
          this.config.maxContextTokens = toolConfig.contextWindow;
          if (config.responseReserveTokens === undefined) {
            this.config.responseReserveTokens = Math.floor(toolConfig.contextWindow * 0.125);
          }
          if (config.autoCompactThreshold === undefined) {
            this.config.autoCompactThreshold = Math.min(200_000, toolConfig.contextWindow);
          }
        }
      }
      this.tokenCounter.dispose();
      this.tokenCounter = createTokenCounter(config.model);
      if (this.config.enableEnhancedCompression) {
        this.enhancedCompressor = new EnhancedContextCompressor(
          this.tokenCounter,
          this.config.enhancedCompressionConfig,
          this.segmentArchive,
        );
      }
      // The stats cache is keyed only by message shape (length/content/tool
      // calls), not the tokenizer — so a model swap that keeps the same
      // messages would otherwise return a stale count from the OLD tokenizer.
      this._cachedStatsFingerprint = '';
      this._cachedStatsTokenCount = 0;
    }
  }

  /**
   * Get current configuration
   */
  getConfig(): ContextManagerConfig {
    return { ...this.config };
  }

  /**
   * Clean up resources
   */
  dispose(): void {
    this.stopPeriodicSnapshot();
    this.tokenCounter.dispose();
    this.summaries = [];
    this.triggeredWarnings.clear();
    this.lastTokenCount = 0;
    this.lastEnhancedResult = null;
    this.enhancedCompressor?.clearArchives();
  }

  /**
   * Get last token count (useful for tracking auto-compact effectiveness)
   */
  getLastTokenCount(): number {
    return this.lastTokenCount;
  }

  /**
   * Get memory metrics for monitoring context manager health
   * Useful for detecting potential memory leaks and understanding compression behavior
   */
  getMemoryMetrics(): ContextMemoryMetrics {
    // Calculate total tokens in all stored summaries
    const summaryTokens = this.summaries.reduce((total, s) => total + s.tokenCount, 0);

    return {
      summaryCount: this.summaries.length,
      summaryTokens,
      peakMessageCount: this.peakMessageCount,
      compressionCount: this.compressionCount,
      totalTokensSaved: this.totalTokensSaved,
      lastCompressionTime: this.lastCompressionTime,
      warningsTriggered: this.triggeredWarnings.size,
    };
  }

  /**
   * Format memory metrics as a human-readable string
   */
  formatMemoryMetrics(): string {
    const metrics = this.getMemoryMetrics();
    const lines = [
      'Context Manager Memory Metrics:',
      `  Summaries stored: ${metrics.summaryCount}/${ContextManagerV2.MAX_SUMMARIES}`,
      `  Summary tokens: ${metrics.summaryTokens.toLocaleString()}`,
      `  Peak messages: ${metrics.peakMessageCount}`,
      `  Compressions: ${metrics.compressionCount}`,
      `  Tokens saved: ${metrics.totalTokensSaved.toLocaleString()}`,
      `  Last compression: ${metrics.lastCompressionTime?.toISOString() || 'Never'}`,
      `  Warnings triggered: ${metrics.warningsTriggered}`,
    ];
    return lines.join('\n');
  }

  /**
   * Force cleanup of old summaries and reset metrics
   * Call this to reclaim memory during long sessions
   */
  forceCleanup(): { summariesRemoved: number; tokensFreed: number } {
    const summariesRemoved = this.summaries.length;
    const summaryTokens = this.summaries.reduce((total, s) => total + s.tokenCount, 0);
    const archiveTokens = this.lastEnhancedResult?.fullContextArchive?.tokenCount
      ?? this.lastEnhancedResult?.metrics.originalTokens
      ?? 0;
    const tokensFreed = summaryTokens + archiveTokens;

    // Clear all summaries
    this.summaries = [];

    // Reset metrics that can be recalculated
    this.peakMessageCount = 0;
    this.triggeredWarnings.clear();

    // Clear enhanced compressor archives
    if (this.enhancedCompressor) {
      this.enhancedCompressor.clearArchives();
    }

    // Drop the strong reference to the last full context — listArchives()
    // alone does not make the heap-held transcript collectable.
    this.lastEnhancedResult = null;

    logger.info(`Force cleanup: removed ${summariesRemoved} summaries, freed ~${tokensFreed} tokens`);

    return { summariesRemoved, tokensFreed };
  }

  /**
   * Check memory pressure and cleanup if needed
   * Returns true if cleanup was performed
   */
  async checkMemoryPressure(): Promise<boolean> {
    try {
      const memModule = await getMemoryMonitorModule();
      const pressure = memModule.getMemoryPressure();

      if (pressure === 'critical' || pressure === 'high') {
        logger.warn(`Memory pressure ${pressure}: triggering context cleanup`);
        const result = this.forceCleanup();
        logger.info(`Cleanup freed ${result.tokensFreed} tokens from ${result.summariesRemoved} summaries`);
        return true;
      }

      return false;
    } catch {
      // Memory module not available, skip check
      return false;
    }
  }

  /**
   * Get combined health metrics including memory
   */
  async getHealthMetrics(): Promise<{
    context: ContextMemoryMetrics;
    memory?: {
      heapUsed: number;
      heapTotal: number;
      pressure: 'low' | 'medium' | 'high' | 'critical';
    };
  }> {
    const contextMetrics = this.getMemoryMetrics();

    try {
      const memModule = await getMemoryMonitorModule();
      const snapshot = memModule.getMemoryUsage();
      const pressure = memModule.getMemoryPressure();

      return {
        context: contextMetrics,
        memory: {
          heapUsed: snapshot.heapUsed,
          heapTotal: snapshot.heapTotal,
          pressure,
        },
      };
    } catch {
      return { context: contextMetrics };
    }
  }

  // ==========================================
  // Enhanced Compression Features
  // ==========================================

  /**
   * Get the last enhanced compression result (if available)
   * Contains detailed metrics and preserved key information
   */
  getLastCompressionResult(): EnhancedCompressionResult | null {
    return this.lastEnhancedResult;
  }

  /**
   * Get the last compression metrics
   */
  getLastCompressionMetrics(): CompressionMetrics | null {
    return this.lastEnhancedResult?.metrics || null;
  }

  /**
   * Get key information preserved from the last compression
   */
  getPreservedKeyInfo(): KeyInformation | null {
    return this.lastEnhancedResult?.preservedInfo || null;
  }

  /**
   * Recover full context from an archive
   *
   * @param archiveId - Optional archive ID, or undefined for most recent
   * @returns The full context messages, or undefined if not available
   */
  recoverFullContext(archiveId?: string): CodeBuddyMessage[] | undefined {
    if (!this.enhancedCompressor) {
      logger.warn('Enhanced compression not enabled - no archives available');
      return undefined;
    }

    const messages = this.enhancedCompressor.recoverContext(archiveId);
    if (messages) {
      logger.info(`Recovered full context: ${messages.length} messages`);
    } else {
      logger.warn('No context archive found');
    }
    return messages;
  }

  /**
   * List available context archives
   */
  listContextArchives(): Array<{
    id: string;
    timestamp: Date;
    messageCount: number;
    tokenCount: number;
  }> {
    if (!this.enhancedCompressor) {
      return [];
    }
    return this.enhancedCompressor.listArchives();
  }

  /**
   * Get enhanced compression configuration
   */
  getEnhancedCompressionConfig(): Partial<EnhancedCompressionConfig> | null {
    if (!this.enhancedCompressor) {
      return null;
    }
    return this.enhancedCompressor.getConfig();
  }

  /**
   * Update enhanced compression configuration
   */
  updateEnhancedCompressionConfig(config: Partial<EnhancedCompressionConfig>): void {
    if (this.enhancedCompressor) {
      this.enhancedCompressor.updateConfig(config);
    }
  }

  /**
   * Enable or disable enhanced compression
   */
  setEnhancedCompressionEnabled(enabled: boolean): void {
    this.config.enableEnhancedCompression = enabled;

    if (enabled && !this.enhancedCompressor) {
      this.enhancedCompressor = new EnhancedContextCompressor(
        this.tokenCounter,
        this.config.enhancedCompressionConfig,
        this.segmentArchive,
      );
      logger.info('Enhanced compression enabled');
    } else if (!enabled) {
      logger.info('Enhanced compression disabled');
    }
  }

  /**
   * Get detailed compression statistics
   */
  getCompressionStats(): {
    totalCompressions: number;
    totalTokensSaved: number;
    averageCompressionRatio: number;
    lastCompression: Date | null;
    archivesAvailable: number;
    lastStrategiesUsed: string[];
  } {
    const archives = this.listContextArchives();
    const lastResult = this.lastEnhancedResult;

    return {
      totalCompressions: this.compressionCount,
      totalTokensSaved: this.totalTokensSaved,
      averageCompressionRatio: lastResult?.metrics.compressionRatio || 1,
      lastCompression: this.lastCompressionTime,
      archivesAvailable: archives.length,
      lastStrategiesUsed: lastResult?.metrics.strategiesApplied || [],
    };
  }

  /**
   * Format compression statistics as human-readable string
   */
  formatCompressionStats(): string {
    const stats = this.getCompressionStats();
    const lines = [
      'Context Compression Statistics:',
      `  Total compressions: ${stats.totalCompressions}`,
      `  Total tokens saved: ${stats.totalTokensSaved.toLocaleString()}`,
      `  Average compression ratio: ${stats.averageCompressionRatio.toFixed(2)}x`,
      `  Last compression: ${stats.lastCompression?.toISOString() || 'Never'}`,
      `  Archives available: ${stats.archivesAvailable}`,
      `  Last strategies used: ${stats.lastStrategiesUsed.join(', ') || 'None'}`,
    ];

    // Add preserved info if available
    const preserved = this.getPreservedKeyInfo();
    if (preserved) {
      lines.push('');
      lines.push('Last Compression Preserved:');
      lines.push(`  Decisions: ${preserved.decisions.length}`);
      lines.push(`  Errors: ${preserved.errors.length}`);
      lines.push(`  File operations: ${preserved.modifiedFiles.length}`);
      lines.push(`  Tool calls: ${preserved.toolCalls.length}`);
    }

    return lines.join('\n');
  }

  // ==========================================================================
  // WS3-T2 — Periodic memory snapshot
  // ==========================================================================

  /**
   * Take a compact snapshot of the session and persist it to
   * `.codebuddy/context-snapshot.json` (latest wins). Returns null when the
   * conversation is too small to be worth snapshotting.
   *
   * The summary is privacy-linted before it touches disk (WS3 guard-rail).
   */
  takeSnapshot(
    messages: CodeBuddyMessage[],
    workDir: string = process.cwd(),
  ): ContextSnapshot | null {
    if (!messages || messages.length < 4) return null;

    const snapshot: ContextSnapshot = {
      sessionId: this.sessionId,
      takenAt: new Date().toISOString(),
      stats: {
        messageCount: messages.length,
        tokenCount: this.countTokens(messages),
        compressionCount: this.compressionCount,
        totalTokensSaved: this.totalTokensSaved,
      },
      summary: redactSecrets(this.createSummary(messages)),
    };

    if (!isHeadlessProjectStateSuspended()) {
      try {
        const dir = path.join(workDir, '.codebuddy');
        fs.mkdirSync(dir, { recursive: true });
        writeJsonAtomicSync(path.join(dir, 'context-snapshot.json'), snapshot, { mode: 0o600 });
      } catch (err) {
        logger.debug('Context snapshot write failed', { error: String(err) });
        return null;
      }
    }

    this.snapshotCount++;
    try {
      const runStore = RunStore.getInstance();
      if (runStore.getCurrentRunId()) {
        runStore.appendEvent('context_snapshot', {
          sessionId: snapshot.sessionId,
          messageCount: snapshot.stats.messageCount,
          tokenCount: snapshot.stats.tokenCount,
          snapshotCount: this.snapshotCount,
        });
      }
    } catch {
      // Observability must never break the snapshot path.
    }
    return snapshot;
  }

  /**
   * Start the periodic snapshot loop for long sessions (12–15 h).
   *
   * Interval resolution: explicit param → `CODEBUDDY_SNAPSHOT_INTERVAL_MIN`
   * env (minutes) → 45 min default. `0` (or negative) disables. The timer
   * is unref'd so it never keeps a finished process alive.
   */
  startPeriodicSnapshot(
    getMessages: () => CodeBuddyMessage[],
    intervalMs?: number,
    workDir: string = process.cwd(),
  ): void {
    this.stopPeriodicSnapshot();

    let resolved = intervalMs;
    if (resolved === undefined) {
      const envMin = parseInt(process.env.CODEBUDDY_SNAPSHOT_INTERVAL_MIN || '45', 10);
      resolved = (Number.isFinite(envMin) ? envMin : 45) * 60_000;
    }
    if (!resolved || resolved <= 0) return;

    this.snapshotTimer = setInterval(() => {
      try {
        this.takeSnapshot(getMessages(), workDir);
      } catch (err) {
        logger.debug('Periodic context snapshot failed', { error: String(err) });
      }
    }, resolved);
    this.snapshotTimer.unref();
  }

  /** Stop the periodic snapshot loop (idempotent). */
  stopPeriodicSnapshot(): void {
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }
  }
}

// Re-export types for convenience
export type {
  KeyInformation,
  ContextArchive,
  CompressionMetrics,
  EnhancedCompressionResult,
};

/**
 * Create a context manager with auto-detection of model limits
 */
export function createContextManager(
  model: string,
  maxTokens?: number,
  workingDirectory?: string,
  baseURL?: string,
): ContextManagerV2 {
  // Use getModelToolConfig for glob-pattern matching (covers grok-3*, grok-4*, claude-*, etc.)
  const toolConfig = getModelToolConfig(model, undefined, baseURL);
  const detectedLimit = maxTokens || toolConfig.contextWindow || 8192;

  return new ContextManagerV2({
    model,
    baseURL,
    maxContextTokens: detectedLimit,
    responseReserveTokens: Math.floor(detectedLimit * 0.125), // 12.5% reserve
    // The absolute auto-compact gate (mistral-vibe style, default 200K) was
    // DEAD for every sub-200K model: the default exceeded the whole window,
    // so shouldAutoCompact() could never fire on it. Clamp it to the window;
    // for ≥200K-window models (grok 2M…) the 200K cap keeps its meaning.
    autoCompactThreshold: Math.min(200_000, detectedLimit),
    ...(workingDirectory ? { workingDirectory } : {}),
  });
}

// Singleton for simple usage
let defaultManager: ContextManagerV2 | null = null;

export function getContextManager(): ContextManagerV2 {
  if (!defaultManager) {
    defaultManager = new ContextManagerV2();
  }
  return defaultManager;
}
