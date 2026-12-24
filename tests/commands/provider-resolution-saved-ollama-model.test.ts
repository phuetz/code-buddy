/**
 * Vérification de la doc du 21/11 (getting-started, `buddy dev explain`) :
 * avec `CODEBUDDY_PROVIDER=ollama` et un modèle Ollama enregistré par
 * l'accueil (`provider: ollama`, `model: qwen3:4b-instruct`), la commande
 * demandait le modèle par défaut du catalogue, absent de la machine (404).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function mockSettings(provider: string, model: string): void {
  vi.doMock('../../src/utils/settings-manager.js', () => ({
    getSettingsManager: () => ({
      loadUserSettings: () => ({ provider, model }),
      readUserSettingsIfPresent: () => ({ provider, model }),
      getProjectModel: () => undefined,
      getCurrentModel: () => model,
    // No key is saved on this machine.
    getUserSetting: () => undefined,
    getSavedBaseURL: () => 'https://api.x.ai/v1',
    }),
  }));
}

describe('resolveCommandProvider with CODEBUDDY_PROVIDER and a saved model', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
    vi.stubEnv('OLLAMA_MODEL', '');
    vi.stubEnv('GROK_MODEL', '');
  });

  afterEach(() => {
    vi.doUnmock('../../src/utils/settings-manager.js');
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('uses the model saved for the same provider', async () => {
    mockSettings('ollama', 'qwen3:4b-instruct');
    const { resolveCommandProvider } = await import('../../src/commands/llm-provider-resolution.js');
    const resolved = resolveCommandProvider();
    expect(resolved?.providerLabel).toBe('ollama');
    expect(resolved?.model).toBe('qwen3:4b-instruct');
  });

  it('lets OLLAMA_MODEL override the saved model', async () => {
    vi.stubEnv('OLLAMA_MODEL', 'llama3.2:3b');
    mockSettings('ollama', 'qwen3:4b-instruct');
    const { resolveCommandProvider } = await import('../../src/commands/llm-provider-resolution.js');
    expect(resolveCommandProvider()?.model).toBe('llama3.2:3b');
  });

  it('ignores a model saved for another provider', async () => {
    mockSettings('grok', 'grok-code-fast-1');
    const { resolveCommandProvider } = await import('../../src/commands/llm-provider-resolution.js');
    const resolved = resolveCommandProvider();
    expect(resolved?.providerLabel).toBe('ollama');
    expect(resolved?.model).not.toBe('grok-code-fast-1');
  });

  it('keeps an explicit --model first', async () => {
    mockSettings('ollama', 'qwen3:4b-instruct');
    const { resolveCommandProvider } = await import('../../src/commands/llm-provider-resolution.js');
    expect(resolveCommandProvider({ explicitModel: 'gemma3:1b' })?.model).toBe('gemma3:1b');
  });
});
