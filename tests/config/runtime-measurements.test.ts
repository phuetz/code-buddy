import { afterEach, expect, it, vi } from 'vitest';
import { rememberContextWindow, rememberModelFacts, resetModelFacts } from '../../src/config/model-facts.js';
import { getAnthropicCapabilities, getModelToolConfig } from '../../src/config/model-tools.js';
import { primeLocalRuntimeModelConfig, resetLocalRuntimeContextProbeCache } from '../../src/config/local-runtime-context.js';
import { factsOfCatalogue } from '../../src/providers/model-discovery.js';
import { mockContextConfig } from '../helpers/context-manager-config.js';

const baseURL = 'http://127.0.0.1:11434/v1';
const model = 'future-local';
afterEach(() => { resetModelFacts(); resetLocalRuntimeContextProbeCache(); });

it.each(['ollama', 'lmstudio', 'vllm'])('keeps the measured window across sparse %s listings', provider => {
  rememberContextWindow(provider, baseURL, model, 131072);
  for (const facts of [undefined, { supportsVision: true }, { contextWindow: 262144 }]) {
    rememberModelFacts(provider, baseURL, [{ id: model, facts }]);
    expect(getModelToolConfig(model, undefined, baseURL).contextWindow).toBe(131072);
  }
});

it('replaces an older runtime measurement in either direction', async () => {
  rememberContextWindow('ollama', baseURL, model, 131072);
  for (const context_length of [16384, 65536]) {
    await primeLocalRuntimeModelConfig({ refresh: true, model, baseURL, fetchImpl: async url =>
      Response.json(String(url).endsWith('/api/ps') ? { models: [{ name: model, context_length }] }
        : { model_info: { 'unknown.context_length': 262144 } }) });
    expect(getModelToolConfig(model, undefined, baseURL).contextWindow).toBe(context_length);
  }
});

it('uses explicit Messages capabilities, never infers adaptive thinking from reasoning alone', () => {
  const id = 'future-messages';
  expect(getAnthropicCapabilities(id)).toEqual({ adaptiveThinking: false, midConversationSystem: false });
  rememberModelFacts('anthropic', baseURL, factsOfCatalogue([{ id, capabilities: {
    thinking: { supported: true, types: { adaptive: { supported: true } } },
    mid_conversation_system: { supported: true },
  } }]));
  expect(getAnthropicCapabilities(id)).toEqual({ adaptiveThinking: true, midConversationSystem: true });
});

it('recalculates the agent double on model change', () => {
  rememberContextWindow('ollama', baseURL, model, 65536);
  const manager = mockContextConfig('other', 8192, baseURL);
  manager.updateConfig({ model });
  expect(manager.getConfig()).toMatchObject({ maxContextTokens: 65536, responseReserveTokens: 8192, autoCompactThreshold: 65536 });
});

it('respects explicit negative native capabilities even in an otherwise empty catalogue row', () => {
  expect(factsOfCatalogue([{ id: model, capabilities: { adaptive_thinking: false, mid_conversation_system: false } }]))
    .toEqual([{ id: model, facts: { adaptiveThinking: false, midConversationSystem: false } }]);
});

it('reads native Messages flags from the refreshed catalogue until the provider overrides them', async () => {
  const { refreshPublicCatalog } = await import('../../src/config/public-model-catalog.js');
  const { makeTmpDir, removeTmpDirAsync } = await import('../helpers/tmp.js');
  const home = makeTmpDir('native-capabilities-');
  try {
    vi.stubEnv('CODEBUDDY_HOME', home);
    vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'on');
    vi.stubGlobal('fetch', async () => Response.json({ anthropic: { models: {
      [model]: { limit: { context: 65536, output: 8192 }, adaptive_thinking: true, mid_conversation_system: true },
    } } }));
    expect(await refreshPublicCatalog({ force: true })).toBe('refreshed');
    expect(getAnthropicCapabilities(model, baseURL)).toEqual({ adaptiveThinking: true, midConversationSystem: true });
    rememberModelFacts('anthropic', baseURL, [{ id: model, facts: { adaptiveThinking: false } }]);
    expect(getAnthropicCapabilities(model, baseURL)).toEqual({ adaptiveThinking: false, midConversationSystem: true });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await removeTmpDirAsync(home);
  }
});

it.each(['lmstudio', 'vllm'] as const)('uses the latest %s load while respecting a user limit', async runtimeHint => {
  const address = runtimeHint === 'lmstudio' ? 'http://localhost:1234/v1' : 'http://127.0.0.1:8000/v1';
  try {
    for (const limit of [65536, 16384, 131072]) {
      await primeLocalRuntimeModelConfig({ model, baseURL: address, runtimeHint, refresh: true, fetchImpl: async url => {
        if (String(url).endsWith('/api/v1/models')) return Response.json({ models: [{
          key: model, max_context_length: 262144, loaded_instances: [{ id: model, config: { context_length: limit } }],
        }] });
        if (String(url).includes('/server_info')) return Response.json({ model_config: { max_model_len: limit } });
        return Response.json({ data: [{ id: model }] });
      } });
      rememberModelFacts(runtimeHint, address, [{ id: model }]);
      expect(getModelToolConfig(model, undefined, address).contextWindow).toBe(limit);
    }
    vi.stubEnv('CODEBUDDY_MAX_CONTEXT', '8192');
    expect(getModelToolConfig(model, undefined, address).contextWindow).toBe(8192);
  } finally { vi.unstubAllEnvs(); }
});
