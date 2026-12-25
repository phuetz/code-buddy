/**
 * Context Compression
 * 
 * Provides various strategies to reduce the token count of a conversation
 * while maintaining its coherence and essential instructions.
 */

import type { CodeBuddyMessage } from '../codebuddy/client.js';
import { estimateImageUrlTokens, TokenCounter } from './token-counter.js';
import { CompressionResult } from './types.js';
import { partitionHistory, fitActiveRounds, groupStart, lastTurnStart, recentStart } from './turn-boundary.js';
import { repairToolCallPairs } from './transcript-repair.js';

/**
 * Options to control the compression process.
 */
export interface CompressionOptions {
  /** Target ratio to compress the older parts of the conversation. */
  targetRatio?: number;
  /** Whether to ensure the system prompt is never removed. */
  preserveSystemPrompt?: boolean;
  /** Number of most recent messages to protect from any compression. */
  preserveRecentMessages?: number;
}

/**
 * Context Compression Engine.
 * Implements a multi-stage approach to context reduction:
 * 1. Tool Truncation: Shortens long tool outputs (logs, file contents).
 * 2. Sliding Window: Removes the oldest non-system messages.
 * 3. Drop optional history before sacrificing the active exchange.
 */
export class ContextCompressor {
  /**
   * Creates a new ContextCompressor.
   * @param tokenCounter - Implementation used to measure the impact of compression.
   */
  constructor(private tokenCounter: TokenCounter) {}

  /**
   * Compresses a list of messages to fit within a specific token limit.
   * 
   * @param messages - The messages to compress.
   * @param tokenLimit - The maximum allowed tokens.
   * @param options - Compression constraints.
   * @returns A result object containing the new message list and compression stats.
   */
  compress(
    messages: CodeBuddyMessage[], 
    tokenLimit: number,
    options: CompressionOptions = {}
  ): CompressionResult {
    messages = repairToolCallPairs(messages);
    const initialTokens = this.countTotalTokens(messages);
    if (initialTokens <= tokenLimit) {
      return {
        compressed: false,
        messages,
        tokensReduced: 0,
        strategy: 'none'
      };
    }

    const { conversation, restoreCompacted } = partitionHistory(messages);
    const restore = (items: CodeBuddyMessage[]) =>
      restoreCompacted(items, candidate => this.countTotalTokens(candidate) <= tokenLimit);
    const count = options.preserveRecentMessages ?? 2;
    const split = recentStart(conversation, count);
    const older = this.truncateToolOutputs(conversation.slice(0, split));
    const recent = conversation.slice(split);
    let output = restore([...older, ...recent]);
    let tokens = this.countTotalTokens(output);
    let strategy: CompressionResult['strategy'] = 'tool_truncation';

    if (tokens > tokenLimit) {
      // The requested window is a preference. Only the current turn is mandatory.
      strategy = 'sliding_window';
      const history = [...older, ...recent];
      const active = lastTurnStart(history);
      let start = active;
      const turn = history.slice(active);
      const probe = restore(turn);
      // A probe that already dropped early rounds leaves no room for older
      // turns: its leftover tokens must not bring the whole history back.
      const kept = new Set(probe);
      let remaining = turn.every(m => kept.has(m)) ? tokenLimit - this.countTotalTokens(probe) : -1;
      const priming = this.countTotalTokens([]);
      while (start > 0) {
        const previous = groupStart(history, start - 1);
        const cost = this.countTotalTokens(history.slice(previous, start)) - priming;
        if (cost > remaining) break;
        remaining -= cost;
        start = previous;
      }
      if (start > split) strategy = 'hard_truncation';
      const tail = history.slice(start);
      output = restore(remaining < 0
        ? fitActiveRounds(tail, candidate => this.countTotalTokens(restore(candidate)) <= tokenLimit)
        : tail);
      tokens = this.countTotalTokens(output);
    }
    // V3 rejects an oversized mandatory turn before the provider call.
    return { compressed: true, messages: output, tokensReduced: initialTokens - tokens, strategy };
  }

  /**
   * Helper to count tokens for a list of messages.
   */
  private countTotalTokens(messages: CodeBuddyMessage[]): number {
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
   * Strategy: Truncate long content from tool messages.
   */
  private truncateToolOutputs(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
    const MAX_TOOL_OUTPUT = 500;
    return messages.map(msg => {
      if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > MAX_TOOL_OUTPUT) {
        return {
          ...msg,
          content: msg.content.slice(0, MAX_TOOL_OUTPUT) + '... [truncated]'
        };
      }
      return msg;
    });
  }
}
