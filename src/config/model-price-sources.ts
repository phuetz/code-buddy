/** Price of a model beyond the versioned table: user file, provider, public catalogue. */
import { findRuntimeProviderByBaseURL } from '../providers/provider-catalog.js';
import { getSessionLlmRoute } from '../providers/session-llm-route.js';
import { findUserModelSettings } from './model-capability-data.js';
import { findModelFacts, type ModelPriceFacts } from './model-facts.js';
import { findNearestRelative } from './model-family.js';
import { inferProvider } from './model-provider-key.js';
import { findPublicModel, listPublicModels } from './public-model-catalog.js';

export type PriceSource = 'user' | 'provider' | 'shipped' | 'catalogue' | 'unknown';

export function providerAt(baseURL: string | undefined, model: string): string | undefined {
  const route = getSessionLlmRoute();
  const address = baseURL ?? route?.baseURL;
  if (address) return findRuntimeProviderByBaseURL(address)?.id ?? (route?.baseURL === address ? route?.provider : undefined);
  const inferred = inferProvider(model);
  return inferred ? ({ xai: 'grok', google: 'gemini' } as Record<string, string>)[inferred] ?? inferred : undefined;
}

/** Set by the user, or announced by the provider: both come before the versioned table. */
export function findDeclaredPrice(model: string, baseURL?: string): { price: ModelPriceFacts; source: 'user' | 'provider' } | undefined {
  const chosen = findUserModelSettings(model, providerAt(baseURL, model))?.price;
  if (chosen) return { price: chosen, source: 'user' };
  const announced = findModelFacts(model, baseURL)?.facts.price;
  return announced ? { price: announced, source: 'provider' } : undefined;
}

/** Price of the public catalogue, when neither the provider nor the table gives one. */
export function findCataloguePrice(model: string, baseURL?: string): ModelPriceFacts | undefined {
  const provider = providerAt(baseURL, model);
  return provider ? findPublicModel(provider, model)?.price : undefined;
}

/**
 * Rate counted against a spending limit when the price is unknown: the price of
 * the nearest relative, when there is one. It is never shown as the price.
 */
export function findLimitRate(model: string, baseURL?: string): ModelPriceFacts | undefined {
  const provider = providerAt(baseURL, model);
  if (!provider) return undefined;
  return findNearestRelative(model, listPublicModels(provider).filter(entry => entry.facts.price))?.facts.price;
}
