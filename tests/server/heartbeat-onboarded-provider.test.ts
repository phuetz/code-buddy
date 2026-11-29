/**
 * Mission « fermer Linux » (22/11/2026), rejeu du serveur depuis l'archive de 5dbbbc56856 :
 * fournisseur Ollama enregistré par `doctor`/onboard dans user-settings.json, aucune variable
 * OLLAMA_HOST ni *_BASE_URL. `/api/chat` répondait 200 avec ce fournisseur, mais `/api/health`
 * restait « degraded » (`api: unknown`) : le moniteur de battement ne lisait que l'environnement
 * et ne sondait rien.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const userSettings: { current: Record<string, unknown> | undefined } = { current: undefined };

vi.mock('../../src/utils/settings-manager.js', () => ({
  getSettingsManager: () => ({ readUserSettingsIfPresent: () => userSettings.current }),
}));

const { resolveHeartbeatProbeTarget } = await import('../../src/server/heartbeat-monitor.js');
const { getRuntimeProviderCatalog } = await import('../../src/providers/provider-catalog.js');

// Toute variable qui ferait détecter un fournisseur par l'environnement, tirée du catalogue
// lui-même, plus les adresses que le moniteur lisait déjà.
const PROVIDER_ENV = [
  ...new Set([
    ...getRuntimeProviderCatalog().flatMap((entry) => [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys]),
    'OLLAMA_HOST', 'OLLAMA_BASE_URL', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'GROK_BASE_URL',
    'XAI_BASE_URL', 'GEMINI_BASE_URL', 'GROK_API_KEY', 'XAI_API_KEY', 'CODEBUDDY_PROVIDER',
  ]),
];

describe('battement API avec le fournisseur enregistré par onboard', () => {
  beforeEach(() => {
    for (const key of PROVIDER_ENV) vi.stubEnv(key, undefined as unknown as string);
    userSettings.current = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sonde /api/tags de l’Ollama enregistré quand l’environnement ne désigne aucun fournisseur', () => {
    userSettings.current = { provider: 'ollama', baseURL: 'http://192.0.2.10:11434/v1', model: 'gemma4:12b' };
    expect(resolveHeartbeatProbeTarget()).toEqual({ url: 'http://192.0.2.10:11434/api/tags', label: 'ollama' });
  });

  it('sonde /models d’un LM Studio enregistré', () => {
    userSettings.current = { provider: 'lmstudio', baseURL: 'http://127.0.0.1:1234/v1/' };
    expect(resolveHeartbeatProbeTarget()).toEqual({ url: 'http://127.0.0.1:1234/v1/models', label: 'lmstudio' });
  });

  it('ne sonde rien sans fournisseur, comme avant', () => {
    expect(resolveHeartbeatProbeTarget()).toBeNull();
  });

  it('l’environnement garde la priorité sur le fichier enregistré', () => {
    userSettings.current = { provider: 'ollama', baseURL: 'http://192.0.2.10:11434/v1' };
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
    expect(resolveHeartbeatProbeTarget()).toEqual({ url: 'http://127.0.0.1:11434/api/tags', label: 'ollama' });
  });

  it('ne sonde pas l’Ollama enregistré quand le serveur répond avec une clé xAI', () => {
    userSettings.current = { provider: 'ollama', baseURL: 'http://192.0.2.10:11434/v1' };
    vi.stubEnv('XAI_API_KEY', 'xai-test-placeholder');
    expect(resolveHeartbeatProbeTarget()?.label).not.toBe('ollama');
  });
});
