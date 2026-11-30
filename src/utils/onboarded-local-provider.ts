import { fallbackData } from '../config/model-fallbacks.js';
import { getOllamaV1BaseUrl } from './ollama-url.js';
import type { DetectedProvider } from './provider-detector.js';

/** The subset of user-settings.json that `buddy onboard` / `doctor --fix` persist. */
export interface OnboardedProviderSettings {
  provider?: string;
  baseURL?: string;
  model?: string;
}

/**
 * Resolve an onboarded local provider (Ollama / LM Studio) from
 * user-settings.json. Returns a detection with a placeholder API key (local
 * OpenAI-compatible servers ignore it) so the downstream "no provider" guard
 * passes and the persisted baseURL/model are used. Shared by the CLI and
 * `buddy server`, which must resolve the same provider.
 *
 * Mirrors the env path by setting OLLAMA_HOST when it is absent, so anything
 * else reading it stays consistent.
 */
export function resolveOnboardedLocalProvider(
  settings: OnboardedProviderSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DetectedProvider | null {
  const provider = (settings?.provider || '').toLowerCase();
  if (provider !== 'ollama' && provider !== 'lmstudio') return null;
  const fallbackBase = provider === 'ollama'
    ? getOllamaV1BaseUrl(env)
    : 'http://localhost:1234/v1';
  const baseURL = settings?.baseURL || fallbackBase;
  if (provider === 'ollama' && !env.OLLAMA_HOST) {
    env.OLLAMA_HOST = baseURL.replace(/\/v1\/?$/, '');
  }
  return {
    provider: provider as DetectedProvider['provider'],
    apiKey: provider, // placeholder — ignored by local OpenAI-compat servers
    baseURL,
    defaultModel: settings?.model || (provider === 'ollama' ? fallbackData.ollamaPluginDefault : 'default'),
    source: 'environment',
  };
}
