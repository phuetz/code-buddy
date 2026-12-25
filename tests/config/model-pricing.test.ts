/**
 * Tests for model-pricing.ts — Sprint 2 of Model Architecture refactor.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getModelPricing, getPricingPer1k, getPricingPer1M, getPricingForIndicator, installCataloguePriceOverlays } from '../../src/config/model-pricing.js';
import { CostTracker as Indicator } from '../../src/ui/cost-indicator.js';
import { getModelRegistry, resetModelRegistry } from '../../src/config/model-registry.js';

describe('model-pricing', () => {
  afterEach(() => {
    installCataloguePriceOverlays(null);
    resetModelRegistry();
  });

  describe('getModelPricing', () => {
    it('should return pricing with inputPerMillion and outputPerMillion', () => {
      const p = getModelPricing('grok-3');
      expect(p).toHaveProperty('inputPerMillion');
      expect(p).toHaveProperty('outputPerMillion');
      expect(typeof p.inputPerMillion).toBe('number');
      expect(typeof p.outputPerMillion).toBe('number');
    });

    it('should return non-zero pricing for known models', () => {
      const p = getModelPricing('gpt-4o');
      expect(p.inputPerMillion).toBeGreaterThan(0);
      expect(p.outputPerMillion).toBeGreaterThan(0);
    });
  });

  describe('getPricingPer1k', () => {
    it('uses the current Haiku JSON rates for the usage from the morning study', () => {
      const p = getPricingPer1k('claude-haiku-5-5');
      expect(getModelRegistry().hasPricing('claude-haiku-5-5')).toBe(true);
      expect(63_763 / 1000 * p.inputPer1k + 320 / 1000 * p.outputPer1k).toBeCloseTo(0.0065363, 10);
    });
    it('should convert pricing to per-1K format', () => {
      const p = getPricingPer1k('grok-3');
      expect(p).toHaveProperty('inputPer1k');
      expect(p).toHaveProperty('outputPer1k');
      // per-1k should be per-1M / 1000
      const p1M = getModelPricing('grok-3');
      expect(p.inputPer1k).toBeCloseTo(p1M.inputPerMillion / 1000, 8);
      expect(p.outputPer1k).toBeCloseTo(p1M.outputPerMillion / 1000, 8);
    });
  });

  describe('shared cache rates', () => {
    it.each(['claude-opus-5-5', 'CLAUDE-OPUS-5-5', 'claude-opus-5-5-20261031'])(
      'resolves cache rates consistently for %s', (model) => {
        expect(getModelPricing(model).cachedInputPerMillion).toBe(0.2);
        expect(getPricingPer1k(model).cachedInputPer1k).toBe(0.0002);
        expect(getPricingForIndicator(model).cachedInputPer1M).toBe(0.2);
        const indicator = new Indicator();
        // The indicator takes uncached input separately, while the utility takes total input.
        expect(indicator.calculateCost(model, 40_000, 5_000, 20_000)).toBeCloseTo(0.264, 10);
      }
    );

    it('resolves cache rates through registered aliases', () => {
      const registry = getModelRegistry();
      registry.setAlias('cache-test', 'claude-haiku-5-5');
      expect(getPricingPer1k('cache-test').cachedInputPer1k).toBe(0.00001);
      expect(new Indicator().getPricing('cache-test').cachedInputPer1M).toBe(0.01);
    });

    it('preserves an explicit zero cache rate and authoritative catalogue overrides', () => {
      const model = 'claude-opus-5-5';
      installCataloguePriceOverlays({ [model]: {
        inputPerMillion: 8, outputPerMillion: 40, cachedInputPerMillion: 0,
      } });
      expect(getPricingPer1k(model).cachedInputPer1k).toBe(0);
      expect(new Indicator().calculateCost(model, 40_000, 5_000, 20_000)).toBeCloseTo(0.52, 10);
      installCataloguePriceOverlays({ [model]: { inputPerMillion: 8, outputPerMillion: 40 } });
      expect(getPricingPer1k(model).cachedInputPer1k).toBeUndefined();
      expect(new Indicator().getPricing(model).cachedInputPer1M).toBeUndefined();
    });

    it('does not invent a cache rate for models without one', () => {
      expect(getPricingPer1k('grok-3-latest').cachedInputPer1k).toBeUndefined();
      expect(getPricingPer1k('unknown-cache-model').cachedInputPer1k).toBeUndefined();
    });
  });

  describe('long context pricing per request', () => {
    it.each([
      // Total input, including 20k cache reads, and 5k output.
      [50_000, 0.1, 0.5, 0.01, 0.0057],
      [100_000, 0.1, 0.5, 0.01, 0.0107],
      [100_001, 0.5, 2.5, 0.05, 0.0535005],
      [150_000, 0.5, 2.5, 0.05, 0.0785],
    ])('selects all rates for a %i-token prompt including cache', (total, input, output, cache, cost) => {
      const model = 'claude-haiku-5-5';
      expect(getModelPricing(model, total)).toMatchObject({
        inputPerMillion: input, outputPerMillion: output, cachedInputPerMillion: cache,
      });
      expect(getPricingPer1k(model, total)).toEqual({
        inputPer1k: input / 1000, outputPer1k: output / 1000, cachedInputPer1k: cache / 1000,
      });
      expect(getPricingPer1M(model, total)).toEqual({ input, output });
      expect(new Indicator().calculateCost(model, total - 20_000, 5_000, 20_000))
        .toBeCloseTo(cost, 10);
    });

    it.each(['CLAUDE-HAIKU-5-5', 'claude-haiku-5-5-20261031', 'long-context-test'])(
      'selects the tier after resolving %s', (model) => {
        getModelRegistry().setAlias('long-context-test', 'claude-haiku-5-5');
        expect(getPricingForIndicator(model, 150_000)).toMatchObject({
          inputPer1M: 0.5, outputPer1M: 2.5, cachedInputPer1M: 0.05,
        });
      }
    );

    it('does not apply a bundled tier to explicit catalogue or indicator prices', () => {
      const model = 'claude-haiku-5-5';
      installCataloguePriceOverlays({ [model]: { inputPerMillion: 2, outputPerMillion: 4 } });
      expect(getPricingPer1M(model, 150_000)).toEqual({ input: 2, output: 4 });
      const indicator = new Indicator([{ model, inputPer1M: 3, outputPer1M: 6 }]);
      expect(indicator.calculateCost(model, 130_000, 5_000, 20_000)).toBeCloseTo(0.42, 10);
    });

    it('selects the summary rates separately for each request', () => {
      const indicator = new Indicator();
      const model = 'claude-haiku-5-5';
      indicator.recordRequest(model, 30_000, 5_000, 20_000);
      indicator.recordRequest(model, 130_000, 5_000, 20_000);
      expect(indicator.getSummary()).toMatchObject({
        totalCost: expect.closeTo(0.0842, 10), inputCost: expect.closeTo(0.068, 10),
        outputCost: expect.closeTo(0.015, 10),
      });
    });

    it('does not inherit a base cache rate when the selected tier omits it', () => {
      const model = 'tier-cache-test';
      const longContext = { thresholdTokens: 100_000, inputPerMillion: 2, outputPerMillion: 4 };
      installCataloguePriceOverlays({ [model]: { inputPerMillion: 1, outputPerMillion: 2,
        cachedInputPerMillion: 0.1, longContext } });
      expect(getPricingPer1k(model, 150_000).cachedInputPer1k).toBeUndefined();
      expect(new Indicator().calculateCost(model, 130_000, 5_000, 20_000)).toBeCloseTo(0.28, 10);
      installCataloguePriceOverlays({ [model]: { inputPerMillion: 1, outputPerMillion: 2,
        longContext: { ...longContext, cachedInputPerMillion: 0 } } });
      expect(getPricingForIndicator(model, 150_000).cachedInputPer1M).toBe(0);
    });

    it('keeps a model without a tier unchanged above the threshold', () => {
      expect(getModelPricing('claude-opus-5-5', 150_000)).toEqual(getModelPricing('claude-opus-5-5'));
      expect(new Indicator().calculateCost('claude-opus-5-5', 130_000, 5_000, 20_000))
        .toBeCloseTo(0.624, 10);
    });
  });

  describe('getPricingPer1M', () => {
    it('should return pricing with input/output keys', () => {
      const p = getPricingPer1M('claude-3-opus');
      expect(p).toHaveProperty('input');
      expect(p).toHaveProperty('output');
      expect(p.input).toBe(15.0);
      expect(p.output).toBe(75.0);
    });
  });

  describe('getPricingForIndicator', () => {
    it('should return pricing in indicator format with model name', () => {
      const p = getPricingForIndicator('grok-3-mini');
      expect(p.model).toBe('grok-3-mini');
      expect(p.inputPer1M).toBe(0.3);
      expect(p.outputPer1M).toBe(0.5);
    });
  });

  describe('consistency', () => {
    it('should return consistent pricing across all adapters', () => {
      const model = 'gpt-4o';
      const raw = getModelPricing(model);
      const per1k = getPricingPer1k(model);
      const per1M = getPricingPer1M(model);
      const indicator = getPricingForIndicator(model);

      expect(per1k.inputPer1k).toBeCloseTo(raw.inputPerMillion / 1000, 8);
      expect(per1M.input).toBe(raw.inputPerMillion);
      expect(indicator.inputPer1M).toBe(raw.inputPerMillion);
    });
  });
});
