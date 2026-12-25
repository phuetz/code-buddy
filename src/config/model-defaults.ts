/**
 * Model Defaults — Single Source of Truth
 *
 * This module defines the canonical default model for every provider and
 * the resolution helpers that replace 124+ hardcoded model-name strings
 * scattered across the codebase.
 *
 * Compatibility data lives in the model-fallbacks module and its JSON data.
 * Runtime defaults delegate to role resolution (no network on reads).
 */

// ============================================================================
// Provider Keys
// ============================================================================

/**
 * Canonical provider identifiers used for model resolution.
 * These map to the upstream API provider, NOT the UI-facing config names.
 */
import { liveArray, liveView, loadFallbackData } from './model-fallback-data.js';
import { MODEL_DEFAULTS, type ProviderKey } from './model-fallbacks.js';
import { resolveModelRole } from './model-role-resolver.js';
export { MODEL_DEFAULTS, FALLBACK_MODEL, FALLBACK_PROVIDER, type ProviderKey } from './model-fallbacks.js';

// ============================================================================
// Environment Variable Resolution
// ============================================================================

/**
 * Maps each provider to the env var that can override its default model.
 */
const ENV_VAR_MAP: Partial<Record<ProviderKey, string[]>> = {
  xai: ['GROK_MODEL'],
  openai: ['OPENAI_MODEL'],
  anthropic: ['ANTHROPIC_MODEL', 'CLAUDE_MODEL'],
  google: ['GEMINI_MODEL'],
};

/**
 * Return the default model for a provider, respecting env-var overrides.
 *
 * Resolution: env var > MODEL_DEFAULTS[provider] > FALLBACK_MODEL
 */
export function getProviderDefaultModel(provider: ProviderKey): string {
  if (process.env.CODEBUDDY_DYNAMIC_MODELS === 'true') {
    return resolveModelRole('primary', { provider }).model;
  }
  for (const envVar of ENV_VAR_MAP[provider] ?? []) {
    const value = process.env[envVar]?.trim();
    if (value) return value;
  }
  return resolveModelRole('primary', { provider }).model;
}

// ============================================================================
// Anthropic (Claude) — the only place that names Claude model ids
// ============================================================================

/**
 * Claude models offered by the model pickers when the live catalogue
 * (`GET https://api.anthropic.com/v1/models`) has not been queried. This is a
 * fallback list, not a contract: the API is the source of truth, and a retired
 * id answers 404 `not_found_error` (checked 2026-10-08: every `claude-3-*` and
 * `claude-*-4-20250514` id is gone).
 */
export const ANTHROPIC_MODEL_CATALOG: readonly string[] = liveArray(() => {
  const current = loadFallbackData();
  return [
    current.roles.architect.anthropic!,
    current.defaults.anthropic,
    current.roles.fast.anthropic!,
  ];
});

/** Anthropic role models; each is overridable by an environment variable. */
export const ANTHROPIC_ROLE_ENV = {
  light: 'CODEBUDDY_ANTHROPIC_LIGHT_MODEL',
  architect: 'CODEBUDDY_ANTHROPIC_ARCHITECT_MODEL',
} as const;

/**
 * Claude model for a role: env override, else `MODEL_ROLES`.
 * `default` follows {@link getProviderDefaultModel} (`ANTHROPIC_MODEL`/`CLAUDE_MODEL`).
 */
export function getAnthropicModel(role: 'default' | 'light' | 'architect' = 'default'): string {
  if (role === 'default') return getProviderDefaultModel('anthropic');
  const override = process.env[ANTHROPIC_ROLE_ENV[role]]?.trim();
  if (override) return override;
  return (role === 'light' ? MODEL_ROLES.fast.anthropic : MODEL_ROLES.architect.anthropic) ?? MODEL_DEFAULTS.anthropic;
}

// ============================================================================
// Model Roles
// ============================================================================

/**
 * Suggested models for different use-case roles.
 * Callers may override via config; these are sensible defaults.
 */
export const MODEL_ROLES: Record<'fast' | 'reasoning' | 'architect', Partial<Record<ProviderKey, string>>> = liveView(
  () => loadFallbackData().roles,
);

// ============================================================================
// Gemini Fallback Chain
// ============================================================================

/**
 * Ordered fallback chain for Gemini models.
 * Used when the primary Gemini model returns 404/400 "Model not found".
 */
export const GEMINI_FALLBACK_CHAIN: string[] = liveArray(() => loadFallbackData().geminiFallbackChain) as string[];
