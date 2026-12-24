import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createProviderCommand } from '../../src/commands/provider.js';
import { getCodexProfileAuthPath } from '../../src/providers/codex-auth-file.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';

let home: string;
let file: string;
const installed = ['nomic-embed-text:latest', 'qwen3:4b-instruct', 'gemma4:12b'];
const ollamaTags = async () => Response.json({
  models: installed.map((name, i) => ({ name, size: 1024, details: { parameter_size: i === 2 ? '12B' : '4B' } })),
});
const probe = vi.fn(ollamaTags);
const run = async (...args: string[]) => createProviderCommand().exitOverride().parseAsync(args, { from: 'user' });
const saved = () => JSON.parse(readFileSync(file, 'utf8'));
const previousExitCode = process.exitCode;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'provider-choice-'));
  file = join(home, 'user-settings.json');
  Reflect.deleteProperty(SettingsManager, 'instance');
  getSettingsManager({ userSettingsPath: file, projectSettingsPath: join(home, '.codebuddy/settings.json') });
  vi.stubGlobal('fetch', probe);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  probe.mockReset().mockImplementation(ollamaTags);
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

it('selects the doctor recommendation and preserves an installed user choice', async () => {
  await run('use', 'ollama');
  expect(saved().model).toBe('gemma4:12b');
  await run('model', 'qwen3:4b-instruct');
  await run('use', 'ollama');
  expect(saved().model).toBe('qwen3:4b-instruct');
});

it.each(['lmstudio', 'lemonade', 'vllm'])('uses the live %s catalogue without credentials', async provider => {
  probe.mockResolvedValueOnce(Response.json({ data: [{ id: 'text-embedding-test' }, { id: 'new-chat' }] }));
  await run('use', provider);
  expect(saved()).toMatchObject({ provider, model: 'new-chat' });
  expect(probe).toHaveBeenCalledWith(expect.stringMatching(/\/v1\/models$/), expect.objectContaining({ headers: {}, redirect: 'manual' }));
});

it.each(['empty', 'down', 'blocked'])('leaves settings untouched when %s', async state => {
  if (state === 'empty') probe.mockResolvedValueOnce(Response.json({ models: [] }));
  if (state === 'down') probe.mockRejectedValueOnce(new Error('offline'));
  if (state === 'blocked') {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    vi.stubEnv('OLLAMA_HOST', 'https://remote.invalid');
  }
  await run('use', 'ollama');
  expect(existsSync(file)).toBe(false);
  expect(process.exitCode).toBe(1);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('buddy provider use ollama'));
  if (state === 'blocked') expect(probe).not.toHaveBeenCalled();
});

it('saves explicit names even when missing or unreachable, warning in both cases', async () => {
  await run('use', 'ollama', '--model', 'future');
  expect(saved().model).toBe('future');
  expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/future.*not listed/));
  probe.mockRejectedValueOnce(new Error('offline'));
  await run('model', 'future-next');
  expect(saved().model).toBe('future-next');
  expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/could not verify/i));
});

it.each([undefined, 'https://api.x.ai/v1'])('probes the right Ollama host with legacy address %s', async baseURL => {
  getSettingsManager().saveUserSettings({ provider: 'ollama', ...(baseURL ? { baseURL } : {}) });
  await run('use', 'ollama');
  expect(probe).toHaveBeenCalledWith('http://127.0.0.1:11434/api/tags', expect.anything());
  expect(saved().baseURL).toBe('http://127.0.0.1:11434/v1');
});

it('does not seed a missing address or a model in the raw settings', () => {
  const manager = getSettingsManager();
  manager.saveUserSettings({ provider: 'ollama' });
  expect(saved()).toEqual({ provider: 'ollama' });
  expect(manager.readUserSettingsIfPresent({ preserveMissingModelFields: true })).toEqual(saved());
  expect(manager.getSavedBaseURL()).toBe('http://127.0.0.1:11434/v1');
});

it('keeps existing settings byte for byte on a redirect and never follows it', async () => {
  getSettingsManager().saveUserSettings({ provider: 'grok', model: 'personal' });
  const before = readFileSync(file, 'utf8');
  probe.mockResolvedValueOnce(Response.redirect('https://redirect.invalid/', 302));
  await run('use', 'ollama');
  expect(probe).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
  expect(readFileSync(file, 'utf8')).toBe(before);
});

it.each(['   ', 'x'.repeat(513), 'bad\nname'])('rejects invalid names before writing (%#)', async model => {
  getSettingsManager().saveUserSettings({ provider: 'grok', model: 'personal' });
  const before = readFileSync(file, 'utf8');
  await run('use', 'ollama', '--model', model);
  expect(process.exitCode).toBe(1);
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(probe).not.toHaveBeenCalled();
});

it('persists a discovered 512-character id in one write per command', async () => {
  const model = 'x'.repeat(512);
  const write = vi.spyOn(getSettingsManager(), 'saveUserSettings');
  probe.mockResolvedValueOnce(Response.json({ data: [{ id: model }] }));
  await run('use', 'vllm');
  expect(saved()).toMatchObject({ model, defaultModel: model });
  expect(write).toHaveBeenCalledOnce();
  write.mockClear();
  await run('model', 'next');
  expect(write).toHaveBeenCalledOnce();
  expect(saved()).toMatchObject({ model: 'next', defaultModel: 'next' });
});

it('preserves a different saved provider when selecting an ambient local model', async () => {
  getSettingsManager().saveUserSettings({ provider: 'grok', defaultModel: 'grok-4-latest' });
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
  await run('model', 'qwen3:4b-instruct');
  expect(saved().defaultModel).toBe('grok-4-latest');
  const { previewSessionModel } = await import('../../src/config/session-model.js');
  expect(previewSessionModel({}).model).toBe('qwen3:4b-instruct');
  expect(previewSessionModel({ provider: 'grok' }).model).toBe('grok-4-latest');
});

it('normalizes a bare Lemonade host', async () => {
  vi.stubEnv('LEMONADE_HOST', '127.0.0.1:13305');
  probe.mockResolvedValueOnce(Response.json({ data: [{ id: 'new-chat' }] }));
  await run('use', 'lemonade');
  expect(saved().baseURL).toBe('http://127.0.0.1:13305/api/v1');
});

it('limits the streamed body of the Ollama probe', async () => {
  probe.mockResolvedValueOnce(Response.json({ models: [{ name: 'chat' }], padding: 'x'.repeat(4 * 1024 * 1024) }));
  const { detectOllama } = await import('../../src/wizard/environment-detection.js');
  expect((await detectOllama()).available).toBe(false);
  expect(existsSync(file)).toBe(false);
});

it('keeps the custom local URL for one-shot commands', async () => {
  const baseURL = 'http://127.0.0.1:21345/prefix/v1';
  getSettingsManager().saveUserSettings({ provider: 'ollama', model: 'custom:8b', baseURL });
  const { resolveCommandProvider } = await import('../../src/commands/llm-provider-resolution.js');
  expect(resolveCommandProvider()).toMatchObject({ model: 'custom:8b', baseURL });
});

it('uses the saved local host for doctor, ignoring the old xAI seed', async () => {
  getSettingsManager().saveUserSettings({ provider: 'ollama', baseURL: 'https://api.x.ai/v1' });
  const { detectOllama } = await import('../../src/wizard/environment-detection.js');
  expect((await detectOllama()).baseURL).toBe('http://127.0.0.1:11434/v1');
});

it('does not migrate the old xAI address or key to a local service', async () => {
  const { createProfileFromLegacy, migrateSettings } = await import('../../src/config/migration.js');
  const legacy = { provider: 'ollama', baseURL: 'https://api.x.ai/v1', apiKey: 'fixture' };
  const migrated = migrateSettings(legacy).connection!;
  for (const profile of [createProfileFromLegacy(legacy), migrated.profiles.find(p => p.id === migrated.activeProfileId)]) {
    expect(profile?.baseURL).toBe('http://127.0.0.1:11434/v1');
    expect(profile?.apiKey).toBeUndefined();
  }
});

it('respects a provider model variable ahead of its saved model', async () => {
  getSettingsManager().saveUserSettings({ provider: 'openai', model: 'saved' });
  const { previewSessionModel } = await import('../../src/config/session-model.js');
  expect(previewSessionModel({ env: { OPENAI_API_KEY: 'test', OPENAI_MODEL: 'tomorrow' } }).model).toBe('tomorrow');
});

it('refreshes the saved local catalogue even with an explicit provider', async () => {
  const baseURL = 'http://127.0.0.1:23456/prefix/v1';
  getSettingsManager().saveUserSettings({ provider: 'ollama', baseURL });
  vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'off');
  vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
  const { createModelsCommand } = await import('../../src/commands/models-command.js');
  const { previewSessionModel } = await import('../../src/config/session-model.js');
  await createModelsCommand().parseAsync(['refresh', 'ollama', '--force'], { from: 'user' });
  expect(probe).toHaveBeenCalledWith('http://127.0.0.1:23456/prefix/api/tags', expect.objectContaining({ headers: {} }));
  expect(previewSessionModel({}).baseURL).toBe(baseURL);
});

it('checks LM Studio at its saved address', async () => {
  const baseURL = 'http://127.0.0.1:23456/prefix/v1';
  getSettingsManager().saveUserSettings({ provider: 'lmstudio', baseURL });
  const { detectLmStudio } = await import('../../src/wizard/environment-detection.js');
  await detectLmStudio();
  expect(probe).toHaveBeenCalledWith(baseURL + '/models', expect.anything());
});

it('keeps a local provider without an address during migration', async () => {
  const { migrateSettings } = await import('../../src/config/migration.js');
  const config = migrateSettings({ provider: 'ollama' }).connection!;
  expect(config.profiles.find(p => p.id === config.activeProfileId)?.provider).toBe('ollama');
});

it('checks the normalized Lemonade host in the runtime list', async () => {
  vi.stubEnv('LEMONADE_HOST', '127.0.0.1:23456');
  const { collectRuntimeActiveProviderIds } = await import('../../src/commands/provider.js');
  await collectRuntimeActiveProviderIds();
  expect(probe).toHaveBeenCalledWith('http://127.0.0.1:23456/api/v1/models', expect.anything());
});

it('uses saved addresses when listing reachable local servers', async () => {
  getSettingsManager().saveUserSettings({ provider: 'vllm', baseURL: 'http://127.0.0.1:23456/private/v1' });
  const { collectRuntimeActiveProviderIds } = await import('../../src/commands/provider.js');
  await collectRuntimeActiveProviderIds();
  expect(probe).toHaveBeenCalledWith('http://127.0.0.1:23456/private/v1/models', expect.anything());
});

it('lists the saved server models without moving an environment key', async () => {
  getSettingsManager().saveUserSettings({ provider: 'vllm', baseURL: 'http://127.0.0.1:23456/private/v1' });
  vi.stubEnv('VLLM_API_KEY', 'fixture');
  probe.mockResolvedValueOnce(Response.json({ data: [{ id: 'my-local-model' }] }));
  await run('models', 'vllm');
  expect(probe).toHaveBeenCalledWith('http://127.0.0.1:23456/private/v1/models', expect.objectContaining({ headers: {} }));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('my-local-model'));
});

describe('a project that names its model', () => {
  const project = () => join(home, '.codebuddy/settings.json');
  const inProject = (value: object) => {
    mkdirSync(join(home, '.codebuddy'), { recursive: true });
    writeFileSync(project(), JSON.stringify(value));
  };
  const written = () => JSON.parse(readFileSync(project(), 'utf8'));
  const preview = async (env: NodeJS.ProcessEnv = process.env) =>
    (await import('../../src/config/session-model.js')).previewSessionModel({ env });

  it('is updated by the provider commands once approved, for that provider only', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    inProject({ model: 'old-tag:7b', maxRounds: 12 });
    await run('use', 'ollama');
    expect((await preview()).model).toBe('gemma4:12b');
    await run('model', 'qwen3:4b-instruct');
    expect((await preview()).model).toBe('qwen3:4b-instruct');
    expect(written()).toMatchObject({ model: 'qwen3:4b-instruct', maxRounds: 12 });
    expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe('gpt-6.1-terra');
    // Without a provider, a choice replaces neither the model of the project nor the one of the user.
    expect(() => getSettingsManager().setCurrentModel('tomorrow')).toThrow('the saved model is the one of ollama');
    expect(written()).toMatchObject({ model: 'qwen3:4b-instruct', modelProvider: 'ollama' });
    expect(saved()).toMatchObject({ provider: 'ollama', model: 'qwen3:4b-instruct' });
    expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe('gpt-6.1-terra');
    expect((await preview()).model).toBe('qwen3:4b-instruct');
  });

  it('comes before the model kept for another provider', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
    getSettingsManager().saveUserSettings({ provider: 'grok', providerModels: { ollama: 'user-local:4b' } });
    inProject({ model: 'project-local:8b' });
    expect((await preview()).model).toBe('project-local:8b');
    await run('model', 'qwen3:4b-instruct');
    expect((await preview()).model).toBe('qwen3:4b-instruct');
    // A cloud model of the project says nothing about Ollama.
    inProject({ model: 'gpt-6.1-terra' });
    expect((await preview()).model).toBe('qwen3:4b-instruct');
  });

  it('gives its model to no other provider, even when the user chose none', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    inProject({ model: 'project-local:8b', modelProvider: 'ollama' });
    for (const settings of [{}, { provider: 'openai' }]) {
      writeFileSync(file, JSON.stringify(settings));
      expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe('gpt-6.1-terra');
      expect((await preview({ OLLAMA_HOST: 'http://127.0.0.1:11434' })).model).toBe('project-local:8b');
      vi.stubEnv('CODEBUDDY_PROVIDER', 'openai');
      vi.stubEnv('OPENAI_API_KEY', 'test');
      const { resolveCommandProvider } = await import('../../src/commands/llm-provider-resolution.js');
      expect(resolveCommandProvider()).toMatchObject({ providerLabel: 'openai', model: 'gpt-6.1-terra' });
      vi.stubEnv('CODEBUDDY_PROVIDER', '');
      expect(resolveCommandProvider()).toMatchObject({ providerLabel: 'openai', model: 'gpt-6.1-terra' });
    }
  });

  it.each([
    [{ model: 'gpt-6.2-sol', modelProvider: 'openai' }],
    [{ model: 'gpt-6.2-sol' }],
    // Named alone, but it is the model the user chose for OpenAI.
    [{ model: 'custom-openai' }],
  ])('keeps the model of another provider: %j', async chosen => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    const other = { provider: 'openai', model: 'custom-openai' };
    writeFileSync(file, JSON.stringify(other));
    inProject(chosen);
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
    await run('model', 'qwen3:4b-instruct');
    expect(written()).toEqual(chosen);
    expect(saved()).toEqual({ ...other, providerModels: { ollama: 'qwen3:4b-instruct' } });
    expect((await preview()).model).toBe('qwen3:4b-instruct');
    expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe(chosen.model);
  });

  it('keeps the model of another provider when the saved provider changes', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    const chosen = { model: 'gpt-6.2-sol', modelProvider: 'openai' };
    inProject(chosen);
    getSettingsManager().saveUserSettings({ provider: 'ollama', model: 'qwen3:4b-instruct' });
    // The preferred tag is the one of Ollama, not the first of the list.
    await run('use', 'ollama');
    expect(saved().model).toBe('qwen3:4b-instruct');
    expect(written()).toEqual(chosen);
    expect((await preview()).model).toBe('qwen3:4b-instruct');
    expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe('gpt-6.2-sol');
  });

  it.each([
    [{ model: 'gpt-6.2-sol', modelProvider: 'openai' }],
    // Named alone, but only OpenAI has this family.
    [{ model: 'gpt-6.2-sol' }],
  ])('keeps %j when the provider of the choice is not known', async chosen => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    writeFileSync(file, JSON.stringify({ baseURL: 'http://127.0.0.1:23456/v1', model: 'old' }));
    inProject(chosen);
    await run('model', 'served');
    expect(written()).toEqual(chosen);
    expect(saved()).toEqual({ baseURL: 'http://127.0.0.1:23456/v1', model: 'served' });
    expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe('gpt-6.2-sol');
    expect((await preview()).model).toBe('served');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('shows its model as the current one of its provider only', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    writeFileSync(file, JSON.stringify({ provider: 'ollama', model: 'qwen3:4b-instruct' }));
    for (const chosen of [{ model: 'gpt-6.2-sol' }, { model: 'gpt-6.2-sol', modelProvider: 'openai' }]) {
      inProject(chosen);
      expect(getSettingsManager().getCurrentModel()).toBe('qwen3:4b-instruct');
    }
    // Nothing is saved: the model of a provider is not the one of the default provider either.
    writeFileSync(file, JSON.stringify({}));
    expect(getSettingsManager().getCurrentModel()).toBe('grok-code-fast-1');
    await run('current');
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('gpt-6.2-sol'));
    // `provider models` marks the model of the provider it lists, never the one of another.
    vi.mocked(console.log).mockClear();
    await run('models', 'openai');
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/gpt-6\.2-sol.*active/));
    inProject({ model: 'gpt-6.1-terra', modelProvider: 'openrouter' });
    writeFileSync(file, JSON.stringify({}));
    vi.mocked(console.log).mockClear();
    await run('models', 'openai');
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('active'));
  });

  it('is updated for the saved address when no provider is known', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    writeFileSync(file, JSON.stringify({ baseURL: 'http://127.0.0.1:23456/v1' }));
    inProject({ model: 'old' });
    await run('model', 'served');
    // The address of the user is a server of its own: its model goes to no other provider.
    expect(written()).toEqual({ model: 'served', modelProvider: 'custom' });
    expect((await preview()).model).toBe('served');
    expect((await preview({ OPENAI_API_KEY: 'test' })).model).toBe('gpt-6.1-terra');
  });

  it('chooses nothing and is not written without approval', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', '');
    inProject({ model: 'project-local:8b' });
    await run('use', 'ollama');
    expect((await preview()).model).toBe('gemma4:12b');
    expect(written()).toEqual({ model: 'project-local:8b' });
  });

  it('is not created or filled by the provider commands', async () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    inProject({ maxRounds: 12 });
    await run('use', 'ollama');
    expect(written()).toEqual({ maxRounds: 12 });
  });
});

it.each(['claude-cli', 'agy-cli'])('gives no address to the program %s', async provider => {
  await run('use', provider);
  expect(getSettingsManager().getSavedBaseURL()).toBeUndefined();
  expect(getSettingsManager().loadUserSettings().baseURL).toBeUndefined();
});

it.each([
  [{ provider: 'openai', apiKey: 'fixture' }, 'https://api.openai.com/v1', 'fixture'],
  [{ provider: 'openai', apiKey: 'sk-proj-fixture' }, 'https://api.openai.com/v1', 'sk-proj-fixture'],
  [{ provider: 'claude', apiKey: 'fixture' }, 'https://api.anthropic.com/v1', 'fixture'],
  [{ apiKey: 'fixture' }, 'https://api.x.ai/v1', 'fixture'],
  // The prefix names another service, a local server or a login needs no such key.
  [{ provider: 'openai', apiKey: 'xai-fixture' }, 'https://api.openai.com/v1', undefined],
  [{ provider: 'ollama', apiKey: 'fixture' }, 'http://127.0.0.1:11434/v1', undefined],
  [{ provider: 'chatgpt', apiKey: 'fixture' }, 'https://chatgpt.com/backend-api/codex', undefined],
])('migrates the key saved without an address only to its provider (%#)', async (settings, baseURL, apiKey) => {
  const { migrateSettings } = await import('../../src/config/migration.js');
  const config = migrateSettings(settings).connection!;
  expect(config.profiles.find(p => p.id === config.activeProfileId)).toMatchObject({ baseURL, apiKey });
});

describe('a model chosen while no provider is saved', () => {
  it.each([
    ['ollama', { OLLAMA_HOST: 'http://127.0.0.1:11434' }, 'qwen3:4b-instruct'],
    ['openrouter', { OPENROUTER_API_KEY: 'test' }, 'some/chat'],
  ])('is only used with %s', async (provider, env, model) => {
    const before = { baseURL: 'https://api.x.ai/v1', model: 'grok-4-latest', theme: 'dark' };
    writeFileSync(file, JSON.stringify(before));
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    await run('model', model);
    expect(saved()).toEqual({ ...before, providerModels: { [provider]: model } });
    const { previewSessionModel } = await import('../../src/config/session-model.js');
    expect(previewSessionModel({}).model).toBe(model);
    await run('current');
    expect(console.log).toHaveBeenCalledWith(`Model: ${model}`);
    vi.unstubAllEnvs();
    for (const other of ['openai', 'gemini', 'anthropic', 'grok']) {
      expect(previewSessionModel({ provider: other }).model).not.toBe(model);
    }
  });

  it('is the session model when no provider is found either', async () => {
    writeFileSync(file, JSON.stringify({ baseURL: 'http://127.0.0.1:23456/v1' }));
    await run('model', 'served');
    expect(saved()).toEqual({ baseURL: 'http://127.0.0.1:23456/v1', model: 'served' });
  });
});

it('replaces the model kept for a provider when the user chooses another one there', async () => {
  getSettingsManager().saveUserSettings({ provider: 'grok', providerModels: { ollama: 'old:1b', vllm: 'served' } });
  await run('use', 'ollama', '-m', 'qwen3:4b-instruct');
  expect(saved().providerModels).toEqual({ ollama: 'qwen3:4b-instruct', vllm: 'served' });
  await run('model', 'gemma4:12b');
  expect(saved().providerModels.ollama).toBe('gemma4:12b');
});

describe('one-shot commands with a local runtime saved', () => {
  const login = getCodexProfileAuthPath();
  const resolveOneShot = async (explicitModel?: string) =>
    (await import('../../src/commands/llm-provider-resolution.js')).resolveCommandProvider({ explicitModel });
  beforeEach(() => {
    mkdirSync(dirname(login), { recursive: true });
    writeFileSync(login, JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'x', account_id: 'test' } }));
  });
  afterEach(() => rmSync(login, { force: true }));

  it.each(['ollama', 'lmstudio', 'vllm', 'lemonade'])('send an explicit subscription model to its login, not to %s', async provider => {
    getSettingsManager().saveUserSettings({ provider, baseURL: 'http://127.0.0.1:21345/v1', model: 'custom:8b' });
    expect(await resolveOneShot('gpt-5.6-sol')).toMatchObject({ providerLabel: 'chatgpt', model: 'gpt-5.6-sol' });
    expect(await resolveOneShot()).toMatchObject({ providerLabel: provider, model: 'custom:8b' });
    expect(await resolveOneShot('tomorrow:8b')).toMatchObject({ providerLabel: provider, model: 'tomorrow:8b' });
    // The provider the user names stays first.
    vi.stubEnv('CODEBUDDY_PROVIDER', provider);
    expect(await resolveOneShot('gpt-5.6-sol')).toMatchObject({ providerLabel: provider, model: 'gpt-5.6-sol' });
  });

  it('use the model kept for the active provider', async () => {
    getSettingsManager().saveUserSettings({ provider: 'grok', model: 'grok-4-latest', providerModels: { ollama: 'kept:8b' } });
    vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
    expect(await resolveOneShot()).toMatchObject({ providerLabel: 'ollama', model: 'kept:8b' });
    vi.stubEnv('OLLAMA_MODEL', 'env:8b');
    expect(await resolveOneShot()).toMatchObject({ model: 'env:8b' });
    // As in a session, the variable of the provider comes before the saved model.
    getSettingsManager().saveUserSettings({ provider: 'openai', model: 'gpt-6.2-sol' });
    vi.stubEnv('CODEBUDDY_PROVIDER', '');
    vi.stubEnv('OPENAI_API_KEY', 'test');
    rmSync(login, { force: true });
    expect(await resolveOneShot()).toMatchObject({ providerLabel: 'openai', model: 'gpt-6.2-sol' });
    vi.stubEnv('OPENAI_MODEL', 'gpt-6-luna');
    expect(await resolveOneShot()).toMatchObject({ providerLabel: 'openai', model: 'gpt-6-luna' });
  });
});

it('reads the address and the model saved under another name of the runtime', async () => {
  const baseURL = 'http://127.0.0.1:23456/prefix/v1';
  getSettingsManager().saveUserSettings({ provider: 'lm-studio', baseURL, model: 'kept' });
  probe.mockImplementation(async () => Response.json({ data: [{ id: 'first' }, { id: 'kept' }] }));
  const { detectLmStudio } = await import('../../src/wizard/environment-detection.js');
  await detectLmStudio();
  expect(probe).toHaveBeenLastCalledWith(`${baseURL}/models`, expect.anything());
  await run('use', 'lmstudio');
  expect(saved()).toMatchObject({ provider: 'lmstudio', baseURL, model: 'kept' });
});

it('ignores saved choices that are not text', async () => {
  writeFileSync(file, JSON.stringify({ provider: 'grok', model: 123, defaultModel: ['x'], baseURL: 4, providerModels: { ollama: 123, vllm: 'served' } }));
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
  const { previewSessionModel } = await import('../../src/config/session-model.js');
  expect(previewSessionModel({}).model).toBeNull();
  expect(previewSessionModel({ provider: 'vllm' }).model).toBe('served');
  expect(previewSessionModel({ provider: 'grok' }).model).toBe('grok-code-fast-1');
  writeFileSync(file, JSON.stringify({ provider: 5, providerModels: 'x' }));
  expect(previewSessionModel({}).model).toBeNull();
});

it('sends a local runtime named without an address where it was saved', async () => {
  const baseURL = 'http://127.0.0.1:23456/prefix/v1';
  getSettingsManager().saveUserSettings({ provider: 'ollama', baseURL });
  const { withLocalAddress } = await import('../../src/providers/launch-connection.js');
  expect(withLocalAddress({ provider: 'ollama' })).toEqual({ provider: 'ollama', baseURL });
  expect(withLocalAddress({ provider: 'vllm' })).toEqual({ provider: 'vllm' });
  expect(withLocalAddress({ provider: 'ollama', baseURL: 'http://127.0.0.1:1/v1' }).baseURL).toBe('http://127.0.0.1:1/v1');
  // The environment names another server.
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:11434');
  expect(withLocalAddress({ provider: 'ollama' })).toEqual({ provider: 'ollama' });
});

it('previews an alias of a local runtime at the address saved for it', async () => {
  const baseURL = 'http://127.0.0.1:23456/v1';
  getSettingsManager().saveUserSettings({ provider: 'ollama', baseURL });
  const { parseCatalogueConfig } = await import('../../src/config/model-catalogue.js');
  const { previewSessionModel } = await import('../../src/config/session-model.js');
  const document = parseCatalogueConfig('active_model = "loc"\n[model_aliases.loc]\nmodel = "qwen3:8b"\nprovider = "ollama"\n', 'test');
  expect(previewSessionModel({ env: { OPENAI_API_KEY: 'test' }, document })).toMatchObject({ provider: 'ollama', model: 'qwen3:8b', baseURL });
});

describe('a model chosen in the session', () => {
  it.each([
    [{ provider: 'openai', model: 'gpt-6.1-terra' }, { provider: 'openai', model: 'gpt-6.1-terra', providerModels: { ollama: 'mine:8b' } }],
    [{ baseURL: 'https://api.x.ai/v1' }, { baseURL: 'https://api.x.ai/v1', providerModels: { ollama: 'mine:8b' } }],
    [{ provider: 'ollama', model: 'old:8b' }, { provider: 'ollama', model: 'mine:8b' }],
  ])('is saved for the provider in use (%#)', (before, after) => {
    writeFileSync(file, JSON.stringify(before));
    getSettingsManager().setCurrentModel('mine:8b', 'ollama');
    expect(saved()).toEqual(after);
  });

  it('is saved in an approved project, but not over the model of another provider', () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    const project = join(home, '.codebuddy/settings.json');
    const written = () => JSON.parse(readFileSync(project, 'utf8'));
    getSettingsManager().setCurrentModel('mine:8b', 'ollama');
    expect(written()).toMatchObject({ model: 'mine:8b', modelProvider: 'ollama' });
    getSettingsManager().setCurrentModel('gpt-6.2-sol', 'openai');
    expect(written()).toMatchObject({ model: 'mine:8b', modelProvider: 'ollama' });
    expect(saved()).toEqual({ providerModels: { openai: 'gpt-6.2-sol' } });
  });
});

it('does not show the model of another provider as the current one', () => {
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
  mkdirSync(join(home, '.codebuddy'), { recursive: true });
  writeFileSync(join(home, '.codebuddy/settings.json'), JSON.stringify({ model: 'mine:8b', modelProvider: 'ollama' }));
  writeFileSync(file, JSON.stringify({ provider: 'openai', model: 'gpt-6.2-sol' }));
  expect(getSettingsManager().getCurrentModel()).toBe('gpt-6.2-sol');
});

describe('a name that is not the one of its family', () => {
  const preview = async (env: NodeJS.ProcessEnv) => (await import('../../src/config/session-model.js')).previewSessionModel({ env }).model;

  it.each([
    // A proxy at the place of OpenAI, a new model of xAI, the bare name of a Claude model.
    ['openai', 'claude-sonnet-5-5', { OPENAI_API_KEY: 'test', OPENAI_BASE_URL: 'http://192.0.2.9/v1' }],
    ['grok', 'tomorrow', { GROK_API_KEY: 'test' }],
    ['claude-cli', 'claude-opus-5-5', { CODEBUDDY_PROVIDER: 'claude-cli' }],
  ])('answers on %s once chosen there', async (provider, model, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    for (const settings of [{ provider, model: '' }, { provider: 'gemini', model: 'gemini-2.5-pro' }]) {
      for (const choose of [() => run('model', model), async () => getSettingsManager().setCurrentModel(model, provider)]) {
        writeFileSync(file, JSON.stringify(settings));
        await choose();
        expect(await preview(env)).toBe(model);
        expect(await preview({ GEMINI_API_KEY: 'test' })).not.toBe(model);
      }
    }
  });

  it('is refused when it was left there by a session on another provider', async () => {
    // Version 2.2.0 wrote the model of the session next to the saved provider.
    writeFileSync(file, JSON.stringify({ provider: 'openai', model: 'gemini-2.5-pro' }));
    expect(await preview({ OPENAI_API_KEY: 'test' })).toBe('gpt-6.1-terra');
    for (const model of ['qwen3:8b', 'mistral-nemo']) {
      writeFileSync(file, JSON.stringify({ provider: 'grok', model }));
      expect(await preview({ GROK_API_KEY: 'test' })).toBe('grok-code-fast-1');
    }
  });

  it('is an Ollama tag when it has a size, even with a cloud family', async () => {
    writeFileSync(file, JSON.stringify({ model: 'gpt-oss:20b' }));
    expect(await preview({ OLLAMA_HOST: 'http://127.0.0.1:11434' })).toBe('gpt-oss:20b');
    expect(await preview({ OPENAI_API_KEY: 'test' })).toBe('gpt-6.1-terra');
    // A proxy may serve it.
    vi.stubEnv('OPENAI_BASE_URL', 'http://192.0.2.9/v1');
    expect(await preview({ OPENAI_API_KEY: 'test', OPENAI_BASE_URL: 'http://192.0.2.9/v1' })).toBe('gpt-oss:20b');
  });
});

it.each([['model', 'gpt-4o'], ['use', 'chatgpt', '-m', 'gpt-4o']])('keeps a model that its provider may refuse, and says so (%s)', async (...args) => {
  const login = getCodexProfileAuthPath();
  mkdirSync(dirname(login), { recursive: true });
  writeFileSync(login, JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'x', account_id: 'test' } }));
  try {
    await run(...args);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('gpt-4o looks like a model of OpenAI'));
    expect(process.exitCode).toBe(previousExitCode);
    const { savedSessionModel } = await import('../../src/config/session-model.js');
    expect(savedSessionModel('chatgpt').settingsModel).toBe('gpt-4o');
  } finally {
    rmSync(login, { force: true });
  }
});

it('replaces the model kept for a provider when any command saves another one', async () => {
  const { saveProvider } = await import('../../src/config/saved-key.js');
  writeFileSync(file, JSON.stringify({ provider: 'grok', providerModels: { openai: 'old', vllm: 'served' } }));
  // As `buddy onboard`, then `buddy --setup` with an address.
  saveProvider({ provider: 'openai', baseURL: 'https://api.openai.com/v1', model: 'gpt-6.2-sol' });
  expect(saved().providerModels).toEqual({ openai: 'gpt-6.2-sol', vllm: 'served' });
  writeFileSync(file, JSON.stringify({ providerModels: { custom: 'old' } }));
  saveProvider({ baseURL: 'http://192.0.2.9/v1', model: 'new' });
  expect(saved()).toMatchObject({ model: 'new', providerModels: { custom: 'new' } });
});

it('keeps the owner of a choice made for a provider without a direct connection', async () => {
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
  mkdirSync(join(home, '.codebuddy'), { recursive: true });
  const project = join(home, '.codebuddy/settings.json');
  writeFileSync(project, JSON.stringify({ model: 'gpt-6.2-sol', modelProvider: 'openai' }));
  writeFileSync(file, JSON.stringify({ provider: 'azure', model: 'old-deployment' }));
  await run('model', 'new-deployment');
  expect(JSON.parse(readFileSync(project, 'utf8'))).toEqual({ model: 'gpt-6.2-sol', modelProvider: 'openai' });
  expect(saved()).toEqual({ provider: 'azure', model: 'new-deployment' });
  writeFileSync(project, JSON.stringify({ model: 'old-deployment' }));
  writeFileSync(file, JSON.stringify({ provider: 'azure', model: 'old-deployment' }));
  await run('model', 'new-deployment');
  expect(JSON.parse(readFileSync(project, 'utf8'))).toEqual({ model: 'new-deployment', modelProvider: 'azure' });
});

it('says nothing about a name behind a proxy, whose list is not the one of the vendor', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'test');
  vi.stubEnv('OPENAI_BASE_URL', 'http://192.0.2.9/v1');
  for (const model of ['qwen3:8b', 'claude-sonnet-5-5', 'tomorrow']) await run('model', model);
  expect(console.warn).not.toHaveBeenCalled();
});
