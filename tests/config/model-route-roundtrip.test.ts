import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import { ClientCommandDispatcher, type ClientCommandContext } from '../../src/commands/client-dispatcher.js';
import { refreshModelChoices } from '../../src/config/model-choices.js';
import { modelSettingsPath } from '../../src/config/model-capability-data.js';
import { resetLocalRuntimeContextProbeCache } from '../../src/config/local-runtime-context.js';
import { rememberModelFacts, resetModelFacts } from '../../src/config/model-facts.js';
import { explainModelToolConfig, resetModelToolConfigData } from '../../src/config/model-tools.js';
import { refreshPublicCatalog } from '../../src/config/public-model-catalog.js';
import { runDetached } from '../../src/providers/session-llm-route.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const openai = 'https://api.openai.com/v1';
const router = 'https://openrouter.ai/api/v1';
const ollama = 'http://127.0.0.1:11434/v1';
const id = 'sunrise-unlisted';
let home: string;
beforeEach(() => {
  home = makeTmpDir('model-roundtrip-');
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
  vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'off');
  vi.stubEnv('CODEBUDDY_MAX_CONTEXT', undefined);
  resetLocalRuntimeContextProbeCache();
  resetModelFacts();
  resetModelToolConfigData();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelFacts();
  resetModelToolConfigData();
  await removeTmpDirAsync(home);
});

const windowOf = (agent: CodeBuddyAgent) => agent['contextManager'].getConfig().maxContextTokens;
function personal(model: string, provider: string) {
  fs.mkdirSync(path.dirname(modelSettingsPath()), { recursive: true });
  fs.writeFileSync(modelSettingsPath(), JSON.stringify([{ model, provider, contextWindow: 48000, maxOutputTokens: 3072 }]));
}

it('invalidates an already consulted model after refreshing only the public catalogue', async () => {
  expect(explainModelToolConfig(id, openai).config.contextWindow).toBe(32768);
  vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'on');
  vi.stubGlobal('fetch', async () => Response.json({ openai: { models: {
    [id]: { limit: { context: 352000, output: 44000 }, modalities: { input: ['text'], output: ['text'] } },
  } } }));
  expect(await refreshPublicCatalog({ force: true })).toBe('refreshed');
  expect(explainModelToolConfig(id, openai).config.contextWindow).toBe(352000);
});

it('resolves a detached startup at its actual service even when discovery is silent', async () => {
  personal(id, 'openai');
  vi.stubGlobal('fetch', async () => Response.json({ data: [{ id }] }));
  const agent = runDetached(() => new CodeBuddyAgent('fixture', openai, id));
  try {
    await agent.systemPromptReady;
    expect(windowOf(agent)).toBe(48000);
  } finally { agent.releaseInstanceResources(); }
});

it('uses the served Ollama window on the first request without a model switch', async () => {
  const model = 'sunrise-startup:14b';
  const sent: Request[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/api/show') {
      const { name } = await request.json();
      return Response.json({ model_info: { 'sun.context_length': name === model ? 262144 : 8192 } });
    }
    if (url.pathname === '/api/ps') return Response.json({ models: [{ name: model, context_length: 131072 }] });
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: model }] });
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    sent.push(request);
    return Response.json({ model, done: true, message: { role: 'assistant', content: 'ok' } });
  });
  const agent = runDetached(() => new CodeBuddyAgent('ollama', ollama, model));
  try {
    await agent.systemPromptReady;
    expect(windowOf(agent)).toBe(131072);
    expect(sent).toHaveLength(0);
    await agent.getClient().chat([{ role: 'user', content: 'hello' }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('http://127.0.0.1:11434/api/chat');
    expect(await sent[0]!.json()).toMatchObject({ model, options: { num_ctx: 131072 } });
  } finally { agent.releaseInstanceResources(); }
});

it('uses a serving gateway over a generic family in both directions', () => {
  const name = 'vendor/deepseek-sunrise';
  for (const contextWindow of [256000, 16384]) {
    const facts = { contextWindow, maxOutputTokens: 10000, supportsToolCalls: true, supportsVision: true };
    rememberModelFacts('openrouter', router, [{ id: name, facts }]);
    expect(explainModelToolConfig(name, router).config).toMatchObject(facts);
  }
});

const fixtures = [
  ['openai', openai, id, 320000, 56000],
  ['anthropic', 'https://api.anthropic.com/v1', id, 420000, 52000],
  ['gemini', 'https://generativelanguage.googleapis.com/v1beta', id, 640000, 48000],
  ['openrouter', router, 'vendor/deepseek-sunrise', 256000, 32000],
  ['ollama', ollama, 'sunrise:14b', 131072, 4096],
] as const;

it.each(fixtures)('%s menu → /model → actual request → personal settings', async (provider, baseURL, model, context, output) => {
  const sent: Request[] = [];
  const row = provider === 'anthropic' ? { id: model, max_input_tokens: context, max_tokens: output }
    : provider === 'openrouter' ? { id: model, context_length: context, top_provider: { max_completion_tokens: output } }
    : { id: model, context_window: context, max_completion_tokens: output };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.endsWith('/models')) return Response.json(provider === 'gemini'
      ? { models: [{ name: 'models/' + model, inputTokenLimit: context, outputTokenLimit: output, supportedGenerationMethods: ['generateContent'] },
        { name: 'models/not-a-chat', supportedGenerationMethods: ['predict'] }] }
      : { data: [row] });
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: model }] });
    if (url.pathname === '/api/show') return Response.json({ model_info: { 'sun.context_length': (await request.json()).name === model ? context : 8192 } });
    if (url.pathname === '/api/ps') return Response.json({ models: [] });
    sent.push(request);
    const message = { role: 'assistant', content: 'ok' };
    if (provider === 'ollama') return Response.json({ model, done: true, message });
    if (provider === 'anthropic') return Response.json({ id: 'm', type: 'message', model, role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    if (provider === 'gemini') return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
    return Response.json({ id: 'm', model, choices: [{ index: 0, message, finish_reason: 'stop' }] });
  });
  const agent = runDetached(() => new CodeBuddyAgent('fixture', baseURL, 'initial'));
  try {
    await agent.systemPromptReady;
    const { models } = await refreshModelChoices({ provider, baseURL, apiKey: 'fixture', model: 'initial' });
    expect(models).toContain(model);
    expect(models).not.toContain('not-a-chat');
    const ui = { agent, availableModels: models.map(model => ({ model })), clearInput: vi.fn(), setChatHistory: vi.fn() } as unknown as ClientCommandContext;
    for (const [window, max] of [[context, output], [48000, 3072]] as const) {
      if (window === 48000) personal(model, provider);
      expect(await ClientCommandDispatcher.dispatch('/model ' + model, ui)).toBe(true);
      expect(agent.getCurrentModel()).toBe(model);
      expect(windowOf(agent)).toBe(window);
      await agent.getClient().chat([{ role: 'user', content: 'hello' }]);
      const request = sent.pop()!;
      expect(request.url.startsWith(baseURL.replace(/\/v1$/, '') + '/')).toBe(true);
      expect(request.redirect).toBe('manual');
      const body = await request.json();
      if (provider === 'gemini') {
        expect(request.url).toContain('/' + model + ':generateContent');
        expect(body.generationConfig.maxOutputTokens).toBe(max);
      } else {
        expect(body.model).toBe(model);
        if (provider === 'ollama') expect(body.options).toMatchObject({ num_ctx: window, num_predict: max });
        else expect(body.max_tokens ?? body.max_completion_tokens).toBe(max);
      }
    }
  } finally { agent.releaseInstanceResources(); }
}, 30000);

it('takes newly learned limits into the next turn without another /model', async () => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input, init).url;
    if (url.endsWith('/models')) return Response.json({ data: [{ id }] });
    return Response.json({ id: 'm', model: id, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
  });
  const agent = runDetached(() => new CodeBuddyAgent('fixture', openai, id, 1));
  try {
    await agent.systemPromptReady;
    rememberModelFacts('openai', openai, [{ id, facts: { contextWindow: 369000 } }]);
    await agent.processUserMessage('Bonjour');
    expect(windowOf(agent)).toBe(369000);
  } finally { agent.releaseInstanceResources(); }
});

it('reports effective limits and preserves the raw announcement in the fleet inventory', async () => {
  const { buildModelInventory } = await import('../../src/fleet/model-inventory.js');
  personal(id, 'openai');
  vi.stubGlobal('fetch', async () => Response.json({ data: [{ id, context_window: 320000, max_completion_tokens: 56000 }] }));
  const snapshot = await buildModelInventory({ discoveryTarget: { provider: 'openai', baseURL: openai, apiKey: 'fixture' } });
  expect(snapshot.entries[0]).toMatchObject({
    contextWindow: 48000, maxOutputTokens: 3072,
    facts: { contextWindow: 320000, maxOutputTokens: 56000 },
  });
});
