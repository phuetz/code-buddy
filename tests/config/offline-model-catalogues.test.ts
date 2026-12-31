import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const recommendation = {
  id: 'local-model', name: 'Local model', size: '7b', parameterCount: 7,
  description: 'Test recommendation', huggingFaceRepo: 'fixture/quantized',
  defaultQuantization: 'Q4', supportedQuantizations: ['Q4'], contextLength: 8192,
  license: 'Apache-2.0', tags: ['chat'],
};

let home: string;
function overlay(catalogue: string, data: unknown): void {
  writeFileSync(join(home, '.codebuddy', 'models', catalogue), JSON.stringify(data));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'buddy-offline-models-'));
  mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.stubEnv('CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS', '0');
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

it.each([
  {
    file: 'chatgpt-oauth-models.json', source: { defaultModel: 'legacy', apiAliasTarget: 'target' },
    providers: { chatgpt: { defaultModel: 'legacy' } }, fallbacks: { chatgptOAuth: { aliasTarget: 'target' } }, manual: [],
  },
  {
    file: 'plugin-provider-catalogs.json',
    source: { ollama: { defaultChatModel: 'local', knownContextWindows: { local: 8192 } }, groq: { baseUrl: 'https://unused.invalid' } },
    providers: { ollama: { contextWindows: { local: 8192 } } }, fallbacks: { ollamaPluginDefault: 'local' }, manual: ['groq.baseUrl'],
  },
  {
    file: 'fallbacks.json', source: { tokenizerDefault: 'tokenizer', peerDefaults: { geminiCli: 'peer' } },
    providers: {}, fallbacks: { tokenizerModel: 'tokenizer', peerChatDefaults: { 'gemini-cli': 'peer' } }, manual: [],
  },
])('previews $file without changing the source or the profile', async ({ file, source, providers, fallbacks, manual }) => {
  const input = join(home, file);
  writeFileSync(input, JSON.stringify(source));
  const run = spawnSync(process.execPath, ['scripts/preview-model-overlay-migration.mjs', input], { encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(manual.length ? 2 : 0);
  const proposal = JSON.parse(run.stdout);
  expect(proposal.manual).toEqual(manual);
  expect(run.stdout).not.toContain('unused.invalid');
  expect(readFileSync(input, 'utf8')).toBe(JSON.stringify(source));
  expect(readdirSync(join(home, '.codebuddy', 'models'))).toEqual([]);
  for (const [filename, section] of Object.entries(proposal.overlays)) overlay(filename, section);
  const { loadProviderModelData } = await import('../../src/config/provider-model-data.js');
  const { loadFallbackData } = await import('../../src/config/model-fallback-data.js');
  expect(loadProviderModelData()).toMatchObject(providers);
  expect(loadFallbackData()).toMatchObject(fallbacks);
});

it('uses the settings list from fallbacks.json and no model for the subagents', async () => {
  overlay('fallbacks.json', {
    defaults: { xai: 'primary' }, roles: { fast: { xai: 'coding' } },
    offlineGrokDefault: 'review', userSettingsModels: ['second', 'first'],
  });
  const { UserSettingsSchema } = await import('../../src/utils/config-validation/schema.js');
  const { SettingsManager } = await import('../../src/utils/settings-manager.js');
  const { PREDEFINED_SUBAGENTS } = await import('../../src/agent/subagents.js');
  const manager = SettingsManager.getInstance({
    userSettingsPath: join(home, 'missing-user.json'), projectSettingsPath: join(home, 'missing-project.json'),
  });
  const expected = { defaultModel: 'primary', models: ['second', 'first'] };
  expect(UserSettingsSchema.parse({})).toMatchObject(expected);
  expect(manager.loadUserSettings()).toMatchObject(expected);
  // Projects created before the overlay can still contain the old implicit default.
  writeFileSync(join(home, 'missing-project.json'), JSON.stringify({ model: 'grok-code-fast-1' }));
  writeFileSync(join(home, 'missing-user.json'), JSON.stringify({ model: 'chosen' }));
  expect(manager.getCurrentModel()).toBe('chosen');
  // Subagents follow the session, so no table may name a model for them.
  expect(PREDEFINED_SUBAGENTS['code-reviewer']?.model).toBeUndefined();
  expect(PREDEFINED_SUBAGENTS.debugger?.model).toBeUndefined();
});

it('applies OAuth aliases and offline reasoning profiles while giving account discovery priority', async () => {
  overlay('provider-models.json', { chatgpt: { defaultModel: 'account-default' } });
  overlay('fallbacks.json', { chatgptOAuth: {
    apiAlias: 'ALIAS', aliasTarget: 'Target', safeFallback: 'safe',
    ultraEffortModels: ['Target'], maxEffortModels: ['Other'],
  } });
  const models = await import('../../src/providers/chatgpt-models.js');
  expect(models.CHATGPT_OAUTH_DEFAULT_MODEL).toBe('account-default');
  expect(models.CHATGPT_OAUTH_SAFE_FALLBACK_MODEL).toBe('safe');
  expect(models.normalizeChatGptOAuthModel(' alias ')).toBe('Target');
  expect(models.resolveChatGptReasoningEffort(undefined, 'Alias')).toBe('medium');
  expect(models.resolveChatGptReasoningEffort('ultra', 'other')).toBe('max');
  expect(models.modelUsesResponsesLite('ALIAS')).toBe(true);
  expect(models.modelUsesResponsesLite('gpt-6-sol')).toBe(false);
  const catalog = models.parseChatGptModelCatalog({ models: [{
    slug: 'Target', visibility: 'list', supported_in_api: true, use_responses_lite: false,
  }] });
  expect(catalog).not.toBeNull();
  expect(models.modelUsesResponsesLite('ALIAS', catalog)).toBe(false);
});

it('resolves Ollama tag, family and unknown windows, and sends the configured chat model', async () => {
  vi.stubEnv('OLLAMA_HOST', 'http://localhost:11434');
  overlay('provider-models.json', { ollama: { contextWindows: { local: 8192, 'local:big': 16384 } } });
  overlay('fallbacks.json', { ollamaPluginDefault: 'local:chat' });
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ models: ['local:big', 'local:small', 'unknown'].map(name => ({ name })) }))
    .mockResolvedValueOnce(Response.json({ message: { content: 'ok' } }));
  vi.stubGlobal('fetch', fetch);
  const { createOllamaProvider } = await import('../../src/plugins/bundled/ollama-provider.js');
  const provider = createOllamaProvider()!;
  const models = await provider.onboarding!['discovery.run']!();
  expect(models.map(model => model.contextWindow)).toEqual([16384, 8192, 4096]);
  expect(await provider.chat!([{ role: 'user', content: 'test' }])).toBe('ok');
  expect(JSON.parse(fetch.mock.calls[1]![1].body).model).toBe('local:chat');
});

it('permet de surcharger la liste des défauts hors ligne revus', async () => {
  vi.stubEnv('CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS', '1');
  overlay('fallbacks.json', { chatgptOAuth: {
    ultraEffortModels: ['fixture-reviewed'],
    lowDefaultModels: ['fixture-reviewed'],
  } });
  const models = await import('../../src/providers/chatgpt-models.js');
  expect(models.resolveChatGptReasoningEffort(undefined, 'fixture-reviewed')).toBe('low');
  expect(models.resolveChatGptReasoningEffort('high', 'fixture-reviewed')).toBe('high');
});

it('uses the Bedrock offline list, preferred family and Converse model from provider-models.json', async () => {
  const model = { id: 'offline-choice', name: 'Choice', contextWindow: 1234, description: 'Fixture', capabilities: ['chat'] };
  overlay('provider-models.json', { bedrock: {
    defaultModel: 'runtime/choice:v1', preferredFamily: 'choice', foundationModels: [model],
  } });
  vi.stubEnv('AWS_BEDROCK_REGION', 'us-east-1');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'fixture');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'fixture');
  const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(Response.json({ output: { message: { content: [{ text: 'ok' }] } } }));
  vi.stubGlobal('fetch', fetch);
  const { createBedrockProvider } = await import('../../src/plugins/bundled/bedrock-provider.js');
  const provider = createBedrockProvider()!;
  expect(await provider.onboarding!['discovery.run']!()).toEqual([model]);
  expect(await provider.onboarding!['wizard.modelPicker']!([{ ...model, id: 'first' }, model])).toBe(model.id);
  expect(await provider.chat!([{ role: 'user', content: 'test' }])).toBe('ok');
  expect(fetch.mock.calls[1]![0]).toMatch(/\/model\/runtime%2Fchoice:v1\/converse$/);
});

it('replaces the local hub recommendations in file order, including download metadata', async () => {
  const rows = [recommendation, { ...recommendation, id: 'another-model' }];
  overlay('local-model-policy.json', { recommendedModels: rows });
  const { ModelHub } = await import('../../src/models/model-hub.js');
  const hub = new ModelHub({ modelsDir: join(home, 'weights') });
  expect(hub.listModels()).toEqual(rows);
  expect(hub.getModelInfo(recommendation.id)?.huggingFaceRepo).toBe('fixture/quantized');
});

it('rejects complete overlays when provider metadata or a hub filename is invalid', async () => {
  const { logger } = await import('../../src/utils/logger.js');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const { loadProviderModelData } = await import('../../src/config/provider-model-data.js');
  const { loadLocalModelPolicy } = await import('../../src/config/local-model-policy.js');
  const providers = loadProviderModelData();
  const policy = loadLocalModelPolicy();
  overlay('provider-models.json', { grok: { defaultModel: 'partial' }, ollama: { contextWindows: { broken: 0 } } });
  overlay('local-model-policy.json', {
    recommendedMinParamsB: 1, recommendedModels: [{ ...recommendation, id: '../outside' }],
  });
  expect(loadProviderModelData()).toEqual(providers);
  expect(loadLocalModelPolicy()).toEqual(policy);
  expect(warn).toHaveBeenCalledTimes(2);
});
