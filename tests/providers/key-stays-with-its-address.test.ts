/**
 * Auxiliary functions × (session, key, address, local-only mode).
 *
 * Every function really calls the network layer. No request leaves the machine:
 * each one is answered by a server of this test, which records where it was going,
 * with which key and for which model.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSessionLlmRoute, setSessionLlmRoute } from '../../src/providers/session-llm-route.js';
import { stubAllProviderApiKeys } from '../helpers/provider-env.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';
import { onWindows } from '../helpers/slow-powershell.js';

interface Sent { address: string; key: string; model?: string }
const SESSION = { apiKey: 'cle-session', model: 'gpt-4o', baseURL: 'https://session.invalid/v1', provider: 'openrouter' };
const OTHER = 'https://autre.invalid/v1';
/** Keys of services the user is not using now: they must never leave. */
const FOREIGN = { OPENAI_API_KEY: 'cle-openai', GROK_API_KEY: 'cle-grok', GEMINI_API_KEY: 'cle-gemini', OLLAMA_API_KEY: 'cle-ollama' };

let sent: Sent[];
let dir: string;
let server: http.Server;
const table: Array<Record<string, string>> = [];

beforeEach(async () => {
  dir = makeTmpDir('cle-adresse-');
  sent = [];
  server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) as { model?: string; stream?: boolean } : {};
    const address = String(req.headers['x-address']);
    const auth = String(req.headers.authorization ?? req.headers['x-goog-api-key'] ?? req.headers['x-api-key'] ?? '');
    sent.push({ address, key: auth.replace(/^Bearer /, ''), ...(body.model ? { model: body.model } : {}) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'x', model: body.model, data: [], candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const real = globalThis.fetch;
  const port = (server.address() as { port: number }).port;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    headers.set('x-address', new URL(request.url).host);
    const body = request.method === 'GET' ? undefined : await request.text();
    return real(`http://127.0.0.1:${port}/`, { method: request.method, headers, body });
  });
  stubAllProviderApiKeys();
  for (const name of ['GROK_MODEL', 'GROK_BASE_URL', 'OPENAI_BASE_URL', 'CODEBUDDY_LOCAL_ONLY', 'CODEBUDDY_PROVIDER', 'CODEBUDDY_PROVIDER_FALLBACK']) vi.stubEnv(name, undefined);
  vi.stubEnv('CODEBUDDY_HOME', dir);
  for (const [name, value] of Object.entries(FOREIGN)) vi.stubEnv(name, value);
  fs.writeFileSync(path.join(dir, 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  fs.writeFileSync(path.join(dir, 'a.mp4'), 'video');
});
afterEach(async () => {
  setSessionLlmRoute(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await removeTmpDirAsync(dir);
});
afterAll(() => {
  if (process.env.ESSAI_TABLEAU) fs.writeFileSync(process.env.ESSAI_TABLEAU, JSON.stringify(table, null, 1));
});

type Any = Record<string, (...args: unknown[]) => unknown>;
const inside = (value: unknown) => value as Any;
const hello = [{ role: 'user' as const, content: 'Bonjour' }];

/** Name, start of its settings, `true` when it follows the session, and a real call. */
const FUNCTIONS: Array<[string, string, boolean, () => Promise<unknown>]> = [
  ['the reason tool', 'CODEBUDDY_AUXILIARY_REASONING', true, async () => {
    const { ReasoningTool } = await import('../../src/tools/reasoning-tool.js');
    return new ReasoningTool().execute({ problem: 'Two and two?', mode: 'shallow' });
  }],
  ['/think', 'CODEBUDDY_AUXILIARY_REASONING', true, async () => {
    const { handleThink } = await import('../../src/commands/handlers/think-handlers.js');
    return handleThink(['two', 'and', 'two']);
  }],
  ['spawn_subagent', 'CODEBUDDY_AUXILIARY_SUBAGENT', true, async () => {
    const { SpawnSubagentExecuteTool } = await import('../../src/tools/registry/advanced-tools.js');
    return new SpawnSubagentExecuteTool().execute({ type: 'explorer', task: 'Look.' });
  }],
  ['spawn_parallel_agents', 'CODEBUDDY_AUXILIARY_SUBAGENT', true, async () => {
    const { ParallelAgentTool } = await import('../../src/tools/registry/parallel-tools.js');
    return new ParallelAgentTool().execute({ tasks: [{ type: 'explorer', task: 'Look.' }] });
  }],
  ['/agents', 'CODEBUDDY_AUXILIARY_AGENTS', true, async () => {
    const { _resolveAgentsCredentials } = await import('../../src/commands/handlers/agents-handler.js');
    const { getMultiAgentSystem } = await import('../../src/agent/multi-agent/multi-agent-system.js');
    const found = _resolveAgentsCredentials() as { error: string } | { apiKey: string; baseURL: string; model?: string };
    if ('error' in found) throw new Error(found.error);
    const system = getMultiAgentSystem(found.apiKey, found.baseURL, undefined, found.model);
    return ((system as unknown as { orchestrator: { client: Any } }).orchestrator.client).chat!(hello);
  }],
  ['the OCR of an image', 'CODEBUDDY_AUXILIARY_VISION', true, async () => {
    const { OCRTool } = await import('../../src/tools/ocr-tool.js');
    return new OCRTool({
      platform: 'linux',
      execSync: (() => { throw new Error('absent'); }) as never,
      loadTesseractJs: async () => { throw new Error('absent'); },
    }).extractText(path.join(dir, 'a.png'));
  }],
  ['the video analysis', 'CODEBUDDY_VIDEO_ANALYSIS', true, async () => {
    const { analyzeVideoWithModel } = await import('../../src/tools/video-analysis-tool.js');
    return analyzeVideoWithModel({ videoUrl: path.join(dir, 'a.mp4'), question: 'Quoi ?' }, { rootDir: dir });
  }],
  ['the description of a frame', 'CODEBUDDY_VISION', false, async () => {
    const { describeFrame } = await import('../../src/tools/video/describe-frame.js');
    return describeFrame(path.join(dir, 'a.png'));
  }],
  ['the cloud video', 'CODEBUDDY_VIDEO_CLOUD', false, async () => {
    const { understandVideoCloud } = await import('../../src/tools/video/cloud-understand.js');
    return understandVideoCloud(path.join(dir, 'a.mp4'), 'Quoi ?');
  }],
  ['the image generation', 'CODEBUDDY_IMAGE', false, async () => {
    const { generateImage } = await import('../../src/tools/media-generation-tool.js');
    return generateImage({ prompt: 'Une pomme' } as never, { rootDir: dir });
  }],
  ['the video generation', 'CODEBUDDY_VIDEO', false, async () => {
    vi.stubEnv('XAI_API_KEY', 'cle-xai');
    const { generateVideo } = await import('../../src/tools/media-generation-tool.js');
    return generateVideo({ prompt: 'Une pomme' } as never, { rootDir: dir });
  }],
  ['the JSON-RPC server', 'CODEBUDDY_AUXILIARY_JSON_RPC', true, async () => {
    const { JsonRpcServer } = await import('../../src/integrations/json-rpc/server.js');
    return inside(new JsonRpcServer()).handleAiComplete!({ prompt: 'Bonjour' });
  }],
  ['the LSP server', 'CODEBUDDY_AUXILIARY_LSP', true, async () => {
    const { createLspClient } = await import('../../src/lsp/create-client.js');
    return createLspClient({}).chat(hello);
  }],
  ['the A2A task', 'CODEBUDDY_AUXILIARY_A2A', true, async () => {
    const { resolveA2AProviderCredentials } = await import('../../src/protocols/a2a/codebuddy-executor.js');
    const { CodeBuddyClient } = await import('../../src/codebuddy/client.js');
    const found = resolveA2AProviderCredentials();
    if (!found.ok) throw new Error(found.error);
    return new CodeBuddyClient(found.apiKey, found.model, found.baseURL, { enableFallbacks: false }).chat(hello);
  }],
  ['the task judge', 'CODEBUDDY_AUXILIARY_GOAL_JUDGE', true, async () => {
    const { createColabGoalJudge } = await import('../../src/daemon/colab-goal.js');
    return createColabGoalJudge()({ title: 'a', description: 'b' } as never, { output: 'fait', summary: '' } as never, { tier: 'escalation', model: 'grok-code-fast-1' } as never);
  }],
  ['the code review', 'CODEBUDDY_AUXILIARY_CODE_REVIEW', true, async () => {
    const { CodeReviewTool } = await import('../../src/tools/code-review.js');
    return (inside(new CodeReviewTool()).ensureClient!() as Any).chat!(hello);
  }],
  ['the SDK', 'CODEBUDDY_AUXILIARY_SDK', true, async () => {
    const { AgentSDK } = await import('../../src/sdk/agent-sdk.js');
    return (await inside(new AgentSDK({} as never)).getClient!() as Any).chat!(hello);
  }],
  ['a scheduled job', 'CODEBUDDY_AUXILIARY_CRON', true, async () => {
    const { findCronEndpoint } = await import('../../src/daemon/cron-endpoint.js');
    const { CodeBuddyClient } = await import('../../src/codebuddy/client.js');
    const found = findCronEndpoint()!;
    return new CodeBuddyClient(found.apiKey, found.model, found.baseURL, { enableFallbacks: false }).chat(hello);
  }],
  ['the semantic review', 'CODEBUDDY_AUXILIARY_SEMANTIC_REVIEW', true, async () => {
    const { createAuxiliaryCodeBuddyClient, resolveRuntimeAuxiliaryProvider } = await import('../../src/providers/auxiliary-provider.js');
    return createAuxiliaryCodeBuddyClient(resolveRuntimeAuxiliaryProvider({ task: 'semantic_review' })!).chat(hello);
  }],
];

/** Runs the function, and gives what left the machine. A refusal is a normal answer. */
async function run(name: string, situation: string, call: () => Promise<unknown>): Promise<Sent[]> {
  let ended = false;
  void Promise.resolve().then(call).catch(() => undefined).finally(() => { ended = true; });
  // A video generation keeps asking for its result: a few seconds after its first request are enough.
  for (let after = 0; !ended && after < 3_000; after += sent.length ? 20 : 0) await new Promise(resolve => setTimeout(resolve, 20));
  table.push({ fonction: name, situation, envoyé: [...new Set(sent.map(s => `${s.address} · ${s.key || 'sans clé'}`))].join(' ; ') || 'rien' });
  return sent;
}
const setUp = (prefix: string, settings: Record<string, string>) => {
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(`${prefix}_${name}`, value);
};

describe.each(FUNCTIONS)('%s', (name, prefix, followsSession, call) => {
  if (followsSession) it('uses the address, the key and the model of the session, together', async () => {
    setSessionLlmRoute(SESSION);
    const calls = await run(name, 'session', call);
    expect(calls.length).toBeGreaterThan(0);
    for (const one of calls) expect(one).toEqual({ address: 'session.invalid', key: SESSION.apiKey, model: SESSION.model });
  });

  it('sends nothing to an address without a key of its own', async () => {
    setSessionLlmRoute(SESSION);
    setUp(prefix, { BASE_URL: OTHER, MODEL: 'modele-image' });
    expect(await run(name, 'adresse sans clé', call)).toEqual([]);
  });

  it('sends the key written next to the address', async () => {
    setSessionLlmRoute(SESSION);
    setUp(prefix, { BASE_URL: OTHER, API_KEY: 'cle-autre', MODEL: 'modele-image' });
    const calls = await run(name, 'adresse avec clé', call);
    expect(calls.length).toBeGreaterThan(0);
    for (const one of calls) expect(one).toMatchObject({ address: 'autre.invalid', key: 'cle-autre' });
  });

  it('sends nothing outside this computer in local-only mode', async () => {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    setSessionLlmRoute({ ...SESSION, provider: 'ollama' });
    // Functions with their own server: an Ollama of the network.
    vi.stubEnv('OLLAMA_HOST', 'https://distant.invalid');
    expect(await run(name, 'local seul, session distante', call)).toEqual([]);
    setUp(prefix, { BASE_URL: 'http://boite.local:11434/v1', API_KEY: 'cle-autre', MODEL: 'modele-image' });
    expect(await run(name, 'local seul, adresse .local', call)).toEqual([]);
  });
});

describe('a provider named next to another address', () => {
  it('does not lend its key', async () => {
    const { resolveAuxiliaryLlm } = await import('../../src/providers/auxiliary-llm.js');
    const env = { OPENAI_API_KEY: 'cle-openai', CODEBUDDY_AUXILIARY_PROVIDER: 'openai', CODEBUDDY_AUXILIARY_BASE_URL: OTHER };
    expect(resolveAuxiliaryLlm({ role: 'reasoning', env })).toMatchObject({ status: 'blocked' });
    expect(resolveAuxiliaryLlm({ role: 'reasoning', env: { ...env, CODEBUDDY_AUXILIARY_API_KEY: 'cle-autre' } }))
      .toMatchObject({ status: 'resolved', provider: { apiKey: 'cle-autre', baseURL: OTHER, provider: 'openai' } });
  });

  it('a key alone goes nowhere: its address is missing', async () => {
    setSessionLlmRoute(SESSION);
    vi.stubEnv('CODEBUDDY_VIDEO_ANALYSIS_API_KEY', 'cle-video');
    const { resolveVideoAnalysisConfig } = await import('../../src/tools/video-analysis-tool.js');
    expect(() => resolveVideoAnalysisConfig(process.env)).toThrow('CODEBUDDY_VIDEO_ANALYSIS_BASE_URL');
  });

  it('a video is not sent to a provider with another protocol', async () => {
    const { resolveVideoAnalysisConfig } = await import('../../src/tools/video-analysis-tool.js');
    const session = { apiKey: 'k', model: 'claude-sonnet-5-5', baseURL: 'https://api.anthropic.com/v1' };
    expect(() => resolveVideoAnalysisConfig({}, session)).toThrow('does not read videos');
  });

  it('a fallback chain keeps each key at its own address', async () => {
    const { resolveDeclaredFallbackProviders } = await import('../../src/providers/provider-failover-policy.js');
    const env = { OPENAI_API_KEY: 'cle-openai', CODEBUDDY_FALLBACK_CHAIN: `openai:m@${OTHER}>ollama:m@http://127.0.0.1:11435` };
    const chain = resolveDeclaredFallbackProviders({ env, hasChatGptOAuth: false });
    expect(chain.map(item => item.baseURL)).toEqual(['http://127.0.0.1:11435/v1']);
  });
});

describe('the server', () => {
  it('never pairs the xAI key with another provider', async () => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
    vi.stubEnv('CODEBUDDY_PROVIDER', 'openai');
    const { resolveServerAgentConfig } = await import('../../src/server/agent-adapter.js');
    expect(resolveServerAgentConfig()).toMatchObject({ apiKey: '', baseURL: 'https://api.openai.com/v1' });
  });
});

describe('a surface that takes an xAI key', () => {
  it.each([
    ['the LSP server', async (apiKey: string) => (await import('../../src/lsp/create-client.js')).createLspClient({ apiKey }).chat(hello)],
    ['the JSON-RPC server', async (apiKey: string) => inside(new (await import('../../src/integrations/json-rpc/server.js')).JsonRpcServer({ apiKey })).handleAiComplete!({ prompt: 'Bonjour' })],
  ])('%s sends it to xAI, not to the server of GROK_BASE_URL', async (_name, call) => {
    vi.stubEnv('GROK_BASE_URL', 'http://127.0.0.1:9/v1');
    setSessionLlmRoute(SESSION);
    await call('cle-editeur');
    expect(sent).toEqual([expect.objectContaining({ address: 'api.x.ai', key: 'cle-editeur' })]);
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    await expect(call('cle-editeur')).rejects.toThrow('Local-only mode');
  });

  it('the X search does not send the key of XAI_API_KEY to GROK_BASE_URL', async () => {
    vi.stubEnv('XAI_API_KEY', 'cle-xai');
    vi.stubEnv('GROK_BASE_URL', OTHER);
    const { executeXSearch } = await import('../../src/tools/x-search-tool.js');
    await executeXSearch({ query: 'a' } as never).catch(() => undefined);
    expect(new Set(sent.map(one => `${one.address} ${one.key}`))).toEqual(new Set(['api.x.ai cle-xai']));
  });

  it('JSON-RPC answers with the model of the request', async () => {
    setSessionLlmRoute(SESSION);
    const { JsonRpcServer } = await import('../../src/integrations/json-rpc/server.js');
    await inside(new JsonRpcServer()).handleAiComplete!({ prompt: 'Bonjour', options: { model: 'modele-demande' } });
    expect(sent[0]).toMatchObject({ address: 'session.invalid', model: 'modele-demande' });
  });
});

describe('a local server without the default model', () => {
  it('answers with a model that is installed there, never instead of a chosen one', async () => {
    const { refreshModelChoices } = await import('../../src/config/model-choices.js');
    const { detectConfiguredProvider } = await import('../../src/utils/configured-provider.js');
    for (const name of Object.keys(FOREIGN)) vi.stubEnv(name, undefined);
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
    vi.stubGlobal('fetch', async () => Response.json({ models: [{ name: 'mon-modele:7b' }], data: [{ id: 'mon-modele:7b' }] }));
    expect(detectConfiguredProvider()?.defaultModel).toBe('qwen3:8b');
    await refreshModelChoices({ apiKey: 'ollama', model: 'x', baseURL: 'http://127.0.0.1:9/v1', provider: 'ollama' });
    expect(detectConfiguredProvider()?.defaultModel).toBe('mon-modele:7b');
    vi.stubEnv('OLLAMA_MODEL', 'mon-choix');
    expect(detectConfiguredProvider()?.defaultModel).toBe('mon-choix');
  });
});

describe('local-only mode', () => {
  it.each([
    ['ollama', 'https://distant.invalid/v1', false],
    ['custom', 'http://boite.local:11434/v1', false],
    ['ollama', `http://${['172', '16', '0', '9'].join('.')}:11434/v1`, false],
    ['omniroute', 'http://127.0.0.1:20128/v1', false],
    ['custom', 'http://127.0.0.1.invalid/v1', false],
    ['custom', 'http://localhost:1234/v1', true],
    ['custom', 'http://[::1]:11434/v1', true],
  ])('%s at %s: %s', async (provider, address, allowed) => {
    const { isOnThisComputer } = await import('../../src/providers/address-key.js');
    expect(isOnThisComputer(provider, address)).toBe(allowed);
  });

  it('says why a network address is refused', async () => {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    vi.stubEnv('OLLAMA_HOST', 'http://boite.local:11434');
    const { requireAuxiliaryEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(() => requireAuxiliaryEndpoint('summary')).toThrow(/boite\.local.*not on this computer.*\.local name or a private address leaves/);
  });

  it('the fallback between providers follows the same rule', async () => {
    const { resolveDeclaredFallbackProviders } = await import('../../src/providers/provider-failover-policy.js');
    const env = { CODEBUDDY_LOCAL_ONLY: 'true', CODEBUDDY_FALLBACK_CHAIN: 'ollama:m@http://boite.local:11434>ollama:m@http://127.0.0.1:11435' };
    expect(resolveDeclaredFallbackProviders({ env, hasChatGptOAuth: false }).map(item => item.baseURL)).toEqual(['http://127.0.0.1:11435/v1']);
  });
});

describe('the model of a provider', () => {
  it.each([
    [{ OPENROUTER_API_KEY: 'k', OPENROUTER_MODEL: 'vendeur/modele', GROK_MODEL: 'grok-3-latest' }, 'openrouter', 'vendeur/modele'],
    [{ OPENAI_API_KEY: 'k', OPENAI_MODEL: 'gpt-6.1-terra', GROK_MODEL: 'gpt-4o' }, 'openai', 'gpt-6.1-terra'],
    [{ OLLAMA_HOST: 'http://127.0.0.1:9', OLLAMA_MODEL: 'qwen3:32b', GROK_MODEL: 'llama3.2' }, 'ollama', 'qwen3:32b'],
    [{ GROK_API_KEY: 'k', GROK_MODEL: 'grok-4.7' }, 'grok', 'grok-4.7'],
    [{ GROK_API_KEY: 'k', GROK_BASE_URL: 'http://127.0.0.1:9/v1', GROK_MODEL: 'qwen3:8b' }, 'grok', 'qwen3:8b'],
  ])('%j answers with its own variable', async (env, provider, model) => {
    const { detectConfiguredProvider } = await import('../../src/utils/configured-provider.js');
    expect(detectConfiguredProvider(env)).toMatchObject({ provider, defaultModel: model });
  });

  it('GROK_MODEL is not sent elsewhere, and one line says what to set', async () => {
    const { logger } = await import('../../src/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { detectConfiguredProvider } = await import('../../src/utils/configured-provider.js');
    const env = { OPENAI_API_KEY: 'k', GROK_MODEL: 'qwen3:8b-essai' };
    expect(detectConfiguredProvider(env)?.defaultModel).not.toBe('qwen3:8b-essai');
    detectConfiguredProvider(env);
    expect(warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('GROK_MODEL'))).toEqual([expect.stringContaining('OPENAI_MODEL')]);
    warn.mockRestore();
  });

  it('the choice made in the session comes before GROK_MODEL', async () => {
    vi.stubEnv('GROK_MODEL', 'grok-3');
    setSessionLlmRoute({ apiKey: 'k', model: 'grok-4.7', baseURL: 'https://api.x.ai/v1', provider: 'grok' });
    const { requireReasoningEndpoint, resolveModelForEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(requireReasoningEndpoint().model).toBe('grok-4.7');
    expect(resolveModelForEndpoint('https://api.x.ai/v1')).toBe('grok-4.7');
  });

  it('the generic auxiliary model, for small text tasks, does not read images', async () => {
    vi.stubEnv('CODEBUDDY_AUXILIARY_MODEL', 'petit-texte');
    vi.stubEnv('CODEBUDDY_MODEL_VISION', 'modele-image');
    setSessionLlmRoute({ ...SESSION, model: 'modele-texte' });
    const { requireVisionEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(requireVisionEndpoint('the OCR tool').model).toBe('modele-image');
  });

  it.each([
    ['spawn_parallel_agents', 'CODEBUDDY_AUXILIARY_SUBAGENT_MODEL'],
    ['/agents', 'CODEBUDDY_AUXILIARY_AGENTS_MODEL'],
    ['the task judge', 'CODEBUDDY_AUXILIARY_GOAL_JUDGE_MODEL'],
  ])('%s uses the model set by %s', async (name, variable) => {
    setSessionLlmRoute(SESSION);
    vi.stubEnv(variable, 'modele-du-role');
    await FUNCTIONS.find(([known]) => known === name)![3]();
    expect(sent.map(one => one.model)).toContain('modele-du-role');
    expect(sent.map(one => one.model)).not.toContain(SESSION.model);
  });

  it('the task judge of another vendor answers with its own model', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'cle-anthropic');
    vi.stubEnv('CODEBUDDY_AUXILIARY_GOAL_JUDGE_PROVIDER', 'anthropic');
    await FUNCTIONS.find(([known]) => known === 'the task judge')![3]();
    expect(sent[0]).toMatchObject({ address: 'api.anthropic.com', key: 'cle-anthropic', model: expect.stringContaining('claude') });
  });
});

describe('a session that moves', () => {
  it.each(['/agents', 'the code review', 'spawn_parallel_agents'])('%s follows the new provider and model', async (name) => {
    const call = FUNCTIONS.find(([known]) => known === name)![3];
    setSessionLlmRoute(SESSION);
    await call();
    sent.length = 0;
    setSessionLlmRoute({ ...SESSION, model: 'autre-modele' });
    await call();
    expect(new Set(sent.map(one => one.model))).toEqual(new Set(['autre-modele']));
    sent.length = 0;
    setSessionLlmRoute({ apiKey: 'cle-2', model: 'modele-2', baseURL: 'https://deux.invalid/v1' });
    await call();
    expect(sent[0]).toEqual({ address: 'deux.invalid', key: 'cle-2', model: 'modele-2' });
  });

  it.each([401, 503])('no auxiliary function moves to another provider after HTTP %i', async status => {
    const { resetProviderHealthStoreForTests } = await import('../../src/providers/provider-health.js');
    vi.stubEnv('OPENAI_API_KEY', 'cle-openai');
    vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', 'true');
    vi.stubEnv('CODEBUDDY_FALLBACK_PROVIDERS', 'openai');
    setSessionLlmRoute({ ...SESSION, model: `fixture-${status}` });
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      sent.push({ address: String(req.headers['x-address']), key: '' });
      res.writeHead(status, { 'x-should-retry': 'false' }).end(JSON.stringify({ error: { message: 'service unavailable' } }));
    });
    for (const [name, , follows, call] of FUNCTIONS) if (follows) {
      resetProviderHealthStoreForTests();
      sent = [];
      await call().catch(() => undefined);
      expect.soft(new Set(sent.map(one => one.address)), name).toEqual(new Set(['session.invalid']));
    }
    resetProviderHealthStoreForTests();
    expect(new Set(sent.map(one => one.address))).toEqual(new Set(['session.invalid']));
    expect(getSessionLlmRoute()?.baseURL).toBe(SESSION.baseURL);
    if (status === 503) {
      // Control: the same outage must actually trigger a configured fallback.
      const { CodeBuddyClient } = await import('../../src/codebuddy/client.js');
      await new CodeBuddyClient(SESSION.apiKey, SESSION.model, SESSION.baseURL, {
        enableFallbacks: true,
      }).chat(hello).catch(() => undefined);
      expect(sent.map(one => one.address)).toContain('api.openai.com');
      resetProviderHealthStoreForTests();
    }
  }, onWindows(180_000, 60_000));
});
