/**
 * `buddy server` must honour the local provider persisted to
 * ~/.codebuddy/user-settings.json by `buddy onboard` / `buddy doctor --fix`,
 * exactly like the CLI does. Without it, every chat turn on HTTP and /ws
 * failed with "API key is required" on a machine configured for Ollama only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIsolatedHome } from '../helpers/isolated-home.js';

const detectProviderFromEnv = vi.fn();
vi.mock('../../src/utils/provider-detector.js', () => ({
  detectProviderFromEnv: () => detectProviderFromEnv(),
}));

const home = createIsolatedHome('agent-adapter-onboarded');

function writeUserSettings(settings: Record<string, unknown>): void {
  const dir = path.join(home.path, '.codebuddy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'user-settings.json'), JSON.stringify(settings), { mode: 0o600 });
}

async function loadAdapter(): Promise<typeof import('../../src/server/agent-adapter.js')> {
  vi.resetModules();
  return import('../../src/server/agent-adapter.js');
}

describe('server agent config — onboarded local provider', () => {
  beforeEach(() => {
    home.enter();
    for (const name of ['GROK_API_KEY', 'XAI_API_KEY', 'GROK_MODEL', 'GROK_BASE_URL', 'OLLAMA_HOST', 'OLLAMA_BASE_URL']) {
      vi.stubEnv(name, undefined as unknown as string);
    }
    detectProviderFromEnv.mockReset();
    detectProviderFromEnv.mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    home.leave();
  });

  it('uses the Ollama provider written to user-settings.json when the environment has none', async () => {
    writeUserSettings({
      provider: 'ollama',
      baseURL: 'http://127.0.0.1:11434/v1',
      model: 'gemma4:12b',
      defaultModel: 'gemma4:12b',
    });
    const { resolveServerAgentConfig, listServerModels } = await loadAdapter();

    const config = resolveServerAgentConfig();
    expect(config.baseURL).toBe('http://127.0.0.1:11434/v1');
    expect(config.model).toBe('gemma4:12b');
    expect(config.apiKey.length).toBeGreaterThan(0);

    const models = listServerModels();
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ id: 'gemma4:12b', owned_by: 'ollama' });
  });

  it('keeps the environment provider first when one is detected', async () => {
    writeUserSettings({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' });
    detectProviderFromEnv.mockReturnValue({
      provider: 'openai',
      apiKey: 'sk-test-env',
      baseURL: 'https://api.openai.example/v1',
      defaultModel: 'env-model',
    });
    const { resolveServerAgentConfig } = await loadAdapter();

    expect(resolveServerAgentConfig()).toEqual({
      apiKey: 'sk-test-env',
      baseURL: 'https://api.openai.example/v1',
      model: 'env-model',
    });
  });

  it('keeps an explicit GROK_API_KEY ahead of the onboarded local provider', async () => {
    writeUserSettings({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' });
    vi.stubEnv('GROK_API_KEY', 'xai-test-key');
    const { resolveServerAgentConfig } = await loadAdapter();

    const config = resolveServerAgentConfig();
    expect(config.apiKey).toBe('xai-test-key');
    expect(config.baseURL).toBeUndefined();
  });

  // Réserve 5 de la revue du 21/11 : l'avertissement de démarrage lisait le seul environnement,
  // donc se taisait quand le serveur répondait avec l'Ollama enregistré par `buddy onboard`.
  it('warns at startup when the onboarded Ollama model is missing, without OLLAMA_HOST', async () => {
    writeUserSettings({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'absent:7b', defaultModel: 'absent:7b' });
    vi.resetModules();
    const { serverOllamaStartupWarning } = await import('../../src/server/ollama-model-startup-warning.js');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ models: [{ name: 'qwen3:4b' }] }), { status: 200 })) as unknown as typeof fetch;

    const warning = await serverOllamaStartupWarning({ fetchImpl });
    expect(warning).toContain('"absent:7b"');
    expect(warning).toContain('user-settings.json');
    expect(warning).toContain('qwen3:4b');
  });

  it('changes nothing when user-settings.json names no local provider', async () => {
    writeUserSettings({ provider: 'grok', model: 'grok-x' });
    const { resolveServerAgentConfig } = await loadAdapter();
    const { fallbackData } = await import('../../src/config/model-fallbacks.js');

    expect(resolveServerAgentConfig()).toEqual({
      apiKey: '',
      baseURL: undefined,
      model: fallbackData.offlineGrokDefault,
    });
  });
});
