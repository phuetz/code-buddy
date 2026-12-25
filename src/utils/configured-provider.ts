/**
 * The provider this machine is configured for when no session is running:
 * environment and logins first, then the local runtime saved by `buddy onboard`.
 * Key, address and model always come out of the same provider.
 */

import { installedLocalModel } from '../config/model-choices.js';
import { findRuntimeProvider, savedProviderAddress } from '../providers/provider-catalog.js';
import { logger } from './logger.js';
import { resolveOnboardedLocalProvider } from './onboarded-local-provider.js';
import { detectProviderFromEnv, type DetectedProvider } from './provider-detector.js';
import { getSettingsManager } from './settings-manager.js';

let warnedGrokModel: string | undefined;

/**
 * Model a detected provider answers with: its own variable (`OPENAI_MODEL`,
 * `OLLAMA_MODEL`…), else its default. `GROK_MODEL` belongs to xAI, or to the
 * server named by `GROK_BASE_URL`; elsewhere it is not sent, and one line says so.
 */
export function modelForDetectedProvider(
  detected: Pick<DetectedProvider, 'provider' | 'defaultModel'> & { baseURL?: string },
  env: Record<string, string | undefined> = process.env,
): string {
  const ignored = env.GROK_MODEL?.trim();
  if (ignored && detected.provider !== 'grok' && ignored !== detected.defaultModel && warnedGrokModel !== ignored) {
    warnedGrokModel = ignored;
    const own = findRuntimeProvider(detected.provider)?.modelEnvKeys[0] ?? 'the model variable of this provider';
    logger.warn(`GROK_MODEL=${ignored} is not used with ${detected.provider} (${detected.defaultModel} answers). To choose a model there, set ${own}.`);
  }
  const own = findRuntimeProvider(detected.provider)?.modelEnvKeys.some(name => name !== 'GROK_MODEL' && env[name]?.trim());
  // Nothing chosen on a local server: a model that is really installed there.
  const isLocal = detected.provider === 'ollama' || detected.provider === 'lmstudio';
  return isLocal && !own && detected.baseURL ? installedLocalModel(detected.baseURL, detected.defaultModel, env) : detected.defaultModel;
}

/** An explicitly configured host takes precedence over the same runtime's saved host. */
export function savedLocalAddress(provider: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const entry = findRuntimeProvider(provider);
  if (entry?.authMode !== 'local' || entry.baseUrlEnvKeys.some(key => env[key]?.trim())) return;
  const saved = getSettingsManager().loadUserSettings({ preserveMissingModelFields: true });
  if (findRuntimeProvider(saved?.provider)?.id === entry.id) return savedProviderAddress(entry.id, saved?.baseURL);
  return undefined;
}

export function detectWithSavedAddress(env: NodeJS.ProcessEnv = process.env): DetectedProvider | null {
  const detected = detectProviderFromEnv(env);
  if (!detected) return null;
  const baseURL = savedLocalAddress(detected.provider, env);
  if (!baseURL || baseURL === detected.baseURL) return detected;
  // Never move a key from the detected endpoint onto a saved endpoint.
  return resolveOnboardedLocalProvider({ provider: detected.provider, baseURL, model: detected.defaultModel }, { ...env });
}

export function detectConfiguredProvider(env: Record<string, string | undefined> = process.env): DetectedProvider | null {
  const detected = detectWithSavedAddress(env);
  if (detected) return { ...detected, defaultModel: modelForDetectedProvider(detected, env) };
  try {
    // A copy: an OLLAMA_HOST left in process.env would change the next detection.
    return resolveOnboardedLocalProvider(getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true }), { ...env });
  } catch (error) {
    logger.debug('Saved local provider could not be read', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
