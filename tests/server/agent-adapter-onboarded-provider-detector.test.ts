/**
 * Same contract as agent-adapter-onboarded-provider.test.ts, but through the
 * actual environment detector: the server resolves its provider on every
 * request (/v1/models, then each chat session), so the onboarded resolution
 * must not leave state (OLLAMA_HOST) that turns the next call into an
 * env-detected Ollama with the catalogue default model. Live trial 21/11:
 * GET /v1/models listed gemma4:12b, then POST /api/chat sent qwen3:8b → 404.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';

const home = createIsolatedHome('agent-adapter-onboarded-real');

describe('server agent config — onboarded provider through the env detector', () => {
  beforeEach(() => {
    home.enter();
    const names = new Set<string>(['CODEBUDDY_PROVIDER']);
    for (const entry of RUNTIME_PROVIDER_CATALOG) {
      for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) names.add(name);
    }
    for (const name of names) vi.stubEnv(name, undefined as unknown as string);
    const dir = path.join(home.path, '.codebuddy');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'user-settings.json'),
      JSON.stringify({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' }),
      { mode: 0o600 },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    home.leave();
  });

  it('resolves the same onboarded model on every call', async () => {
    vi.resetModules();
    const { resolveServerAgentConfig, listServerModels } = await import('../../src/server/agent-adapter.js');

    expect(listServerModels()[0]).toMatchObject({ id: 'gemma4:12b', owned_by: 'ollama' });
    expect(resolveServerAgentConfig().model).toBe('gemma4:12b');
    expect(resolveServerAgentConfig().model).toBe('gemma4:12b');
    expect(process.env.OLLAMA_HOST).toBeUndefined();
  });

  it('keeps the saved server and tag when only the provider is named', async () => {
    vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
    const baseURL = 'http://127.0.0.1:23456/private/v1';
    fs.writeFileSync(path.join(home.path, '.codebuddy', 'user-settings.json'),
      JSON.stringify({ provider: 'ollama', baseURL, model: 'personal:8b' }));
    vi.resetModules();
    const { resolveServerAgentConfig, listServerModels } = await import('../../src/server/agent-adapter.js');
    expect(resolveServerAgentConfig()).toMatchObject({ baseURL, model: 'personal:8b' });
    expect(listServerModels()[0]?.id).toBe('personal:8b');
    expect(process.env.OLLAMA_HOST).toBeUndefined();
  });

  it.each([
    [{ provider: 'grok', providerModels: { ollama: 'kept:8b' } }, 'ollama', 'kept:8b'],
    [{ provider: 'lm-studio', model: 'kept' }, 'lmstudio', 'kept'],
    // Named alone, as in a session.
    [{ model: 'mine:8b' }, 'ollama', 'mine:8b'],
  ])('answers with the model kept for the runtime of this terminal (%#)', async (settings, provider, model) => {
    vi.stubEnv('CODEBUDDY_PROVIDER', provider);
    if (provider === 'ollama') vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
    fs.writeFileSync(path.join(home.path, '.codebuddy', 'user-settings.json'), JSON.stringify(settings));
    vi.resetModules();
    const { resolveServerAgentConfig } = await import('../../src/server/agent-adapter.js');
    expect(resolveServerAgentConfig().model).toBe(model);
    if (provider === 'ollama') vi.stubEnv('OLLAMA_MODEL', 'env:8b');
    if (provider === 'ollama') expect(resolveServerAgentConfig().model).toBe('env:8b');
  });

  it.each([
    // The same saved model as the CLI, also in the cloud.
    ['openai', { provider: 'openai', model: 'gpt-6.2-sol' }, undefined, 'gpt-6.2-sol'],
    ['openai', { provider: 'ollama', model: 'mine:8b', providerModels: { openai: 'gpt-6.2-sol' } }, undefined, 'gpt-6.2-sol'],
    ['openai', { provider: 'ollama', model: 'mine:8b' }, undefined, 'gpt-6.1-terra'],
    ['openai', { provider: 'openai', model: 'gpt-6-luna' }, { model: 'gpt-6.2-sol', modelProvider: 'openai' }, 'gpt-6.2-sol'],
    ['openai', { provider: 'openai', model: 'gpt-6-luna' }, { model: 'mine:8b', modelProvider: 'ollama' }, 'gpt-6-luna'],
    // Nothing in the terminal: the local runtime saved, with the model of the approved project.
    [undefined, { provider: 'ollama', model: 'old:8b' }, { model: 'mine:8b', modelProvider: 'ollama' }, 'mine:8b'],
    [undefined, { provider: 'ollama', model: 'old:8b' }, { model: 'gpt-6.2-sol', modelProvider: 'openai' }, 'old:8b'],
  ])('answers with the saved model of its provider (%#)', async (terminal, settings, project, model) => {
    if (terminal) vi.stubEnv('OPENAI_API_KEY', 'test');
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    const { SettingsManager } = await loadSettings(settings, project);
    const { resolveServerAgentConfig, listServerModels } = await import('../../src/server/agent-adapter.js');
    expect(resolveServerAgentConfig().model).toBe(model);
    expect(listServerModels()[0]?.id).toBe(model);
    vi.stubEnv(terminal ? 'OPENAI_MODEL' : 'OLLAMA_MODEL', 'from-the-variable');
    expect(resolveServerAgentConfig().model).toBe('from-the-variable');
    Reflect.deleteProperty(SettingsManager, 'instance');
  });

  it('keeps the model of Ollama when GROK_MODEL is set for another terminal', async () => {
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
    vi.stubEnv('GROK_MODEL', 'grok-4-latest');
    vi.resetModules();
    const { resolveServerAgentConfig } = await import('../../src/server/agent-adapter.js');
    expect(resolveServerAgentConfig().model).toBe('gemma4:12b');
  });

  /** Both files in this home: the project of the tests is the repository itself. */
  async function loadSettings(settings: object, project: object | undefined) {
    const user = path.join(home.path, '.codebuddy', 'user-settings.json');
    const file = path.join(home.path, 'project', '.codebuddy', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(user, JSON.stringify(settings));
    fs.writeFileSync(file, JSON.stringify(project ?? { maxRounds: 12 }));
    vi.resetModules();
    const manager = await import('../../src/utils/settings-manager.js');
    manager.getSettingsManager({ userSettingsPath: user, projectSettingsPath: file });
    return manager;
  }
});
