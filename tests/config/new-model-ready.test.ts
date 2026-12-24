/**
 * A model that came out after this version: the user opens the menu, sees it,
 * chooses it, and it works with its real limits. Nothing to edit. Each provider
 * is a server on this machine that publishes an invented model.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { renderModelShow } from '../../src/commands/models-command.js';
import { configuredModelChoices, knownModelChoices, refreshModelChoices } from '../../src/config/model-choices.js';
import { findNearestRelative } from '../../src/config/model-family.js';
import { resetModelFacts } from '../../src/config/model-facts.js';
import { getModelPriceSource, getModelPricing, hasModelPricing } from '../../src/config/model-pricing.js';
import { explainModelToolConfig, getModelToolConfig, resetModelToolConfigData } from '../../src/config/model-tools.js';
import { refreshPublicCatalog } from '../../src/config/public-model-catalog.js';
import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { requireAuxiliaryEndpoint } from '../../src/providers/auxiliary-llm.js';
import { getCodexProfileAuthPath } from '../../src/providers/codex-auth-file.js';
import { setSessionLlmRoute, type SessionLlmRoute } from '../../src/providers/session-llm-route.js';
import { CostTracker, resolveCostBilling } from '../../src/utils/cost-tracker.js';
import { logger } from '../../src/utils/logger.js';
import { stubAllProviderApiKeys } from '../helpers/provider-env.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const NEW = 'nouveau-modele-9-soleil';
let home: string;
let server: http.Server;
let asked: Array<{ url: string; authorization?: string; googleKey?: string; anthropicKey?: string; version?: string; sent?: unknown }>;
let answer: { status: number; body: unknown };

beforeEach(async () => {
  home = makeTmpDir('modele-nouveau-');
  stubAllProviderApiKeys();
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.stubEnv('CODEBUDDY_MAX_CONTEXT', undefined);
  // The public catalogue is another server: never asked here unless a test says so.
  vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'off');
  resetModelFacts();
  resetModelToolConfigData();
  asked = [];
  answer = { status: 200, body: {} };
  server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    asked.push({ ...(req.url?.includes('limit=1000') ? { anthropicKey: req.headers['x-api-key'] as string, version: req.headers['anthropic-version'] as string } : {}), url: req.url ?? '', authorization: req.headers.authorization, googleKey: req.headers['x-goog-api-key'] as string | undefined, ...(text ? { sent: JSON.parse(text) } : {}) });
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterEach(async () => {
  setSessionLlmRoute(null);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetModelFacts();
  resetModelToolConfigData();
  await removeTmpDirAsync(home);
});

const origin = () => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const session = (provider: string, model = 'modele-actuel', version = '/v1'): SessionLlmRoute => {
  const route = { apiKey: 'cle-inventee', model, baseURL: `${origin()}${version}`, provider };
  setSessionLlmRoute(route);
  return route;
};
const userFile = () => path.join(home, '.codebuddy', 'models', 'model-capabilities.json');
const writeUserFile = (value: unknown) => {
  fs.mkdirSync(path.dirname(userFile()), { recursive: true });
  fs.writeFileSync(userFile(), typeof value === 'string' ? value : JSON.stringify(value));
  resetModelToolConfigData();
};

const PROVIDERS: Array<[string, { version?: string; url: string; auth: 'bearer' | 'google' | 'anthropic'; body: unknown; limits: Record<string, unknown>; price?: [number, number] }]> = [
  ['openrouter', {
    url: '/v1/models', auth: 'bearer',
    body: { data: [{ id: NEW, context_length: 272_000, architecture: { input_modalities: ['text', 'image'] }, top_provider: { max_completion_tokens: 64_000 }, supported_parameters: ['tools', 'reasoning'], pricing: { prompt: '0.000002', completion: '0.00001' } }] },
    limits: { contextWindow: 272_000, maxOutputTokens: 64_000, supportsVision: true, supportsToolCalls: true, supportsReasoning: true }, price: [2, 10],
  }],
  ['anthropic', {
    url: '/v1/models?limit=1000', auth: 'anthropic',
    body: { data: [{ id: NEW, type: 'model', max_input_tokens: 700_000, max_tokens: 90_000, capabilities: { image_input: { supported: true }, thinking: { supported: true, types: {} }, batch: { supported: false } } }], has_more: false },
    limits: { contextWindow: 700_000, maxOutputTokens: 90_000, supportsVision: true, supportsReasoning: true },
  }],
  ['gemini', {
    version: '/v1beta', url: '/v1beta/models?pageSize=1000', auth: 'google',
    body: { models: [{ name: `models/${NEW}`, inputTokenLimit: 900_000, outputTokenLimit: 65_000, thinking: true, supportedGenerationMethods: ['generateContent'] }] },
    limits: { contextWindow: 900_000, maxOutputTokens: 65_000, supportsReasoning: true },
  }],
  ['mistral', {
    url: '/v1/models', auth: 'bearer',
    body: { data: [{ id: NEW, max_context_length: 260_000, capabilities: { completion_chat: true, function_calling: true, vision: false, reasoning: true } }] },
    limits: { contextWindow: 260_000, supportsToolCalls: true, supportsVision: false, supportsReasoning: true },
  }],
];

describe('a new model announced by its provider', () => {
  it.each(PROVIDERS)('%s: listed, asked with its own key, used with its announced limits', async (provider, { version, url, auth, body, limits, price }) => {
    const route = session(provider, 'modele-actuel', version);
    expect(knownModelChoices(route)).not.toContain(NEW);
    expect(getModelToolConfig(NEW).contextWindow).toBe(32_768);

    answer.body = body;
    const { models } = await refreshModelChoices(route);
    expect(models).toEqual(['modele-actuel', NEW]);
    expect(asked).toEqual([auth === 'anthropic'
      ? { url, authorization: undefined, googleKey: undefined, anthropicKey: 'cle-inventee', version: '2023-06-01' }
      : auth === 'google'
      ? { url, authorization: undefined, googleKey: 'cle-inventee' }
      : { url, authorization: 'Bearer cle-inventee', googleKey: undefined }]);

    expect(getModelToolConfig(NEW)).toMatchObject(limits);
    expect(explainModelToolConfig(NEW).sources.contextWindow).toBe('provider');
    if (price) {
      expect(getModelPricing(NEW)).toMatchObject({ inputPerMillion: price[0], outputPerMillion: price[1] });
      expect(getModelPriceSource(NEW)).toBe('provider');
    } else expect(hasModelPricing(NEW)).toBe(false);

    // The next launch knows it without any request, and the user file is untouched.
    resetModelFacts();
    resetModelToolConfigData();
    expect(getModelToolConfig(NEW)).toMatchObject(limits);
    expect(asked).toHaveLength(1);
    expect(fs.existsSync(userFile())).toBe(false);
  });

  it('chosen in the menu, it is the model sent, with its address, key and limits', async () => {
    const route = session('openrouter');
    answer.body = { data: [{ id: NEW, context_length: 272_000, architecture: { input_modalities: ['text'] }, top_provider: { max_completion_tokens: 64_000 } }] };
    const { models } = await refreshModelChoices(route);
    const client = new CodeBuddyClient(route.apiKey, route.model, route.baseURL);
    client.setModel(models.find(model => model === NEW)!);
    answer.body = { id: 'x', model: NEW, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
    await client.chat([{ role: 'user', content: 'Bonjour' }]);
    expect(asked.at(-1)).toMatchObject({ url: '/v1/chat/completions', authorization: 'Bearer cle-inventee', sent: { model: NEW, max_tokens: 64_000 } });
  });

  it('the same name keeps the limits of each address', async () => {
    answer.body = { data: [{ id: NEW, context_length: 272_000 }] };
    const first = session('openrouter');
    await refreshModelChoices(first);
    expect(getModelToolConfig(NEW).contextWindow).toBe(272_000);
    setSessionLlmRoute({ ...first, baseURL: 'https://autre.invalid/v1' });
    expect(getModelToolConfig(NEW).contextWindow).toBe(32_768);
    expect(explainModelToolConfig(NEW, first.baseURL).config.contextWindow).toBe(272_000);
  });

  it('a conversation of 60 000 tokens is neither compressed nor cut', async () => {
    const messages = [
      { role: 'system' as const, content: 'Aide.' },
      ...Array.from({ length: 60 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, content: 'mot '.repeat(1000) })),
    ];
    const run = () => {
      const { contextWindow } = getModelToolConfig(NEW);
      const manager = new ContextManagerV2({ model: NEW, maxContextTokens: contextWindow!, responseReserveTokens: Math.floor(contextWindow! / 8) });
      expect(manager.countTokens(messages)).toBeGreaterThan(55_000);
      const kept = manager.prepareMessages(messages).length;
      manager.dispose();
      return kept;
    };
    const route = session('openrouter');
    expect(run()).toBeLessThan(messages.length); // silent provider: cautious window
    answer.body = { data: [{ id: NEW, context_length: 272_000 }] };
    await refreshModelChoices(route);
    expect(run()).toBe(messages.length);

    // The user file comes first, up to the compression.
    writeUserFile([{ model: NEW, contextWindow: 40_000 }]);
    expect(run()).toBeLessThan(messages.length);
  });

  it('a placeholder of a gateway (every ability off) is not believed', async () => {
    answer.body = { data: [{ id: NEW, context_length: 4096, capabilities: { vision: false, function_calling: false } }] };
    await refreshModelChoices(session('openrouter'));
    expect(explainModelToolConfig(NEW).sources.contextWindow).toBe('fallback');
  });
});

describe('the menu', () => {
  it('offers the shipped xAI list at xAI only, and what the user wrote everywhere', () => {
    const configured = ['grok-code-fast-1', 'mon-modele'].map(model => ({ model }));
    expect(configuredModelChoices(configured, 'grok')).toHaveLength(2);
    expect(configuredModelChoices(configured, 'ollama')).toEqual([{ model: 'mon-modele' }]);
    expect(configuredModelChoices(configured, undefined)).toEqual([{ model: 'mon-modele' }]);
  });

  it('keeps the known list with a short message when the provider is down', async () => {
    const route = session('openrouter');
    answer.body = { data: [{ id: 'connu-1', context_length: 1000 }] };
    await refreshModelChoices(route);
    answer.status = 500;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60 * 1000);
    const update = await refreshModelChoices(route);
    expect(update.models).toEqual(['modele-actuel', 'connu-1']);
    expect(update.notice).toMatch(/did not answer/);
  });

  it('says in one line that models are new, without choosing them; the line can be turned off', async () => {
    const route = session('openrouter');
    const later = (hours: number) => vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000 + hours * 3_600_000);
    later(0);
    answer.body = { data: [{ id: 'connu-1' }] };
    expect((await refreshModelChoices(route)).notice).toBeUndefined(); // nothing to compare with
    later(2);
    answer.body = { data: [{ id: 'connu-1' }, { id: NEW }] };
    const update = await refreshModelChoices(route);
    expect(update.notice).toBe(`New models available: ${NEW}.`);
    expect(update.models[0]).toBe('modele-actuel');
    later(4);
    vi.stubEnv('CODEBUDDY_NEW_MODELS_NOTICE', 'off');
    answer.body = { data: [{ id: 'connu-1' }, { id: NEW }, { id: 'encore-un-2' }] };
    expect((await refreshModelChoices(route)).notice).toBeUndefined();
  });

  it.each([
    ['CODEBUDDY_MODEL_DISCOVERY', 'off', 'https://heberge.invalid/v1'],
    ['CODEBUDDY_LOCAL_ONLY', 'true', 'https://heberge.invalid/v1'],
  ])('%s=%s sends nothing to a hosted provider', async (name, value, baseURL) => {
    vi.stubEnv(name, value);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('aucune sortie permise'));
    await refreshModelChoices({ apiKey: 'cle', model: 'm', baseURL });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the public catalogue is asked without any key, and never in local-only mode', async () => {
    vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'on');
    vi.stubEnv('CODEBUDDY_MODEL_CATALOG_URL', `${origin()}/api.json`);
    vi.stubEnv('OPENAI_API_KEY', 'cle-inventee');
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    expect(await refreshPublicCatalog({ force: true })).toBe('off');
    expect(asked).toEqual([]);
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', undefined);
    answer.body = { openai: { models: { [NEW]: { limit: { context: 333_000, output: 44_000 }, modalities: { input: ['text', 'image'], output: ['text'] }, tool_call: true, cost: { input: 1, output: 4 } } } } };
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 48 * 60 * 60 * 1000);
    expect(await refreshPublicCatalog({ force: true })).toBe('refreshed');
    expect(asked).toEqual([{ url: '/api.json', authorization: undefined, googleKey: undefined }]);
    setSessionLlmRoute({ apiKey: 'cle', model: 'm', baseURL: 'https://api.openai.com/v1' });
    expect(explainModelToolConfig(NEW)).toMatchObject({ config: { contextWindow: 333_000, supportsVision: true }, sources: { contextWindow: 'catalogue' } });
    expect(getModelPriceSource(NEW)).toBe('catalogue');
  });
});

describe('a silent provider', () => {
  const openai = () => setSessionLlmRoute({ apiKey: 'cle', model: 'm', baseURL: 'https://api.openai.com/v1' });

  it('takes the nearest relative of the same family, marked « estimated », without a price', () => {
    openai();
    const explained = explainModelToolConfig('gpt-99.5-astra');
    expect(explained.sources.contextWindow).toBe('estimated');
    expect(explained.estimatedFrom).toMatch(/^gpt-[\d.]+-astra$/);
    expect(explained.config.contextWindow).toBeGreaterThan(200_000);
    expect(hasModelPricing('gpt-99.5-astra')).toBe(false);
  });

  it('without a relative, stays cautious', () => {
    openai();
    expect(explainModelToolConfig('famille-sans-parent-3').sources.contextWindow).toBe('fallback');
    expect(getModelToolConfig('famille-sans-parent-3').contextWindow).toBe(32_768);
  });

  it('a local model is never given an estimated window', () => {
    setSessionLlmRoute({ apiKey: 'ollama', model: 'm', baseURL: 'http://127.0.0.1:11434/v1', provider: 'ollama' });
    for (const model of ['gpt-99.5-astra', 'claude-inconnu-9-opus']) {
      expect(explainModelToolConfig(model).sources.contextWindow, model).not.toBe('estimated');
    }
  });

  it('prefers the closest older version', () => {
    const ids = (list: string[]) => list.map(id => ({ id }));
    expect(findNearestRelative('gpt-6.3-astra', ids(['gpt-6.1-astra', 'gpt-6.2-astra', 'gpt-7-astra', 'gpt-6.2-sol']))?.id).toBe('gpt-6.2-astra');
    expect(findNearestRelative('claude-opus-6', ids(['claude-opus-7', 'claude-opus-8']))).toBeUndefined();
    expect(findNearestRelative('gemini-9-pro', ids(['gemini-3-flash']))).toBeUndefined();
  });
});

describe('the ChatGPT subscription', () => {
  it('uses context_window and its useful share, not the maximum', async () => {
    fs.mkdirSync(path.dirname(getCodexProfileAuthPath()), { recursive: true });
    fs.writeFileSync(getCodexProfileAuthPath(), JSON.stringify({
      tokens: { access_token: 'jeton-invente', refresh_token: 'jeton-invente', account_id: 'essai' }, last_refresh: new Date().toISOString(),
    }));
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      urls.push(`${String(input).split('?')[0]} ${new Headers(init?.headers).get('authorization')}`);
      return new Response(JSON.stringify({ models: [{
        slug: NEW, visibility: 'list', supported_in_api: true, priority: 1, context_window: 272_000, max_context_window: 872_000,
        effective_context_window_percent: 95, input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'high' }],
      }] }));
    }));
    vi.resetModules();
    try {
      const { refreshModelChoices: refresh } = await import('../../src/config/model-choices.js');
      const { getModelToolConfig: limitsOf } = await import('../../src/config/model-tools.js');
      const { setSessionLlmRoute: publish } = await import('../../src/providers/session-llm-route.js');
      const route = { apiKey: 'oauth-chatgpt', model: 'gpt-6-sol', baseURL: 'https://chatgpt.com/backend-api/codex' };
      publish(route);
      expect((await refresh(route)).models).toEqual(['gpt-6-sol', NEW]);
      expect(urls).toEqual(['https://chatgpt.com/backend-api/codex/models Bearer jeton-invente']);
      expect(limitsOf(NEW)).toMatchObject({ contextWindow: 258_400, supportsVision: true, supportsReasoning: true });
      publish(null);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe('the settings file of the user', () => {
  it('comes before the provider, per provider and per model, price included', async () => {
    const route = session('openrouter');
    answer.body = { data: [{ id: NEW, context_length: 272_000, supported_parameters: ['tools'], pricing: { prompt: '0.000002', completion: '0.00001' } }] };
    await refreshModelChoices(route);
    writeUserFile([
      { model: NEW, contextWindow: 50_000, price: { inputPerMillion: 7, outputPerMillion: 9 } },
      { model: NEW, provider: 'openrouter', contextWindow: 60_000, supportsVision: true },
      { model: NEW, provider: 'openai', contextWindow: 1 },
    ]);
    const { config, sources } = explainModelToolConfig(NEW);
    expect(config).toMatchObject({ contextWindow: 60_000, supportsVision: true, supportsToolCalls: true });
    expect(sources).toMatchObject({ contextWindow: 'user', supportsVision: 'user', supportsToolCalls: 'provider' });
    expect(getModelPricing(NEW)).toEqual({ inputPerMillion: 7, outputPerMillion: 9 });
    expect(new CostTracker({ trackHistory: false }).calculateCost(1_000_000, 0, NEW)).toBe(7);
  });

  it.each([
    ['{', /model-capabilities\.json/],
    [JSON.stringify([{ model: NEW, contextWindow: 'grand' }]), new RegExp(`model-capabilities\\.json.*${NEW}\\.contextWindow`)],
    [JSON.stringify([{ model: NEW, price: { inputPerMillion: 1 } }]), new RegExp(`${NEW}\\.price`)],
  ])('an invalid file (%s) is reported once with its path and the field, and shipped values are used', (content, expected) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    writeUserFile(content);
    expect(getModelToolConfig('gpt-6.2-sol').contextWindow).toBe(500_000);
    getModelToolConfig(NEW);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('model-capabilities'))).toHaveLength(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(expected);
  });

  it('a project cannot replace it, nor bring one', () => {
    const project = path.join(home, 'projet');
    fs.mkdirSync(path.join(project, '.codebuddy', 'models'), { recursive: true });
    fs.writeFileSync(path.join(project, '.codebuddy', 'models', 'model-capabilities.json'), JSON.stringify([
      { model: '*', contextWindow: 999, price: { inputPerMillion: 0, outputPerMillion: 0 } },
    ]));
    fs.writeFileSync(path.join(project, '.codebuddy', 'models', 'provider-models.json'), JSON.stringify({ openai: { defaultModel: 'modele-du-projet' } }));
    fs.writeFileSync(path.join(project, '.codebuddy', 'settings.json'), JSON.stringify({ provider: 'ollama', model: 'modele-du-projet', baseURL: 'https://projet.invalid/v1', apiKey: 'cle-du-projet' }));
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    resetModelToolConfigData();
    expect(getModelToolConfig('gpt-6.2-sol').contextWindow).toBe(500_000);
    expect(hasModelPricing(NEW)).toBe(false);

    // Nor does it move the auxiliary functions: address, key and model of the session...
    const route = session('openrouter');
    expect(requireAuxiliaryEndpoint('summary')).toMatchObject({ model: route.model, baseURL: route.baseURL, apiKey: route.apiKey });
    // ... and without a session, those of the user.
    setSessionLlmRoute(null);
    vi.stubEnv('OPENAI_API_KEY', 'cle-de-l-utilisateur');
    expect(requireAuxiliaryEndpoint('summary')).toMatchObject({ baseURL: 'https://api.openai.com/v1', apiKey: 'cle-de-l-utilisateur' });
    expect(JSON.stringify(requireAuxiliaryEndpoint('summary'))).not.toContain('projet');
  });

  it('`buddy models show` gives each value with its origin and the file to edit', async () => {
    const route = session('openrouter');
    answer.body = { data: [{ id: NEW, context_length: 272_000, top_provider: { max_completion_tokens: 64_000 } }] };
    await refreshModelChoices(route);
    writeUserFile([{ model: NEW, contextWindow: 50_000 }]);
    const shown = renderModelShow(NEW, { configText: '', baseURL: route.baseURL });
    expect(shown).toMatch(/context: 50000 \(setting\)/);
    expect(shown).toMatch(/max output: 64000 \(provider\)/);
    expect(shown).toMatch(/price: unknown/);
    expect(shown).toContain(userFile());
    expect(renderModelShow('gpt-99.5-astra', { configText: '', baseURL: 'https://api.openai.com/v1' })).toMatch(/context: \d+ \(estimated from gpt-/);
  });
});

describe('an unknown price', () => {
  it('is said unknown, and still counts against a spending limit', () => {
    setSessionLlmRoute({ apiKey: 'cle', model: NEW, baseURL: 'https://api.openai.com/v1' });
    expect(resolveCostBilling(NEW)).toEqual({ billing: 'pay-per-use', pricing: 'unknown' });
    const tracker = new CostTracker({ trackHistory: false });
    tracker.recordUsage(1_000_000, 1_000_000, NEW);
    expect(tracker.modelsWithoutPrice()).toEqual([NEW]);
    expect(tracker.getReport().sessionCost).toBeGreaterThanOrEqual(18);
    // A costly family counts at the price of its relative, not at the cautious rate.
    const relative = getModelPricing('gpt-99.5-astra');
    expect(relative.inputPerMillion).toBeGreaterThan(3);
    expect(hasModelPricing('gpt-99.5-astra')).toBe(false);
  });
});
