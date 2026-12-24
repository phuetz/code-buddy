/**
 * Model Pricing — Single pricing source
 *
 * Sprint 2 of the Model Architecture refactor.
 *
 * Replaces 6+ duplicate pricing tables scattered across the codebase.
 * All modules should import from this file instead of defining their own
 * pricing maps.
 */

import { getModelRegistry, installRegistryPriceOverlays, type ModelPricing } from './model-registry.js';

import type { PriceSource } from './model-price-sources.js';

export type { ModelPricing };

/** Explicit catalogue prices override the versioned built-in table. */
export function installCataloguePriceOverlays(entries: Record<string, ModelPricing> | null): void {
  installRegistryPriceOverlays(entries);
}

/**
 * Resolve rates for one request. promptTokens is total input, including cache
 * reads and writes, excluding output. Omitted totals retain the base-rate view.
 * A tier replaces all rates for the request, not just tokens above its threshold.
 */
export function getModelPricing(model: string, promptTokens: number = 0, baseURL?: string): ModelPricing {
  const pricing = getModelRegistry().getPricing(model, baseURL);
  const tier = pricing.longContext;
  if (!tier || promptTokens <= tier.thresholdTokens) return pricing;
  return {
    inputPerMillion: tier.inputPerMillion,
    outputPerMillion: tier.outputPerMillion,
    ...(tier.cachedInputPerMillion !== undefined ? { cachedInputPerMillion: tier.cachedInputPerMillion } : {}),
  };
}

/** `unknown`: the amount returned by `getModelPricing` only serves spending limits. */
export function getModelPriceSource(model: string, baseURL?: string): PriceSource {
  return getModelRegistry().priceSource(model, baseURL);
}

export function hasModelPricing(model: string): boolean {
  return getModelRegistry().hasPricing(model);
}

// ============================================================================
// Adapters for different unit formats used across the codebase
// ============================================================================

/**
 * Get pricing in "per 1K tokens" format (used by CostTracker, CostPredictor).
 */
export function getPricingPer1k(model: string, promptTokens: number = 0): { inputPer1k: number; outputPer1k: number; cachedInputPer1k?: number } {
  const p = getModelPricing(model, promptTokens);
  return {
    inputPer1k: p.inputPerMillion / 1000,
    outputPer1k: p.outputPerMillion / 1000,
    ...(p.cachedInputPerMillion !== undefined ? { cachedInputPer1k: p.cachedInputPerMillion / 1000 } : {}),
  };
}

/**
 * Get pricing in "per 1M tokens" format with `input`/`output` keys
 * (used by AnalyticsDashboard, PersistentAnalytics, interpreter types).
 */
export function getPricingPer1M(model: string, promptTokens: number = 0): { input: number; output: number } {
  const p = getModelPricing(model, promptTokens);
  return {
    input: p.inputPerMillion,
    output: p.outputPerMillion,
  };
}

/**
 * Get pricing in the TokenPricing array format (used by cost-indicator.ts).
 */
export function getPricingForIndicator(model: string, promptTokens: number = 0): {
  model: string;
  inputPer1M: number;
  outputPer1M: number;
  cachedInputPer1M?: number;
} {
  const p = getModelPricing(model, promptTokens);
  return {
    model,
    inputPer1M: p.inputPerMillion,
    outputPer1M: p.outputPerMillion,
    ...(p.cachedInputPerMillion !== undefined ? { cachedInputPer1M: p.cachedInputPerMillion } : {}),
  };
}
