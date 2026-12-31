/**
 * R29 D3 — après un repli, les statistiques décrivent le résultat réellement
 * envoyé, pas la tentative enhanced rejetée.
 */
import { describe, expect, it, vi } from 'vitest';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { getUserHooksManager } from '../../src/hooks/user-hooks.js';
import type { EnhancedCompressionResult } from '../../src/context/types.js';

const REJECTED_STRATEGIES = [
  'sliding_window_overlap',
  'smart_tool_truncation',
  'intelligent_summarization',
  'importance_removal',
];

function rejectedEnhancedResult(): EnhancedCompressionResult {
  return {
    compressed: true,
    messages: [{ role: 'system', content: 'enhanced dropped the current request' }],
    tokensReduced: 1124,
    strategy: 'importance_weighted',
    metrics: {
      originalTokens: 2000,
      finalTokens: 876,
      compressionRatio: 2000 / 876,
      messagesRemoved: 20,
      messagesSummarized: 1,
      toolResultsTruncated: 4,
      compressionTimeMs: 3,
      estimatedRetention: 876 / 2000,
      strategiesApplied: [...REJECTED_STRATEGIES],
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

describe('R29 D3 — stats du résultat réellement envoyé', () => {
  it.each([false, true])('reports removed messages and the strategy used (summarize=%s)', summarize => {
    const manager = new ContextManagerV2({
      maxContextTokens: summarize ? 950 : 400,
      responseReserveTokens: 30,
      recentMessagesCount: 3,
      enableSummarization: summarize,
      enableEnhancedCompression: false,
      autoCompactThreshold: 80,
    });
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'Context fixture.' }];
    for (let turn = 0; turn < 12; turn++) {
      messages.push({ role: turn % 2 ? 'assistant' : 'user', content: `Turn ${turn}: ${'text, '.repeat(24)}` });
    }
    messages.push({ role: 'user', content: 'Current request.' });
    try {
      const prepared = manager.prepareMessages(messages);
      const removed = messages.filter(message => !prepared.includes(message)).length;
      expect(removed).toBeGreaterThan(0);
      expect(manager.getLastCompressionResult()).toMatchObject({
        strategy: summarize ? 'summarization' : 'sliding_window',
        metrics: { messagesRemoved: removed },
      });
    } finally {
      manager.dispose();
    }
  });

  it('does not keep rejected enhanced metrics after a successful legacy fallback', () => {
    const mgr = new ContextManagerV2({
      maxContextTokens: 800,
      responseReserveTokens: 50,
      recentMessagesCount: 3,
      enableSummarization: true,
      enableEnhancedCompression: true,
      compressionRatio: 4,
      model: 'gpt-4',
      autoCompactThreshold: 100,
    });
    const lastUser: CodeBuddyMessage = { role: 'user', content: 'LATEST_REQUEST keep stats honest' };
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'short system' }];
    for (let i = 0; i < 24; i++) {
      messages.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i}: ${'x'.repeat(140)}`,
      });
    }
    messages.push(lastUser);

    const host = mgr as unknown as { enhancedCompressor: { compress: (msgs: CodeBuddyMessage[], limit: number) => EnhancedCompressionResult } };
    vi.spyOn(host.enhancedCompressor, 'compress').mockReturnValue(rejectedEnhancedResult());

    const prepared = mgr.prepareMessages(messages);
    const sentTokens = mgr.countTokens(prepared);
    const metrics = mgr.getLastCompressionMetrics();
    const stats = mgr.getCompressionStats();

    expect(prepared.filter(m => m.role === 'user').at(-1)?.content).toBe(lastUser.content);
    expect(sentTokens).toBeLessThanOrEqual(mgr.effectiveLimit);
    expect(metrics?.finalTokens).toBe(sentTokens);
    expect(metrics?.finalTokens).not.toBe(876);
    expect(stats.lastStrategiesUsed).not.toEqual(REJECTED_STRATEGIES);
    expect(stats.lastStrategiesUsed.some(name => REJECTED_STRATEGIES.includes(name))).toBe(false);
    mgr.dispose();
  });

  it('updates the enhanced compression ratio after adding preserved context', () => {
    const manager = new ContextManagerV2({
      maxContextTokens: 800, responseReserveTokens: 50, enableEnhancedCompression: true,
      enableSummarization: false, autoCompactThreshold: 80,
    });
    const system: CodeBuddyMessage = { role: 'system', content: 'Fixture system.' };
    const request: CodeBuddyMessage = { role: 'user', content: 'Current request.' };
    const messages: CodeBuddyMessage[] = [system, { role: 'assistant', content: 'old text '.repeat(120) }, request];
    const initial = rejectedEnhancedResult();
    const result: EnhancedCompressionResult = {
      ...initial,
      messages: [system, request],
      metrics: { ...initial.metrics, finalTokens: manager.countTokens([system, request]) },
      qualityMetrics: {
        compressionRatio: 12, informationRetention: 1, preservedImportanceAvg: 0.9,
        removedImportanceAvg: 0.1, highImportancePreserved: 2, highImportanceRemoved: 0,
        compressionTimeMs: 1,
      },
    };
    const host = manager as unknown as { enhancedCompressor: { compress(): EnhancedCompressionResult } };
    vi.spyOn(host.enhancedCompressor, 'compress').mockReturnValue(result);
    const hook = vi.spyOn(getUserHooksManager(process.cwd()), 'runPreCompact').mockReturnValue('Preserved premise.');

    try {
      const prepared = manager.prepareMessagesRaw(messages, { reason: 'plugin' });
      expect(prepared[0]?.content).toContain('Preserved premise.');
      const final = manager.countTokens(prepared);
      const ratio = manager.countTokens(messages) / final;
      expect(manager.getLastCompressionResult()).toMatchObject({
        messages: prepared,
        metrics: { finalTokens: final, compressionRatio: ratio },
        qualityMetrics: { compressionRatio: ratio },
      });
    } finally {
      hook.mockRestore();
      manager.dispose();
    }
  });
});
