/**
 * The JSON alias table is checked on its own. The runtime overlay replaces
 * sonnet with the role model, which would hide a dead id in the file.
 */
import { describe, expect, it } from 'vitest';
import bundled from '../../src/config/data/model-prices.json' with { type: 'json' };
import { MODEL_PRICE_DATA, parseModelPriceData } from '../../src/config/model-price-data.js';

describe('JSON sonnet alias', () => {
  it('points sonnet at a price row that exists', () => {
    const parsed = parseModelPriceData(bundled);
    expect(parsed.aliases.sonnet).toBe('claude-sonnet-5-5');
    expect(MODEL_PRICE_DATA[parsed.aliases.sonnet!]).toBeDefined();
  });
});
