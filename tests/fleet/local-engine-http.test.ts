import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { selectFastestModel } from '../../src/fleet/model-selector.js';
import { OpenAICompatProvider } from '../../src/codebuddy/providers/provider-openai-compat.js';
import { resetOllamaEndpointCache } from '../../src/codebuddy/providers/ollama-native-transport.js';
import { primeLocalRuntimeModelConfig, resetLocalRuntimeContextProbeCache } from '../../src/config/local-runtime-context.js';

vi.mock('../../src/providers/active-llm-registry.js', () => ({
  buildActiveLlmRegistry: async () => ({ all: [] }),
}));
vi.mock('../../src/fleet/capability-registry.js', () => ({
  getLocalCapabilities: async () => ({ models: [{ provider: 'lm-studio', id: 'fixture', strengths: ['fast'] }] }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  resetOllamaEndpointCache();
  resetLocalRuntimeContextProbeCache();
});

async function withEngine(run: (origin: string, requests: string[]) => Promise<void>) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url!;
    const first = !requests.includes(path);
    requests.push(path);
    res.setHeader('Content-Type', 'application/json');
    if (first && ['/api/tags', '/api/show'].includes(path)) res.statusCode = 503;
    const bodies: Record<string, unknown> = {
      '/api/tags': { models: [] },
      '/api/show': { model_info: { 'fixture.context_length': 8192 } },
      '/api/ps': { models: [] },
      '/api/chat': { message: { role: 'assistant', content: 'native' }, done: true },
    };
    // Answer even malformed compatibility paths so that assertions report what the client actually sent.
    const body = bodies[path] ?? {
      choices: [{ message: { role: 'assistant', content: 'compat' }, finish_reason: 'stop' }],
    };
    console.info(req.method, path, res.statusCode);
    res.end(JSON.stringify(body));
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests);
  } finally {
    await server[Symbol.asyncDispose]();
  }
}

function provider(baseURL: string) {
  return new OpenAICompatProvider({
    baseURL, apiKey: 'local', model: 'fixture', defaultMaxTokens: 128, getCircuitBreakerConfig: () => undefined,
  });
}

it('uses the discovered LM Studio base exactly once on the wire', async () => {
  vi.stubEnv('CODEBUDDY_PROVIDER', 'lmstudio');
  await withEngine(async (origin, requests) => {
    for (const suffix of ['', '/v1', '/v1/']) {
      const selected = await selectFastestModel('bonjour', { env: { LM_STUDIO_BASE_URL: origin + suffix } });
      expect(selected?.provider).toBe('lmstudio');
      await provider(selected!.baseURL!).chat([{ role: 'user', content: 'hello' }]);
    }
    expect(requests).toEqual(Array(3).fill('/v1/chat/completions'));
  });
});

it('retries detection on the next chat through the same provider', async () => {
  for (const key of ['CODEBUDDY_PROVIDER', 'OLLAMA_HOST', 'OLLAMA_BASE_URL', 'CODEBUDDY_OLLAMA_NATIVE_CHAT']) {
    vi.stubEnv(key, undefined);
  }
  await withEngine(async (origin, requests) => {
    const client = provider(origin + '/v1');
    for (const content of ['first', 'second', 'third']) await client.chat([{ role: 'user', content }]);
    expect(requests).toEqual(['/api/tags', '/v1/chat/completions', '/api/tags', '/api/chat', '/api/chat']);
  });
});

it('retries missing context metadata and caches the recovered value', async () => {
  await withEngine(async (origin, requests) => {
    const options = { baseURL: origin, model: 'fixture', runtimeHint: 'ollama' as const };
    await expect(primeLocalRuntimeModelConfig(options)).resolves.toBeNull();
    await expect(primeLocalRuntimeModelConfig(options)).resolves.toMatchObject({ contextWindow: 8192 });
    await expect(primeLocalRuntimeModelConfig(options)).resolves.toMatchObject({ contextWindow: 8192 });
    expect(requests).toEqual(['/api/show', '/api/show', '/api/ps']);
  });
});
