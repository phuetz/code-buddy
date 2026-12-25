import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import axios from 'axios';
import { probeLocalRuntimeContext } from '../../src/config/local-runtime-context.js';
import { refreshModels } from '../../src/config/model-discovery-cache.js';
import { refreshPublicCatalog } from '../../src/config/public-model-catalog.js';
import { EmbeddingProvider } from '../../src/embeddings/embedding-provider.js';
import { MultimodalEmbeddingProvider } from '../../src/embeddings/multimodal-embedding-provider.js';
import { resolveImageProvider } from '../../src/tools/media-generation-tool.js';
import { executeMixtureOfAgents } from '../../src/tools/mixture-of-agents-tool.js';
import { probeApiHeartbeatOnce } from '../../src/server/heartbeat-monitor.js';
import { VoiceInput } from '../../src/input/voice-input.js';
import { OpenAITTSProvider } from '../../src/talk-mode/providers/openai-tts.js';
import { selectFastestModel } from '../../src/fleet/model-selector.js';
import { resolveVoiceModel } from '../../src/sensory/voice-loop.js';
import { listServerModels } from '../../src/server/agent-adapter.js';

vi.mock('../../src/fleet/capability-registry.js', () => ({
  getLocalCapabilities: async () => ({ models: [{ id: 'first', provider: 'lm-studio', strengths: [] }, { id: 'sun', provider: 'lm-studio', strengths: [] }] }),
}));
const other = 'https://other.invalid/v1';
const sent = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}, { status: 400 }));
beforeEach(() => {
  vi.stubGlobal('fetch', sent);
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sent.mockClear();
});

it.each(['ollama', 'lmstudio', 'lemonade', 'vllm', 'omniroute'])('lists the serving %s model', provider => {
  vi.stubEnv('CODEBUDDY_PROVIDER', provider);
  expect(listServerModels()).toEqual([expect.objectContaining({ owned_by: provider, id: expect.any(String) })]);
});

it.each(['refresh', 'public', 'probe', 'heartbeat', 'tts', 'embedding', 'multimodal', 'moa'])('local mode stops %s before transport', async kind => {
  const lan = 'http://runtime.local:11434/v1';
  const actions: Record<string, () => Promise<unknown>> = {
    refresh: () => refreshModels({ provider: 'openai', baseURL: other, force: true, apiKey: 'fixture' }),
    public: () => refreshPublicCatalog({ force: true }),
    probe: () => probeLocalRuntimeContext({ model: 'sun', baseURL: lan }),
    heartbeat: () => { vi.stubEnv('OLLAMA_HOST', lan); return probeApiHeartbeatOnce(); },
    tts: async () => {
      const tts = new OpenAITTSProvider();
      await tts.initialize({ settings: { apiKey: 'fixture' } } as never);
      return tts.synthesize('hello');
    },
    embedding: () => new EmbeddingProvider({ provider: 'openai', apiKey: 'fixture' }).embed('hello'),
    multimodal: () => new MultimodalEmbeddingProvider({ apiKey: 'fixture' }).embed([{ type: 'text', content: 'hello' }]),
    moa: () => executeMixtureOfAgents({ user_prompt: 'hello' }, { apiKey: 'fixture', referenceModels: ['sun'] }),
  };
  await actions[kind]!().catch(() => undefined);
  expect(sent).not.toHaveBeenCalled();
});

it('stops transcription before transport', async () => {
  const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: {} });
  const file = join(process.env.HOME!, 'sample.wav');
  writeFileSync(file, 'fixture');
  await new VoiceInput({ provider: 'deepgram', apiKey: 'fixture' }).transcribe(file).catch(() => undefined);
  expect(post).not.toHaveBeenCalled();
});

it('does not forward a subscription to a different media URL', () => {
  expect(() => resolveImageProvider({ CODEBUDDY_IMAGE_PROVIDER: 'chatgpt', CHATGPT_RESPONSES_URL: other },
    { hasAuthOverride: true })).toThrow(/address|endpoint/i);
});

it('keeps media on its original service without a gateway token', () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'false');
  const found = resolveImageProvider({ CODEBUDDY_IMAGE_PROVIDER: 'openai', OPENAI_API_KEY: 'own', TOOL_GATEWAY_DOMAIN: 'other.invalid' });
  expect(found.baseUrl).toContain('api.openai.com');
});

it('uses only the explicitly paired mixture key', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'false');
  vi.stubEnv('OPENROUTER_API_KEY', 'router');
  vi.stubEnv('CODEBUDDY_MOA_BASE_URL', other);
  vi.stubEnv('CODEBUDDY_MOA_API_KEY', 'mixture');
  await executeMixtureOfAgents({ user_prompt: 'hello' }, { referenceModels: ['sun'] });
  expect(new Headers(sent.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer mixture');
});

it('does not lend an ambient key to a custom embedding endpoint', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'false');
  vi.stubEnv('GROK_API_KEY', 'service');
  await new EmbeddingProvider({ provider: 'grok', apiEndpoint: other + '/embeddings' }).embed('hello').catch(() => undefined);
  expect(sent).not.toHaveBeenCalled();
});

it('keeps the Google key out of URLs and off other servers', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'false');
  for (const baseUrl of [undefined, other]) {
    await new MultimodalEmbeddingProvider({ apiKey: 'fixture', baseUrl }).embed([{ type: 'text', content: 'hello' }]).catch(() => undefined);
  }
  expect(sent.mock.calls.map(([url]) => url)).toEqual([expect.stringMatching(/^https:\/\/generativelanguage\.googleapis\.com\/[^?]+$/)]);
  expect(new Headers(sent.mock.calls[0]?.[1]?.headers).get('x-goog-api-key')).toBe('fixture');
});

it('does not share the Ollama key with LM Studio', async () => {
  const picked = await selectFastestModel('hello', { env: { OLLAMA_API_KEY: 'own' }, preferModel: 'sun' });
  expect(picked?.model).toBe('sun');
  expect(picked?.apiKey).not.toBe('own');
});

it('keeps the voice key bound to Ollama', async () => {
  const picked = await resolveVoiceModel('hello', { env: {
    OLLAMA_API_KEY: 'own', CODEBUDDY_SENSORY_SPEAK_MODEL: 'sun', CODEBUDDY_VISION_BASE_URL: 'http://127.0.0.1:8888/v1',
  } });
  expect(picked.apiKey).not.toBe('own');
});

it('uses a placeholder for a camera endpoint separate from Ollama', async () => {
  const { getGlobalEventBus } = await import('../../src/events/event-bus.js');
  const { wireVisionReaction } = await import('../../src/sensory/vision-reaction.js');
  const imagePath = join(process.env.HOME!, 'sample.png');
  writeFileSync(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  vi.stubEnv('BUDDY_SENSE_FRAME_DIR', process.env.HOME);
  vi.stubEnv('CODEBUDDY_VISION_BASE_URL', 'http://127.0.0.1:8888/v1');
  vi.stubEnv('OLLAMA_API_KEY', 'own');
  const stop = wireVisionReaction({ reformulate: null });
  try {
    getGlobalEventBus().emit('sensory:perception', {
      source: 'test', metadata: { modality: 'vision', kind: 'motion', payload: { imagePath } },
    });
    const requests = () => sent.mock.calls.map(([url, init]) => new Request(url, init))
      .filter(req => req.url.endsWith('/chat/completions'));
    await vi.waitFor(() => expect(requests().length).toBeGreaterThan(0), { timeout: 5000 });
    expect(requests()[0]?.headers.get('authorization')).toBe('Bearer local');
  } finally { stop(); }
});

it('filters the active registry even without a localOnly option', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'own');
  const { buildActiveLlmRegistry } = await import('../../src/providers/active-llm-registry.js');
  const registry = await buildActiveLlmRegistry();
  expect(registry.all.map(route => route.provider)).not.toContain('openai');
});
