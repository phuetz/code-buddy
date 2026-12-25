/** Last-resort compatibility values; all selections go through roles. */
import { liveView, loadFallbackData } from './model-fallback-data.js';
export const MODEL_ROLE_NAMES = ['primary', 'fast', 'vision', 'companion', 'video', 'reasoning', 'a2a'] as const;
export type ModelRole = typeof MODEL_ROLE_NAMES[number];
export type ProviderKey =
  | 'xai'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'ollama'
  | 'lmstudio'
  | 'deepseek'
  | 'mistral';

// ============================================================================
// Default Models
// ============================================================================

/**
 * The single canonical default model for each provider.
 * Every fallback chain in the codebase must resolve through this map.
 */
export const fallbackData = liveView(() => loadFallbackData());
export const MODEL_DEFAULTS: Record<ProviderKey, string> = liveView(() => loadFallbackData().defaults);

/**
 * Startup snapshot of the xAI default. Call sites that must see a home or
 * overlay set later read `MODEL_DEFAULTS.xai` at the moment of the call.
 */
export const FALLBACK_MODEL: string = MODEL_DEFAULTS.xai;

/** Default model ID passed to tiktoken when no explicit model is supplied. */
export const DEFAULT_TOKENIZER_MODEL: string = fallbackData.tokenizerModel;

/** The provider used when nothing else is configured. */
export const FALLBACK_PROVIDER: ProviderKey = 'xai';


export const ROLE_COMPATIBILITY_FALLBACKS = {
  companion: { provider: 'chatgpt' as const, get model() { return loadFallbackData().roleModels.companion; } },
  video: { provider: 'gemini' as const, get model() { return loadFallbackData().defaults.google; } },
  a2a: { provider: 'ollama' as const, get model() { return loadFallbackData().roleModels.a2a; } },
  vision: { provider: 'ollama' as const, get model() { return loadFallbackData().roleModels.vision; } },
};

/** Static role fallback for data tables; avoids importing the dynamic resolver. */
export function getAnthropicFallbackModel(role: 'default' | 'light' | 'architect' = 'default'): string {
  const current = loadFallbackData();
  if (role === 'default') return process.env.ANTHROPIC_MODEL?.trim()
    || process.env.CLAUDE_MODEL?.trim() || current.defaults.anthropic;
  if (role === 'light') return process.env.CODEBUDDY_ANTHROPIC_LIGHT_MODEL?.trim()
    || current.roles.fast.anthropic || current.defaults.anthropic;
  return process.env.CODEBUDDY_ANTHROPIC_ARCHITECT_MODEL?.trim()
    || current.roles.architect.anthropic || current.defaults.anthropic;
}
