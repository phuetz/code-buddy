import { describe, it, expect, vi } from 'vitest';
vi.mock('../../../src/config/model-pricing.js', () => ({
  hasModelPricing: (model: string) => model === 'priced-fixture',
  getModelPricing: (_model: string, tokens: number) => ({ inputPerMillion: tokens > 1000 ? 10 : 2, cachedInputPerMillion: 0.2, outputPerMillion: 8 }),
}));
import { quotedUsageCost } from '../../../src/agent/economizer/auxiliary.js';
import { loadEconomizerConfig } from '../../../src/agent/economizer/config.js';

describe('economizer cost accounting', () => {
  it('counts fresh input, cache reads, 5-minute and 1-hour writes separately', () => {
    const usd = quotedUsageCost('priced-fixture', { prompt_tokens: 1000, input_tokens: 100, cache_read_input_tokens: 600,
      cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 }, completion_tokens: 50 }, loadEconomizerConfig());
    expect(usd).toBeCloseTo((200 + 120 + 500 + 400 + 400) / 1e6);
  });
  it('applies long-context price using the full prompt, including cache', () => {
    expect(quotedUsageCost('priced-fixture', { prompt_tokens: 1100, cached_tokens: 1000, completion_tokens: 1 }, loadEconomizerConfig())).toBeCloseTo((1000 + 200 + 8) / 1e6);
  });
  it('never invents a zero-dollar bill when usage or prices are missing', () => {
    expect(quotedUsageCost('unknown', { prompt_tokens: 3, completion_tokens: 1 }, loadEconomizerConfig())).toBeUndefined();
    expect(quotedUsageCost('priced-fixture', undefined, loadEconomizerConfig())).toBeUndefined();
    expect(quotedUsageCost('unknown', { cost: 0.0123 }, loadEconomizerConfig())).toBe(0.0123);
  });
});

it('keeps subscription and local runtime marginal costs at zero', () => {
  expect(quotedUsageCost('priced-fixture', { prompt_tokens: 1100, completion_tokens: 10 }, loadEconomizerConfig(), { local: false, subscription: true })).toBe(0);
  expect(quotedUsageCost('priced-fixture', undefined, loadEconomizerConfig(), { local: true, subscription: false })).toBe(0);
});
