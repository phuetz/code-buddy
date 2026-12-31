/**
 * Role models that have a capability row must not bill the unknown 3 / 15
 * estimate. Rates come from the price table, with the review date on the row.
 */
import { describe, expect, it } from 'vitest';
import { MODEL_PRICE_DATA } from '../../src/config/model-price-data.js';
import { getModelPricing } from '../../src/config/model-pricing.js';
import { getModelRegistry, resetModelRegistry } from '../../src/config/model-registry.js';

describe('sourced prices for role models', () => {
  it('prices gemini-2.5-flash-lite from the reviewed text rate', () => {
    resetModelRegistry();
    expect(getModelRegistry().hasPricing('gemini-2.5-flash-lite')).toBe(true);
    expect(getModelPricing('gemini-2.5-flash-lite')).toMatchObject({
      inputPerMillion: 0.1,
      outputPerMillion: 0.4,
    });
    const row = MODEL_PRICE_DATA['gemini-2.5-flash-lite'];
    expect(row?.verified).toBe(true);
    expect(row?.checkedAt).toBe('2026-11-11');
  });

  it('prices o4-mini from the reviewed model-card rate', () => {
    resetModelRegistry();
    expect(getModelRegistry().hasPricing('o4-mini')).toBe(true);
    expect(getModelPricing('o4-mini')).toMatchObject({
      inputPerMillion: 1.1,
      outputPerMillion: 4.4,
    });
    const row = MODEL_PRICE_DATA['o4-mini'];
    expect(row?.verified).toBe(true);
    expect(row?.checkedAt).toBe('2026-11-11');
  });
});
