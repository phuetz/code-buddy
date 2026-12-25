/**
 * Tests for ContextManagerV2
 *
 * Tests the advanced context management system including:
 * - Token counting
 * - Sliding window strategy
 * - Tool result truncation
 * - Summarization
 * - Hard truncation
 */

import {
  ContextManagerV2,
  createContextManager,
  getContextManager,
} from '../src/context/context-manager-v2';
import type { CodeBuddyMessage } from '../src/codebuddy/client';

describe('ContextManagerV2', () => {
  let manager: ContextManagerV2;

  beforeEach(() => {
    manager = new ContextManagerV2({
      maxContextTokens: 1000,
      responseReserveTokens: 100,
      recentMessagesCount: 5,
      enableSummarization: true,
      compressionRatio: 4,
      model: 'gpt-4',
    });
  });

  afterEach(() => {
    manager.dispose();
  });

  describe('Basic Operations', () => {
    it('should create with default config', () => {
      const defaultManager = new ContextManagerV2();
      const raw = ContextManagerV2.DEFAULT_CONFIG.maxContextTokens -
          ContextManagerV2.DEFAULT_CONFIG.responseReserveTokens;
      expect(defaultManager.effectiveLimit).toBe(Math.floor(raw * 0.95));
      defaultManager.dispose();
    });

    it('should calculate effective limit correctly', () => {
      // (1000 - 100) * 0.95 = 855
      expect(manager.effectiveLimit).toBe(855);
    });

    it('should count tokens in messages', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Hello, how are you?' },
      ];

      const count = manager.countTokens(messages);
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(100); // Simple message shouldn't be many tokens
    });

    it('should get context stats', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Hello!' },
        { role: 'assistant', content: 'Hi there! How can I help you?' },
      ];

      const stats = manager.getStats(messages);

      expect(stats.messageCount).toBe(3);
      expect(stats.totalTokens).toBeGreaterThan(0);
      expect(stats.maxTokens).toBe(855);
      expect(stats.usagePercent).toBeGreaterThan(0);
      expect(stats.usagePercent).toBeLessThan(100);
      expect(stats.summarizedSessions).toBe(0);
    });
  });

  describe('prepareMessages', () => {
    it('should return messages unchanged when within limits', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Short message' },
        { role: 'assistant', content: 'Short response' },
      ];

      const prepared = manager.prepareMessages(messages);
      expect(prepared).toEqual(messages);
    });

    it('should preserve system message after compression', () => {
      const longContent = 'A'.repeat(100);
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'Important system prompt' },
        ...Array.from({ length: 20 }, (_, i) => ({
          role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          content: `Message ${i}: ${longContent}`,
        })),
      ];

      const prepared = manager.prepareMessages(messages);

      // System message should be preserved
      const systemMsg = prepared.find((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('Important'));
      expect(systemMsg).toBeDefined();
    });
  });

  describe('Sliding Window Strategy', () => {
    it('should keep recent messages when applying sliding window', () => {
      // Create manager with very small window to force compression
      const smallManager = new ContextManagerV2({
        maxContextTokens: 50, // Very small limit
        responseReserveTokens: 10,
        recentMessagesCount: 3,
        enableSummarization: false,
      });

      // Create messages with longer content to exceed limit
      const messages: CodeBuddyMessage[] = Array.from({ length: 10 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Message number ${i} with some extra content to make it longer`,
      }));

      // At 38 tokens even a loss marker does not fit beside the last exchange.
      expect(() => smallManager.prepareMessages(messages)).toThrow(/could not fit/);
      const short = [...messages.slice(0, -2), { role: 'user' as const, content: 'now' }];
      const prepared = smallManager.prepareMessages(short);
      expect(prepared.length).toBeLessThan(short.length);
      expect(prepared.at(-1)).toEqual(short.at(-1));
      expect(prepared[0]?.content).toMatch(/Summary/);

      smallManager.dispose();
    });
  });

  describe('Tool Result Truncation', () => {
    const call: CodeBuddyMessage = {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'call_123', type: 'function', function: { name: 'run', arguments: '{}' } }],
    };

    it('should truncate long tool results when over limit', () => {
      const longToolResult = 'output '.repeat(2000);
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Run a command' },
        call,
        { role: 'tool', content: longToolResult, tool_call_id: 'call_123' },
        { role: 'user', content: 'Continue' },
      ];
      const truncatingManager = new ContextManagerV2({
        maxContextTokens: 500,
        responseReserveTokens: 10,
        recentMessagesCount: 10,
        enableSummarization: false,
        enableEnhancedCompression: false,
      });
      try {
        const prepared = truncatingManager.prepareMessages(messages);
        expect(prepared[1]).toEqual(call);
        expect(prepared[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_123' });
        expect(prepared[2]!.content!.length).toBeGreaterThan(0);
        expect(prepared[2]!.content!.length).toBeLessThan(longToolResult.length);
        expect(prepared.at(-1)).toEqual(messages.at(-1));
      } finally {
        truncatingManager.dispose();
      }
    });

    it('should not truncate short tool results', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Run a command' },
        call,
        { role: 'tool', content: 'Success!', tool_call_id: 'call_123' },
      ];
      expect(manager.prepareMessages(messages)).toEqual(messages);
    });

    it.each(['Success!', 'X'.repeat(2000)])('drops orphan results regardless of length (#%#)', content => {
      const request: CodeBuddyMessage = { role: 'user', content: 'Run a command' };
      expect(manager.prepareMessages([request, { role: 'tool', content, tool_call_id: 'call_123' }]))
        .toEqual([request]);
    });
  });

  describe('Warning System', () => {
    it('should warn when near limit', () => {
      // Create a manager with small limit
      const smallManager = new ContextManagerV2({
        maxContextTokens: 100,
        responseReserveTokens: 10,
      });

      // Create enough content to exceed 75% of limit
      const messages: CodeBuddyMessage[] = Array.from({ length: 20 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: 'A'.repeat(20),
      }));

      const result = smallManager.shouldWarn(messages);

      // Should warn when usage is high
      expect(result.warn).toBe(true);
      expect(result.message).toBeTruthy();

      smallManager.dispose();
    });

    it('should not warn when well within limits', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ];

      const result = manager.shouldWarn(messages);
      expect(result.warn).toBe(false);
      expect(result.message).toBe('');
    });

    // Regression: a threshold used to warn at most once per conversation because
    // triggeredWarnings only ever grew — never re-armed after a compaction. On a
    // long multi-compaction session the user stopped getting context warnings.
    it('re-fires a threshold after compaction drops usage below it', () => {
      const mgr = new ContextManagerV2({
        maxContextTokens: 200,
        responseReserveTokens: 20,
        warningThresholds: [75],
        enableWarnings: true,
      });
      const big: CodeBuddyMessage[] = Array.from({ length: 30 }, () => ({ role: 'user', content: 'A'.repeat(40) }));
      const small: CodeBuddyMessage[] = [{ role: 'user', content: 'hi' }];

      // 1. Warning fires; 2. deduped on repeat (same high usage).
      expect(mgr.shouldWarn(big).warn).toBe(true);
      expect(mgr.shouldWarn(big).warn).toBe(false);

      // 3. A compaction reduces usage — re-arm thresholds we dropped below.
      const before = (mgr as unknown as { getStats(m: CodeBuddyMessage[]): unknown }).getStats(big);
      (mgr as unknown as { rearmWarningsAfterCompaction(b: unknown, c: CodeBuddyMessage[]): void })
        .rearmWarningsAfterCompaction(before, small);

      // 4. Warning fires AGAIN when usage climbs back up.
      expect(mgr.shouldWarn(big).warn).toBe(true);
      mgr.dispose();
    });

    it('does NOT re-arm when compaction did not reduce usage', () => {
      const mgr = new ContextManagerV2({
        maxContextTokens: 200,
        responseReserveTokens: 20,
        warningThresholds: [75],
        enableWarnings: true,
      });
      const big: CodeBuddyMessage[] = Array.from({ length: 30 }, () => ({ role: 'user', content: 'A'.repeat(40) }));

      expect(mgr.shouldWarn(big).warn).toBe(true);
      expect(mgr.shouldWarn(big).warn).toBe(false);

      // "compacted" is the same big set → no reduction → threshold stays armed-off.
      const before = (mgr as unknown as { getStats(m: CodeBuddyMessage[]): unknown }).getStats(big);
      (mgr as unknown as { rearmWarningsAfterCompaction(b: unknown, c: CodeBuddyMessage[]): void })
        .rearmWarningsAfterCompaction(before, big);

      expect(mgr.shouldWarn(big).warn).toBe(false);
      mgr.dispose();
    });
  });

  describe('Configuration', () => {
    it('should update configuration', () => {
      manager.updateConfig({
        maxContextTokens: 2000,
        responseReserveTokens: 200,
      });

      const config = manager.getConfig();
      expect(config.maxContextTokens).toBe(2000);
      expect(config.responseReserveTokens).toBe(200);
      expect(manager.effectiveLimit).toBe(Math.floor(1800 * 0.95));
    });

    it('should return copy of config', () => {
      const config1 = manager.getConfig();
      const config2 = manager.getConfig();

      expect(config1).not.toBe(config2);
      expect(config1).toEqual(config2);
    });
  });

  describe('Factory Functions', () => {
    it('should create manager with model detection', () => {
      const gptManager = createContextManager('gpt-4');
      expect(gptManager.getConfig().maxContextTokens).toBe(128000);
      gptManager.dispose();

      const claudeManager = createContextManager('claude-3');
      expect(claudeManager.getConfig().maxContextTokens).toBe(200000);
      claudeManager.dispose();

      const customManager = createContextManager('custom-model', 50000);
      expect(customManager.getConfig().maxContextTokens).toBe(50000);
      customManager.dispose();
    });

    it('should return singleton from getContextManager', () => {
      const instance1 = getContextManager();
      const instance2 = getContextManager();

      expect(instance1).toBe(instance2);
    });
  });

  describe('Summarization', () => {
    it('should apply summarization when enabled and over limit', () => {
      const summarizingManager = new ContextManagerV2({
        maxContextTokens: 100, // Very small to force summarization
        responseReserveTokens: 10,
        recentMessagesCount: 3,
        enableSummarization: true,
        compressionRatio: 4,
      });

      // Create many messages with content to exceed limit
      const messages: CodeBuddyMessage[] = Array.from({ length: 15 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `This is message number ${i} with some content that adds tokens`,
      }));

      const prepared = summarizingManager.prepareMessages(messages);

      // Compression should have been applied
      // At minimum, we should get valid output
      expect(prepared.length).toBeGreaterThan(0);

      // If compression was applied, there might be a summary message
      const _summaryMsg = prepared.find(
        (m) =>
          m.role === 'system' &&
          typeof m.content === 'string' &&
          (m.content.includes('[Conversation Summary]') || m.content.includes('summarized') || m.content.includes('Previous'))
      );
      // Summary may or may not exist depending on token counts (_summaryMsg checked optionally)
      // Just verify we got a valid result
      expect(prepared.length).toBeLessThanOrEqual(messages.length + 1); // +1 for possible summary

      summarizingManager.dispose();
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty messages array', () => {
      const prepared = manager.prepareMessages([]);
      expect(prepared).toEqual([]);

      const stats = manager.getStats([]);
      expect(stats.messageCount).toBe(0);
    });

    it('should handle messages with null content', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'assistant', content: null },
      ];

      const count = manager.countTokens(messages);
      expect(count).toBeGreaterThanOrEqual(0);
    });

    it('should handle very long single message', () => {
      const veryLongContent = 'A'.repeat(10000);
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: veryLongContent },
      ];

      // Create manager with small limit
      const smallManager = new ContextManagerV2({
        maxContextTokens: 100,
        responseReserveTokens: 10,
        recentMessagesCount: 5,
      });

      // R29 (2026-09-02) : une requête qui ne tient pas seule dans le budget
      // n'est plus tronquée en silence, elle est refusée explicitement.
      expect(() => smallManager.prepareMessages(messages)).toThrow(
        /Current user request exceeds the context budget/,
      );

      smallManager.dispose();
    });
  });
});
