import fixture from '../fixtures/gemini-provider-config.json' with { type: 'json' };
import { expect, it } from 'vitest';
import { getModelPricing, hasModelPricing } from '../../src/config/model-pricing.js';
import { getModelToolConfig } from '../../src/config/model-tools.js';
import { CostTracker } from '../../src/utils/cost-tracker.js';

it('quotes the measured Flash-Lite T1 usage including cache at about $0.0046', () => {
  const tracker = new CostTracker();
  expect(hasModelPricing(fixture.provider.model)).toBe(true);
  expect(tracker.calculateCost(fixture.measured.promptTokens, fixture.measured.completionTokens, fixture.provider.model, fixture.measured.cachedTokens)).toBeCloseTo(fixture.measured.cost, 10);
});
it.each(fixture.prices as Array<[string, number, number, number]>)('resolves verified standard rates for %s', (model, input, output, cache) => {
  expect(getModelPricing(model)).toMatchObject({ inputPerMillion: input, outputPerMillion: output, cachedInputPerMillion: cache });
});
it.each(fixture.limits.models)('uses API-discovered limits for %s', model => {
  expect(getModelToolConfig(model)).toMatchObject({ contextWindow: fixture.limits.contextWindow, maxOutputTokens: fixture.limits.maxOutputTokens });
});
