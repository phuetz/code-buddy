import { findRuntimeProvider, resolveProviderFromCatalog, savedProviderAddress } from '../providers/provider-catalog.js';
import type { DetectedProvider } from './provider-detector.js';

/** The subset of user-settings.json that `buddy onboard` / `doctor --fix` persist. */
export interface OnboardedProviderSettings {
  provider?: string;
  baseURL?: string;
  model?: string;
}

// The CLI and the server use the same local defaults as the provider command.
export function resolveOnboardedLocalProvider(
  settings: OnboardedProviderSettings | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DetectedProvider | null {
  const provider = (settings?.provider || '').toLowerCase();
  if (provider === 'claude-cli' || provider === 'agy-cli') {
    // Chosen by `buddy provider use`: without it, the session would go to the address saved before.
    const program = resolveProviderFromCatalog({ providerOverride: provider, env });
    return program && { ...program, defaultModel: settings?.model || program.defaultModel };
  }
  const entry = findRuntimeProvider(provider);
  if (entry?.authMode !== 'local' || !entry.apiKeyPlaceholder) return null;
  const baseURL = savedProviderAddress(provider, settings?.baseURL) || entry.defaultBaseURL;
  if (entry.id === 'ollama' && !env.OLLAMA_HOST) env.OLLAMA_HOST = baseURL.replace(/\/v1\/?$/, '');
  return {
    provider: entry.id,
    apiKey: entry.apiKeyPlaceholder,
    baseURL,
    defaultModel: settings?.model || entry.defaultModel,
    source: 'environment',
  };
}
