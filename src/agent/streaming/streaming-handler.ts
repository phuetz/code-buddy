/**
 * Streaming Handler Module
 *
 * Handles message streaming and accumulation for the agent.
 * Implements delta reduction (messageReducer pattern), content sanitization,
 * token counting during streaming, and tool call extraction from content.
 *
 * @module agent/streaming
 */

import { newToolCallId } from '../../utils/tool-call-id.js';
import type { AnthropicContentBlock } from '../../codebuddy/providers/anthropic-message-codec.js';
import { CodeBuddyToolCall } from '../../codebuddy/client.js';
import { TokenCounter, createTokenCounter } from '../../context/token-counter.js';
import { DEFAULT_TOKENIZER_MODEL } from '../../config/model-fallbacks.js';
import { sanitizeLLMOutput, extractCommentaryToolCalls, ExtractedToolCall } from '../../utils/sanitize.js';
import { extractTextToolCalls, mayBecomeTextToolCall } from '../../utils/text-tool-calls.js';
import { reduceStreamChunk } from './message-reducer.js';

/**
 * Configuration options for the StreamingHandler.
 */
export interface StreamingConfig {
  /** Whether to sanitize LLM output (remove control tokens). Default: true */
  sanitizeOutput?: boolean;

  /**
   * Whether to read tool calls the model wrote as text. Default: true.
   * A function is read again when each response starts: routing and failover
   * can change the target.
   */
  extractToolCalls?: boolean | (() => boolean);

  /** Whether to track token counts during streaming. Default: true */
  trackTokens?: boolean;

  /** Model name for token counting. Default: 'gpt-4' */
  model?: string;

  /** Minimum interval (ms) between token count updates. Default: 500 */
  tokenUpdateInterval?: number;
}

/**
 * Represents a raw chunk of streaming data from the LLM API.
 * This is the raw chunk format from OpenAI-compatible APIs.
 * Note: This is distinct from the agent's StreamingChunk in types.ts
 * which is the processed chunk yielded by the agent.
 */
export interface RawStreamingChunk {
  /** Unique identifier for the chunk */
  id?: string;

  /** Object type (usually 'chat.completion.chunk') */
  object?: string;

  /** Timestamp of creation */
  created?: number;

  /** Model that generated the chunk */
  model?: string;

  /** Array of choices containing delta updates */
  choices?: Array<{
    /** Index of the choice */
    index?: number;

    /** Delta update containing incremental content */
    delta?: {
      /** Role of the message (usually only in first chunk) */
      role?: string;

      /** Content delta (text fragment) */
      content?: string;

      /** Reasoning/thinking content delta (Claude thinking, Grok reasoning) */
      reasoning_content?: string;

      /** Alternative field name for reasoning (some providers) */
      reasoning?: string;

      /** Tool calls delta (incremental tool call data) */
      tool_calls?: Array<{
        /** Index of the tool call in the array */
        index?: number;

        /** Unique identifier for the tool call */
        id?: string;

        /** Type of tool call (usually 'function') */
        type?: string;

        /** Function details */
        function?: {
          /** Function name (usually only in first chunk for this tool) */
          name?: string;

          /** Arguments string (accumulated across chunks) */
          arguments?: string;
        };
      }>;
    };

    /** Reason for finishing (null while streaming) */
    finish_reason?: string | null;
  }>;

  /** Usage information (may be provided at end of stream) */
  usage?: {
    costParts?: import('../../codebuddy/providers/anthropic-advisor.js').AdvisorCostPart[];
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /** USD billed for this call (OpenRouter). Absent on most providers. */
    cost?: number;
    cached_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

/**
 * Token counters as the PROVIDER reported them for one streamed round.
 * A field is present only when the provider actually sent it.
 */
export interface ProviderStreamUsage {
  costParts?: import('../../codebuddy/providers/anthropic-advisor.js').AdvisorCostPart[];
  promptTokens?: number;
  completionTokens?: number;
  cost?: number;
  cachedTokens?: number;
  /** USD the provider billed for this round, when it sent `usage.cost`. */
  reportedCostUsd?: number;
}

function normalizeUsageCount(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

/**
 * Result of processing a streaming chunk.
 */
export interface ProcessedChunk {
  /** Sanitized content to display (may be empty if only control tokens) */
  displayContent: string;

  /** Raw content before sanitization */
  rawContent: string;

  /** Whether new tool calls were detected */
  hasNewToolCalls: boolean;

  /** Current accumulated tool calls (if any) */
  toolCalls?: CodeBuddyToolCall[];

  /** Current token count estimate */
  tokenCount?: number;

  /** Whether a token count update should be emitted */
  shouldEmitTokenCount: boolean;

  /** Reasoning/thinking content delta (if present in this chunk) */
  reasoningContent?: string;
}

/**
 * Result of tool call extraction from accumulated content.
 */
export interface ExtractedToolCallsResult {
  /** Tool calls in OpenAI format */
  toolCalls: CodeBuddyToolCall[];

  /** Content with tool call patterns removed */
  remainingContent: string;
}

/**
 * Accumulated message state during streaming.
 */
export interface AccumulatedMessage {
  /** Role of the message */
  role?: string;

  /** Accumulated content string */
  content?: string;

  /** Accumulated tool calls */
  tool_calls?: CodeBuddyToolCall[];
  anthropic_content?: AnthropicContentBlock[];
  anthropic_advisor_state?: import('../../codebuddy/providers/anthropic-advisor.js').AdvisorConversationState;

  /**
   * The terminal `finish_reason`/`stop_reason` reported by the provider on the
   * final chunk (`'stop'` | `'length'` | `'tool_calls'` | …). Used by the
   * executor's in-loop recovery to detect a length-truncated turn.
   */
  finishReason?: string | null;

  /** Any additional fields from the API */
  [key: string]: unknown;
}

interface StreamingSuppressionMarker {
  start: string;
  ends: readonly string[];
}

// Block/control markers already removed by sanitizeLLMOutput. Streaming must
// recognize them incrementally because providers may split any marker across
// deltas; sanitizing each delta independently leaks both the marker and the
// hidden block before the complete response can be cleaned.
const STREAMING_SUPPRESSION_MARKERS: readonly StreamingSuppressionMarker[] = [
  { start: '<think>', ends: ['</think>'] },
  { start: '<reasoning>', ends: ['</reasoning>'] },
  { start: '[INST]', ends: ['[/INST]'] },
  { start: '<<SYS>>', ends: ['<</SYS>>'] },
  // Harmony reasoning: hidden like <think>, not just its tokens.
  { start: '<|channel|>analysis<|message|>', ends: ['<|end|>'] },
  { start: '<|channel|>analysis <|message|>', ends: ['<|end|>'] },
  // Harmony names its role and its channel in clear; the empty end hides the header only.
  { start: '<|start|>assistant', ends: [''] },
  { start: '<|channel|>final<|message|>', ends: [''] },
  { start: '<|channel', ends: ['>'] },
  { start: '<|message', ends: ['>'] },
  { start: '<|tool_call', ends: ['>'] },
  { start: '<|constrain', ends: ['>'] },
  { start: '<channel|', ends: ['>'] },
  { start: '<message|', ends: ['>'] },
  { start: '<tool_call|', ends: ['>'] },
  { start: '<constrain|', ends: ['>'] },
  { start: '<|', ends: ['|>'] },
  { start: '＜｜', ends: ['｜＞'] },
  { start: '\\u003c|', ends: ['|\\u003e'] },
];

function longestTrailingMarkerPrefix(text: string, markers: readonly string[]): string {
  let longest = '';
  for (const marker of markers) {
    const maxLength = Math.min(text.length, marker.length - 1);
    for (let length = maxLength; length > longest.length; length--) {
      if (text.endsWith(marker.slice(0, length))) {
        longest = text.slice(-length);
        break;
      }
    }
  }
  return longest;
}

/**
 * StreamingHandler manages the accumulation and processing of streaming
 * responses from LLM APIs. It handles:
 *
 * - Delta reduction: Accumulating incremental updates into a complete message
 * - Content sanitization: Removing LLM control tokens from output
 * - Token counting: Real-time estimation of token usage
 * - Tool call extraction: Detecting tool calls from both native format and commentary patterns
 *
 * @example
 * ```typescript
 * const handler = new StreamingHandler({ sanitizeOutput: true });
 *
 * for await (const chunk of stream) {
 *   const result = handler.accumulateChunk(chunk);
 *   if (result.displayContent) {
 *     console.log(result.displayContent);
 *   }
 *   if (result.hasNewToolCalls) {
 *     console.log('Tool calls:', result.toolCalls);
 *   }
 * }
 *
 * const finalMessage = handler.getAccumulatedMessage();
 * handler.reset();
 * ```
 */
export class StreamingHandler {
  private config: Required<StreamingConfig>;
  private accumulatedMessage: AccumulatedMessage = {};
  private accumulatedRawContent: string = '';
  private accumulatedReasoningContent: string = '';
  private accumulatedFinishReason: string | null = null;
  private tokenCounter: TokenCounter | null = null;
  private lastTokenUpdate: number = 0;
  private toolCallsYielded: boolean = false;
  private pendingDisplayContent: string = '';
  private displaySuppressionEnds: readonly string[] | null = null;
  /** Start of a message that may be calls only; `null` once shown to the user. */
  private heldCallText: string | null = null;
  private readsTextCalls = false;
  private textCallsArmed = false;
  private providerUsage: ProviderStreamUsage | null = null;

  /**
   * Creates a new StreamingHandler instance.
   *
   * @param config - Configuration options for the handler
   */
  constructor(config: StreamingConfig = {}) {
    this.config = {
      sanitizeOutput: config.sanitizeOutput ?? true,
      extractToolCalls: config.extractToolCalls ?? true,
      trackTokens: config.trackTokens ?? true,
      model: config.model ?? DEFAULT_TOKENIZER_MODEL,
      tokenUpdateInterval: config.tokenUpdateInterval ?? 500,
    };

    if (this.config.trackTokens) {
      this.tokenCounter = createTokenCounter(this.config.model);
    }
  }

  /**
   * At the first chunk, not before: a failover inside the request changes who
   * answers, and at construction the owner of the setting is not ready.
   */
  private armTextCalls(): void {
    if (this.textCallsArmed) return;
    this.textCallsArmed = true;
    const setting = this.config.extractToolCalls;
    this.readsTextCalls = typeof setting === 'function' ? setting() : setting;
    this.heldCallText = this.readsTextCalls ? '' : null;
  }

  /** Follow a model change: token counts depend on the tokenizer. */
  setModel(model: string): void {
    if (model === this.config.model) return;
    this.config.model = model;
    if (this.config.trackTokens) {
      this.tokenCounter?.dispose();
      this.tokenCounter = createTokenCounter(model);
    }
  }

  /**
   * Processes a streaming chunk and accumulates it into the message.
   *
   * @param chunk - The streaming chunk from the API
   * @returns Processed chunk with display content and metadata
   */
  accumulateChunk(chunk: RawStreamingChunk): ProcessedChunk {
    // A provider that honours `stream_options.include_usage` sends its real
    // counters in a trailing chunk that carries NO choices — capture it before
    // the early return below, otherwise the only usage the server can report
    // is a `length / 4` guess.
    this.captureProviderUsage(chunk);

    // Skip chunks without choices
    if (!chunk.choices?.[0]) {
      return {
        displayContent: '',
        rawContent: '',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      };
    }

    // Detect reasoning/thinking content
    const delta = chunk.choices[0].delta;
    const reasoningDelta = delta?.reasoning_content || delta?.reasoning || '';
    if (reasoningDelta) {
      this.accumulatedReasoningContent += reasoningDelta;
    }

    // Accumulate the message using reducer
    this.accumulatedMessage = reduceStreamChunk(
      this.accumulatedMessage,
      chunk
    ) as AccumulatedMessage;

    // Capture the terminal finish_reason (present on the final chunk). The last
    // non-null value wins so a trailing usage-only chunk can't clear it.
    if (chunk.choices[0].finish_reason) {
      this.accumulatedFinishReason = chunk.choices[0].finish_reason;
    }

    this.armTextCalls();

    // Extract content delta
    const rawContentDelta = chunk.choices[0].delta?.content || '';
    this.accumulatedRawContent += rawContentDelta;

    // Sanitize content for display
    const displayContent = this.holdPossibleCall(this.config.sanitizeOutput
      ? this.sanitizeStreamingDelta(rawContentDelta)
      : rawContentDelta);

    // Check for tool calls
    const toolCalls = this.accumulatedMessage.tool_calls;
    let hasNewToolCalls = false;

    if (!this.toolCallsYielded && Array.isArray(toolCalls) && toolCalls.length > 0) {
      // Check if we have at least one complete tool call with a function name
      const hasCompleteTool = toolCalls.some(
        (tc: unknown) =>
          typeof tc === 'object' &&
          tc !== null &&
          'function' in tc &&
          typeof (tc as CodeBuddyToolCall).function === 'object' &&
          (tc as CodeBuddyToolCall).function !== null &&
          'name' in (tc as CodeBuddyToolCall).function
      );

      if (hasCompleteTool) {
        hasNewToolCalls = true;
        this.toolCallsYielded = true;
      }
    }

    // Calculate token count if enabled.
    //
    // Trigger on ANY token-relevant delta — not just `displayContent`.
    // Bug caught by gpt-5.5 audit (Phase d.25): a turn that emits only
    // tool_calls (no text content) or only reasoning chunks would never
    // update the running token count, so the per-turn token usage line
    // shown in the TUI was wrong for those turns. Now we also recount
    // when reasoning streams in or when tool_calls accumulate.
    let tokenCount: number | undefined;
    let shouldEmitTokenCount = false;

    const hasTokenRelevantDelta =
      !!displayContent ||
      !!reasoningDelta ||
      (Array.isArray(this.accumulatedMessage.tool_calls) &&
        this.accumulatedMessage.tool_calls.length > 0);

    if (this.config.trackTokens && this.tokenCounter && hasTokenRelevantDelta) {
      const contentTokens = this.tokenCounter.estimateStreamingTokens(
        this.accumulatedRawContent
      );
      const reasoningTokens = this.accumulatedReasoningContent
        ? this.tokenCounter.estimateStreamingTokens(this.accumulatedReasoningContent)
        : 0;
      const toolCallTokens = this.accumulatedMessage.tool_calls
        ? this.tokenCounter.countTokens(
            JSON.stringify(this.accumulatedMessage.tool_calls)
          )
        : 0;

      tokenCount = contentTokens + reasoningTokens + toolCallTokens;

      // Check if we should emit a token count update
      const now = Date.now();
      if (now - this.lastTokenUpdate > this.config.tokenUpdateInterval) {
        this.lastTokenUpdate = now;
        shouldEmitTokenCount = true;
      }
    }

    return {
      displayContent,
      rawContent: rawContentDelta,
      hasNewToolCalls,
      toolCalls: hasNewToolCalls ? (toolCalls as CodeBuddyToolCall[]) : undefined,
      tokenCount,
      shouldEmitTokenCount,
      reasoningContent: reasoningDelta || undefined,
    };
  }

  /**
   * Extracts tool calls written as text by models that don't send native
   * ones. Accepted shapes and the "calls only" rule: see text-tool-calls.ts.
   *
   * @param allowedNames - Tools really offered in this round; no other can run
   * @returns Extracted tool calls and remaining content
   */
  extractToolCalls(allowedNames: Iterable<string>): ExtractedToolCallsResult {
    if (allowedNames == null) throw new TypeError('extractToolCalls() needs the names of the offered tools');
    if (!this.readsTextCalls || !this.accumulatedRawContent) {
      return {
        toolCalls: [],
        remainingContent: this.accumulatedRawContent,
      };
    }

    // Check if we already have native tool calls
    const existingToolCalls = this.accumulatedMessage.tool_calls;
    if (Array.isArray(existingToolCalls) && existingToolCalls.length > 0) {
      return {
        toolCalls: [],
        remainingContent: this.accumulatedRawContent,
      };
    }

    const extractedCalls = extractTextToolCalls(this.accumulatedRawContent, allowedNames);

    if (extractedCalls.length === 0) {
      return {
        toolCalls: [],
        remainingContent: this.accumulatedRawContent,
      };
    }

    // Convert extracted calls to OpenAI tool call format
    const convertedCalls: CodeBuddyToolCall[] = extractedCalls.map(
      (tc) => ({
        id: newToolCallId('text'),
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        },
      })
    );

    // The message held nothing but calls: no text is left to show.
    const remainingContent = '';
    this.heldCallText = null;
    this.accumulatedMessage.tool_calls = convertedCalls;
    this.accumulatedMessage.content = remainingContent;
    this.accumulatedRawContent = remainingContent;
    this.toolCallsYielded = true;

    return {
      toolCalls: convertedCalls,
      remainingContent,
    };
  }

  /**
   * Gets the current accumulated message state.
   *
   * @returns The accumulated message with all processed content and tool calls
   */
  getAccumulatedMessage(): AccumulatedMessage {
    return { ...this.accumulatedMessage, finishReason: this.accumulatedFinishReason };
  }

  /**
   * Gets the raw accumulated content before sanitization.
   * Useful for tool call extraction that needs the original patterns.
   *
   * @returns The raw accumulated content string
   */
  getRawContent(): string {
    return this.accumulatedRawContent;
  }

  /**
   * Gets the sanitized accumulated content.
   *
   * @returns The sanitized content string
   */
  getSanitizedContent(): string {
    if (this.config.sanitizeOutput) {
      return sanitizeLLMOutput(this.accumulatedRawContent);
    }
    return this.accumulatedRawContent;
  }

  /**
   * Flush a benign marker prefix held at the end of a completed stream.
   * Unterminated hidden/control blocks stay suppressed.
   */
  flushDisplayContent(): string {
    const held = this.heldCallText ?? '';
    this.heldCallText = null;
    if (!this.config.sanitizeOutput) return held;
    if (this.displaySuppressionEnds) {
      this.pendingDisplayContent = '';
      this.displaySuppressionEnds = null;
      return held;
    }
    const content = sanitizeLLMOutput(this.pendingDisplayContent);
    this.pendingDisplayContent = '';
    return held + content;
  }

  /** Keep back the start of a message that may be a raw call; release prose at once. */
  private holdPossibleCall(visible: string): string {
    if (this.heldCallText === null || !visible) return visible;
    const text = this.heldCallText + visible;
    if (mayBecomeTextToolCall(text)) {
      this.heldCallText = text;
      return '';
    }
    this.heldCallText = null;
    return text;
  }

  /**
   * Gets the current token count estimate.
   *
   * @returns Token count or undefined if tracking is disabled
   */
  getTokenCount(): number | undefined {
    if (!this.config.trackTokens || !this.tokenCounter) {
      return undefined;
    }

    const contentTokens = this.tokenCounter.estimateStreamingTokens(
      this.accumulatedRawContent
    );
    const toolCallTokens = this.accumulatedMessage.tool_calls
      ? this.tokenCounter.countTokens(
          JSON.stringify(this.accumulatedMessage.tool_calls)
        )
      : 0;

    return contentTokens + toolCallTokens;
  }

  /**
   * Checks if tool calls have been yielded/detected.
   *
   * @returns True if tool calls have been detected and yielded
   */
  hasYieldedToolCalls(): boolean {
    return this.toolCallsYielded;
  }

  /**
   * Returns the counters the provider itself reported for this round, or
   * `undefined` when it reported none. Never a local estimate: the caller must
   * be able to tell a measured number from a guessed one.
   */
  getProviderUsage(): ProviderStreamUsage | undefined {
    return this.providerUsage ?? undefined;
  }

  private captureProviderUsage(chunk: RawStreamingChunk): void {
    const usage = chunk.usage;
    if (!usage) return;
    const promptTokens = normalizeUsageCount(usage.prompt_tokens);
    const completionTokens = normalizeUsageCount(usage.completion_tokens);
    const cachedTokens = normalizeUsageCount(
      usage.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens,
    );
    const reportedCostUsd = typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0
      ? usage.cost
      : undefined;
    if (
      promptTokens === undefined
      && completionTokens === undefined
      && cachedTokens === undefined
      && reportedCostUsd === undefined
    ) {
      return;
    }
    this.providerUsage = {
      ...(this.providerUsage ?? {}),
      ...(usage.costParts ? { costParts: usage.costParts } : {}),
      ...(reportedCostUsd !== undefined ? { cost: reportedCostUsd } : {}),
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    };
  }

  /**
   * Resets the handler state for a new streaming session.
   * Call this before processing a new response stream.
   */
  reset(): void {
    this.accumulatedMessage = {};
    this.accumulatedRawContent = '';
    this.accumulatedReasoningContent = '';
    this.accumulatedFinishReason = null;
    this.lastTokenUpdate = 0;
    this.toolCallsYielded = false;
    this.pendingDisplayContent = '';
    this.displaySuppressionEnds = null;
    this.providerUsage = null;
    this.textCallsArmed = false;
    this.readsTextCalls = false;
    this.heldCallText = null;
  }

  private sanitizeStreamingDelta(rawContentDelta: string): string {
    this.pendingDisplayContent += rawContentDelta;
    let visible = '';

    while (this.pendingDisplayContent) {
      if (this.displaySuppressionEnds) {
        let closingIndex = -1;
        let closingMarker = '';
        for (const end of this.displaySuppressionEnds) {
          const index = this.pendingDisplayContent.indexOf(end);
          if (index >= 0 && (closingIndex < 0 || index < closingIndex)) {
            closingIndex = index;
            closingMarker = end;
          }
        }
        if (closingIndex < 0) {
          this.pendingDisplayContent = longestTrailingMarkerPrefix(
            this.pendingDisplayContent,
            this.displaySuppressionEnds,
          );
          break;
        }
        this.pendingDisplayContent = this.pendingDisplayContent.slice(
          closingIndex + closingMarker.length,
        );
        this.displaySuppressionEnds = null;
        continue;
      }

      let openingIndex = -1;
      let openingMarker: StreamingSuppressionMarker | null = null;
      for (const marker of STREAMING_SUPPRESSION_MARKERS) {
        const index = this.pendingDisplayContent.indexOf(marker.start);
        if (
          index >= 0 &&
          (
            openingIndex < 0 ||
            index < openingIndex ||
            (index === openingIndex && marker.start.length > (openingMarker?.start.length ?? 0))
          )
        ) {
          openingIndex = index;
          openingMarker = marker;
        }
      }

      if (openingMarker) {
        const rest = this.pendingDisplayContent.slice(openingIndex);
        if (STREAMING_SUPPRESSION_MARKERS.some(({ start }) => start.length > rest.length && start.startsWith(rest))) {
          // A longer marker may still complete: wait for the next chunk.
          visible += sanitizeLLMOutput(this.pendingDisplayContent.slice(0, openingIndex));
          this.pendingDisplayContent = rest;
          break;
        }
        visible += sanitizeLLMOutput(this.pendingDisplayContent.slice(0, openingIndex));
        this.pendingDisplayContent = this.pendingDisplayContent.slice(
          openingIndex + openingMarker.start.length,
        );
        this.displaySuppressionEnds = openingMarker.ends;
        continue;
      }

      const heldPrefix = longestTrailingMarkerPrefix(
        this.pendingDisplayContent,
        STREAMING_SUPPRESSION_MARKERS.map((marker) => marker.start),
      );
      const safeLength = this.pendingDisplayContent.length - heldPrefix.length;
      visible += sanitizeLLMOutput(this.pendingDisplayContent.slice(0, safeLength));
      this.pendingDisplayContent = heldPrefix;
      break;
    }

    return visible;
  }

  /**
   * Disposes of resources used by the handler.
   * Call this when the handler is no longer needed.
   */
  dispose(): void {
    if (this.tokenCounter) {
      this.tokenCounter.dispose();
      this.tokenCounter = null;
    }
  }
}

// Re-export utility functions for convenience
export { sanitizeLLMOutput, extractCommentaryToolCalls };
export type { ExtractedToolCall };
