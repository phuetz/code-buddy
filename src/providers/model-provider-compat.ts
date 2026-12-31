import { isChatGptSubscriptionModel, isRefusedByChatGpt } from './chatgpt-subscription-model.js';

/**
 * Model ↔ provider compatibility for the CLI model resolver (`loadModel`).
 *
 * A model saved in settings (or left over from a previous provider) must never
 * be sent to a backend that cannot serve it: the result is a cryptic 404 on the
 * very first turn. Gateways (OpenRouter, OmniRoute, Bedrock, Azure, Copilot,
 * Together, …) legitimately re-serve first-party families, so they keep the
 * permissive default; only first-party backends are strict.
 */

export const LOCAL_RUNTIME_PROVIDERS: ReadonlySet<string> = new Set(['ollama', 'lmstudio', 'vllm', 'lemonade']);

/** A model id that only makes sense on a hosted cloud backend (never a local Ollama tag). */
export function looksLikeCloudModel(model: string): boolean {
  return /grok|^gpt-|^o[1-9]|codex|claude|gemini/i.test(model);
}

/**
 * First-party model families and the only first-party provider that serves
 * them directly. A slug from one family sent to ANOTHER first-party backend
 * (e.g. a stale `grok-code-fast-1` default against NVIDIA NIM, Anthropic or
 * Gemini) can only 404.
 */
const FIRST_PARTY_MODEL_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/grok/i, 'grok'],
  [/^claude-/i, 'anthropic'],
  [/^gemini-/i, 'gemini'],
  [/^(?:gpt-|o[1-9]\b|codex)/i, 'openai'],
];

/** The first-party provider that serves this family; undefined for an open or an unknown one. */
export function modelVendor(model: string): string | undefined {
  // `gpt-oss:20b` is a tag of a local library, not a model of OpenAI.
  if (OLLAMA_SIZE_TAG.test(model)) return undefined;
  return FIRST_PARTY_MODEL_FAMILIES.find(([pattern]) => pattern.test(model))?.[1];
}

/** Listed for the subscription, or a name of OpenAI that came out since: the service decides. */
export function mayBeChatGptModel(model: string): boolean {
  return isModelCompatibleWithProvider(model, 'chatgpt') || (modelVendor(model) === 'openai' && !isRefusedByChatGpt(model));
}

/** Tags that only a local library uses: `:8b`, `:e4b-it-q4_K_M`, `:latest`. */
export const OLLAMA_SIZE_TAG = /:(?:latest|e?\d+(?:\.\d+)?(?:x\d+)?[bm](?:-[\w.-]+)?)$/i;

/** Backends that serve exactly one vendor's catalog (never a cross-vendor gateway). */
export const FIRST_PARTY_PROVIDERS: ReadonlySet<string> = new Set([
  'grok', 'anthropic', 'gemini', 'openai', 'chatgpt', 'nvidia', 'mistral', 'groq', 'cerebras', 'deepseek',
]);

/** First-party in name only: these hosts serve the open models of several vendors (Llama, Qwen…). */
export const OPEN_MODEL_HOSTS: ReadonlySet<string> = new Set(['nvidia', 'groq', 'cerebras']);

export function isModelCompatibleWithProvider(model: string, provider?: string): boolean {
  if (!provider) return true;
  // CLI names are user-selected and opaque; require its transport prefix so a
  // saved model from another provider cannot override the CLI's own default.
  if (provider === 'claude-cli') return model.startsWith('claude-cli/');
  const looksGrok = /grok/i.test(model);
  if (provider === 'grok') return looksGrok;
  if (provider === 'chatgpt') return isChatGptSubscriptionModel(model) && !looksGrok;
  if (LOCAL_RUNTIME_PROVIDERS.has(provider)) return OLLAMA_SIZE_TAG.test(model) || !looksLikeCloudModel(model);
  if (FIRST_PARTY_PROVIDERS.has(provider)) {
    const family = FIRST_PARTY_MODEL_FAMILIES.find(([pattern]) => pattern.test(model));
    if (family && family[1] !== provider) return false;
  }
  return true;
}
