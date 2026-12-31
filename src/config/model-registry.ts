/**
 * Model Registry — Unified model metadata, pricing, and aliases
 *
 * Sprint 2 of the Model Architecture refactor.
 *
 * Provides:
 *   - `ModelRegistry` class with pricing, aliases, and model listing
 *   - `getModelRegistry()` singleton accessor
 *   - Alias resolution from the model data table
 *   - Pricing only from model-price-data.ts; snapshot cost fields are ignored
 */

import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { inferProvider } from './model-provider-key.js';
import { MODEL_PRICE_DATA, MODEL_ALIASES, UNKNOWN_MODEL_PRICE } from './model-price-data.js';
import type { LongContextPricing } from './model-price-data.js';
import { findCataloguePrice, findDeclaredPrice, findLimitRate, type PriceSource } from './model-price-sources.js';

// ============================================================================
// Types
// ============================================================================

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
  /** Explicit cache-read rate; omitted when unavailable. Zero is a valid rate. */
  cachedInputPerMillion?: number;
  longContext?: LongContextPricing;
}

const cataloguePrices = new Map<string, ModelPricing>();

/** Explicit prices from the active user/project catalogue. */
export function installRegistryPriceOverlays(entries: Record<string, ModelPricing> | null): void {
  cataloguePrices.clear();
  if (!entries) return;
  for (const [name, price] of Object.entries(entries)) {
    const key = name.trim().toLowerCase();
    if (key && Number.isFinite(price.inputPerMillion) && Number.isFinite(price.outputPerMillion)
      && price.inputPerMillion >= 0 && price.outputPerMillion >= 0) {
      cataloguePrices.set(key, { ...price });
    }
  }
}

interface SnapshotEntry {
  maxTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsFunctionCalling?: boolean;
  /** Present in external snapshots for compatibility; never used as a price source. */
  inputCostPerToken?: number;
  outputCostPerToken?: number;
  input_cost_per_token?: number;
  output_cost_per_token?: number;
}

// ============================================================================
// Default pricing fallback
// ============================================================================

// ============================================================================
// ModelRegistry
// ============================================================================

/** Never lower than the shipped rate, so that a limit still stops an expensive unknown model. */
function unknownPriceForLimits(model: string, baseURL?: string): ModelPricing {
  const relative = findLimitRate(model, baseURL);
  return {
    inputPerMillion: Math.max(UNKNOWN_MODEL_PRICE.inputPerMillion, relative?.inputPerMillion ?? 0),
    outputPerMillion: Math.max(UNKNOWN_MODEL_PRICE.outputPerMillion, relative?.outputPerMillion ?? 0),
  };
}

export class ModelRegistry {
  private snapshot: Record<string, SnapshotEntry>;
  private aliases = new Map<string, string>();
  /** Overrides from `setAlias`, which win over the table and `CODEBUDDY_ALIAS_*`. */
  private explicitAliases = new Map<string, string>();

  constructor(snapshot?: Record<string, SnapshotEntry>) {
    this.snapshot = snapshot ?? loadSnapshot();
    this.loadAliases();
  }

  // --------------------------------------------------------------------------
  // Pricing
  // --------------------------------------------------------------------------

  /**
   * Get pricing for a model.
   *
   * Resolution order:
   *   1. Personal model settings, then explicit catalogue price
   *   2. Price announced by the provider
   *   3. Versioned price data (exact match, then dated snapshot or latest suffix)
   *   4. Public catalogue
   *   5. Rate for spending limits only: `hasPricing` is false, so it is shown as unknown
   */
  getPricing(model: string, baseURL?: string): ModelPricing {
    const requested = model.trim().toLowerCase();
    const resolved = this.resolveAlias(requested).trim().toLowerCase();
    const overlay = cataloguePrices.get(requested) ?? cataloguePrices.get(resolved);
    const declared = findDeclaredPrice(requested, baseURL) ?? findDeclaredPrice(resolved, baseURL);
    if (overlay && declared?.source !== 'user') return { ...overlay };
    if (declared) return { ...declared.price };
    const key = this.findPriceKey(resolved);
    const price = key ? MODEL_PRICE_DATA[key] : undefined;
    return price
      ? { inputPerMillion: price.inputPerMillion, outputPerMillion: price.outputPerMillion,
        ...(price.cachedInputPerMillion !== undefined ? { cachedInputPerMillion: price.cachedInputPerMillion } : {}),
        ...(price.longContext !== undefined ? { longContext: { ...price.longContext } } : {}),
      }
      : findCataloguePrice(resolved, baseURL) ?? unknownPriceForLimits(resolved, baseURL);
  }

  /** True when a model or its alias has a table or explicit catalogue rate. */
  hasPricing(model: string): boolean {
    return this.priceSource(model) !== 'unknown';
  }

  /** Where the price of a model comes from; `unknown` means it must not be shown as a price. */
  priceSource(model: string, baseURL?: string): PriceSource {
    const requested = model.trim().toLowerCase();
    const resolved = this.resolveAlias(requested).trim().toLowerCase();
    if (cataloguePrices.has(requested) || cataloguePrices.has(resolved)) return 'user';
    const declared = findDeclaredPrice(requested, baseURL) ?? findDeclaredPrice(resolved, baseURL);
    if (declared) return declared.source;
    if (this.findPriceKey(resolved) !== undefined) return 'shipped';
    return findCataloguePrice(resolved, baseURL) ? 'catalogue' : 'unknown';
  }

  private findPriceKey(resolved: string): string | undefined {
    if (Object.hasOwn(MODEL_PRICE_DATA, resolved)) return resolved;
    // Only known snapshot/alias suffixes may inherit a base rate. A different
    // model generation must not inherit the old generation's price.
    let bestMatch = '';
    for (const key of Object.keys(MODEL_PRICE_DATA)) {
      const suffix = resolved.startsWith(key) ? resolved.slice(key.length) : '';
      if (/^-(?:latest|\d{8}|\d{4}-\d{2}-\d{2})(?:$|[-:])/.test(suffix) && key.length > bestMatch.length) {
        bestMatch = key;
      }
    }
    return bestMatch || undefined;
  }

  // --------------------------------------------------------------------------
  // Aliases
  // --------------------------------------------------------------------------

  /**
   * Resolve a shorthand alias to a full model ID.
   * Returns the input unchanged if no alias matches.
   */
  resolveAlias(alias: string): string {
    const key = alias.toLowerCase();
    const explicit = this.explicitAliases.get(key);
    if (explicit) return explicit;
    const fromEnv = process.env[`CODEBUDDY_ALIAS_${key.toUpperCase()}`]?.trim();
    if (fromEnv) return fromEnv;
    return MODEL_ALIASES[key] || alias;
  }

  /**
   * Register a custom alias.
   */
  setAlias(alias: string, model: string): void {
    const key = alias.toLowerCase();
    this.explicitAliases.set(key, model);
    this.aliases.set(key, model);
  }

  /**
   * Get all registered aliases.
   */
  getAliases(): Map<string, string> {
    const merged = new Map<string, string>();
    for (const [alias, model] of Object.entries(MODEL_ALIASES)) {
      const fromEnv = process.env[`CODEBUDDY_ALIAS_${alias.toUpperCase()}`]?.trim();
      merged.set(alias, fromEnv || model);
    }
    for (const [alias, model] of this.explicitAliases) merged.set(alias, model);
    return merged;
  }

  // --------------------------------------------------------------------------
  // Model listing
  // --------------------------------------------------------------------------

  /**
   * List all models in the snapshot.
   * Optionally filter by provider prefix.
   */
  listModels(filter?: { provider?: string }): string[] {
    const models = Object.keys(this.snapshot);

    if (filter?.provider) {
      return models.filter(m => {
        const prov = inferProvider(m);
        return prov === filter.provider;
      });
    }

    return models;
  }

  // --------------------------------------------------------------------------
  // Private
  // --------------------------------------------------------------------------

  private loadAliases(): void {
    for (const [alias, model] of Object.entries(MODEL_ALIASES)) this.aliases.set(alias, model);

    // Env var overrides: CODEBUDDY_ALIAS_SONNET etc.
    for (const [alias] of this.aliases) {
      const envKey = `CODEBUDDY_ALIAS_${alias.toUpperCase()}`;
      if (process.env[envKey]) {
        this.aliases.set(alias, process.env[envKey]!);
      }
    }
  }
}

// ============================================================================
// Snapshot loader
// ============================================================================

function loadSnapshot(): Record<string, SnapshotEntry> {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    const snapshotPath = join(__dirname, 'models-snapshot.json');
    const raw = readFileSync(snapshotPath, 'utf-8');
    return JSON.parse(raw) as Record<string, SnapshotEntry>;
  } catch {
    return {};
  }
}

// ============================================================================
// Singleton
// ============================================================================

let _instance: ModelRegistry | null = null;

export function getModelRegistry(): ModelRegistry {
  if (!_instance) {
    _instance = new ModelRegistry();
  }
  return _instance;
}

/**
 * Reset the singleton (for testing).
 */
export function resetModelRegistry(): void {
  _instance = null;
}
