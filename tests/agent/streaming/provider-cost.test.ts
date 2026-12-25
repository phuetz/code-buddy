import { describe, expect, it } from 'vitest';
import { StreamingHandler } from '../../../src/agent/streaming/streaming-handler.js';

describe('provider-reported cost', () => {
  it('keeps tokens when a separate cost-only chunk follows and resets between requests', () => {
    const handler = new StreamingHandler({ trackTokens: false });
    handler.accumulateChunk({ choices: [], usage: { prompt_tokens: 123, completion_tokens: 8 } });
    handler.accumulateChunk({ choices: [], usage: { cost: 0.00873806 } });
    expect(handler.getProviderUsage()).toEqual({ promptTokens: 123, completionTokens: 8, cost: 0.00873806, reportedCostUsd: 0.00873806 });
    handler.reset();
    expect(handler.getProviderUsage()).toBeUndefined();
    handler.accumulateChunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0 } });
    expect(handler.getProviderUsage()?.cost).toBe(0);
    handler.dispose();
  });

  it.each([-1, NaN, Infinity])('does not accept an invalid cost %s as actual billing', (cost) => {
    const handler = new StreamingHandler({ trackTokens: false });
    handler.accumulateChunk({ choices: [], usage: { prompt_tokens: 10, cost } });
    expect(handler.getProviderUsage()).toEqual({ promptTokens: 10 });
    handler.dispose();
  });
});
