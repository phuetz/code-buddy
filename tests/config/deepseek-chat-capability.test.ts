/**
 * deepseek-chat is the catalogue default. The catch-all deepseek* must not
 * own it: that row disables tools, caps the window at 32 768 and the output
 * at 2 048. The id also needs its own price row so billing is not the
 * unknown 3 / 15 estimate.
 */
import { describe, expect, it } from 'vitest';
import { getModelToolConfig } from '../../src/config/model-tools.js';
import { getModelRegistry, resetModelRegistry } from '../../src/config/model-registry.js';
import { MODEL_PRICE_DATA } from '../../src/config/model-price-data.js';

describe('deepseek-chat exact capability and price', () => {
  it('matches an exact row, with tools and a 128K window, not the deepseek* catch-all', () => {
    const config = getModelToolConfig('deepseek-chat');
    expect(config.model).toBe('deepseek-chat');
    expect(config.supportsToolCalls).toBe(true);
    expect(config.contextWindow).toBe(131_072);
    expect(config.maxOutputTokens).toBe(8192);
  });

  it('has a dedicated unverified price, distinct from the unknown 3 / 15 fallback', () => {
    resetModelRegistry();
    expect(getModelRegistry().hasPricing('deepseek-chat')).toBe(true);
    const row = MODEL_PRICE_DATA['deepseek-chat'];
    expect(row).toBeDefined();
    expect(row?.verified).toBe(false);
  });
});
