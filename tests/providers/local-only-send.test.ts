/** CODEBUDDY_LOCAL_ONLY is checked when a request leaves, not only when lists are built. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { buildActiveLlmRegistry } from '../../src/providers/active-llm-registry.js';
import { isLocalDestination } from '../../src/providers/key-destination.js';
import type { RuntimeFallbackProvider } from '../../src/providers/provider-fallback.js';
import { resetProviderHealthStoreForTests } from '../../src/providers/provider-health.js';

const MESSAGES = [{ role: 'user' as const, content: 'private' }];
const cloudUrl = 'https://cloud.example/v1';
const fallback = (baseURL: string, authMode: 'api-key' | 'local'): RuntimeFallbackProvider => ({
  provider: authMode === 'local' ? 'lmstudio' : 'openai', label: 'x', apiMode: 'openai-compatible', authMode,
  apiKey: 'fake-key', baseURL, defaultModel: 'm', model: 'm', source: 'environment', rawSpec: 'x', fallbackSource: 'environment',
});

describe('local-only at the sending point', () => {
  let server: http.Server;
  let failing: http.Server;
  let localUrl: string;
  let failingUrl: string;
  let requested: string[];

  beforeEach(async () => {
    resetProviderHealthStoreForTests();
    server = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const stream = body.includes('"stream":true');
        const message = { role: 'assistant', content: 'local answer' };
        const base = { id: 'x', created: 1, model: 'm' };
        response.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
        response.end(stream
          ? `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
          : JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }));
      });
    });
    failing = http.createServer((_request, response) => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"error":{"message":"broken"}}');
    });
    for (const item of [server, failing]) await new Promise<void>((done) => item.listen(0, '127.0.0.1', done));
    localUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    failingUrl = `http://127.0.0.1:${(failing.address() as AddressInfo).port}/v1`;
    requested = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      requested.push(url);
      if (!url.startsWith('http://127.0.0.1')) return Promise.reject(new Error('test network is closed'));
      return realFetch(input, init);
    });
    for (const name of ['CODEBUDDY_PROVIDER_FALLBACK', 'CODEBUDDY_LLM_FAILOVER', 'CODEBUDDY_FALLBACK_CHAIN',
      'CODEBUDDY_FALLBACK_PROVIDERS', 'CODEBUDDY_LLM_LOCAL_ONLY', 'CODEBUDDY_LOCAL_ONLY']) vi.stubEnv(name, '');
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    for (const item of [server, failing]) {
      item.closeAllConnections();
      await new Promise((done) => item.close(done));
    }
  });

  const answer = async (client: CodeBuddyClient, stream: boolean): Promise<string> => {
    if (!stream) return (await client.chat(MESSAGES)).choices[0]?.message.content ?? '';
    let text = '';
    for await (const chunk of client.chatStream(MESSAGES)) text += chunk.choices[0]?.delta?.content ?? '';
    return text;
  };
  const cloudRequests = () => requested.filter((url) => url.startsWith(cloudUrl));

  it('drops declared cloud providers from a local-only registry', async () => {
    const env = { CODEBUDDY_FALLBACK_PROVIDERS: 'openai', OPENAI_API_KEY: 'fake-openai' };
    const only = await buildActiveLlmRegistry({ localOnly: true, env });
    expect(only.fallbacks.map((item) => item.provider)).not.toContain('openai');
    const open = await buildActiveLlmRegistry({ env });
    expect(open.fallbacks.map((item) => item.provider)).toContain('openai');
  });

  it.each([['chat', false, ''], ['stream', true, ''], ['declared chat', false, 'true'], ['declared stream', true, 'true']])(
    'does not fall back to the cloud (%s)', async (_name, stream, declared) => {
      vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
      vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', declared);
      const client = new CodeBuddyClient('local', 'm', failingUrl, { fallbackProviders: [fallback(cloudUrl, 'api-key')] });
      await expect(answer(client, stream)).rejects.toThrow();
      expect(cloudRequests()).toEqual([]);
    });

  it.each([false, true])('refuses a cloud primary with a clear message (stream=%s)', async (stream) => {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    const client = new CodeBuddyClient('fake-key', 'm', cloudUrl, { fallbackProviders: [] });
    await expect(answer(client, stream)).rejects.toThrow(/CODEBUDDY_LOCAL_ONLY/);
    expect(cloudRequests()).toEqual([]);
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])('treats OmniRoute on %s as a cloud gateway', async (host) => {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    vi.stubEnv('OMNIROUTE_BASE_URL', undefined);
    expect(isLocalDestination(`http://${host}:20128/v1`, {})).toBe(false);
    const client = new CodeBuddyClient('fake-key', 'm', `http://${host}:20128/v1`, { fallbackProviders: [] });
    await expect(answer(client, false)).rejects.toThrow(/CODEBUDDY_LOCAL_ONLY/);
    expect(requested).toEqual([]);
    expect(isLocalDestination(`http://${host}:1234/v1`, {})).toBe(true);
  });

  it.each([
    ['ChatGPT login', 'oauth-chatgpt', undefined], ['Gemini CLI', 'gemini-cli', 'local'],
    ['Antigravity CLI', 'agy-cli', 'local'], ['Claude CLI', 'claude-cli', 'local'],
  ])('refuses the %s transport whatever the address says', async (_name, key, address) => {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    vi.stubEnv('GROK_BASE_URL', localUrl);
    for (const binary of ['GEMINI_CLI_PATH', 'AGY_CLI_PATH', 'CLAUDE_CLI_PATH']) vi.stubEnv(binary, '/nonexistent-cli');
    const client = new CodeBuddyClient(key, 'm', address === 'local' ? localUrl : undefined, { fallbackProviders: [] });
    for (const stream of [false, true]) await expect(answer(client, stream)).rejects.toThrow(/CODEBUDDY_LOCAL_ONLY/);
    expect(requested).toEqual([]);
  });

  it.each(['http://169.254.169.254/v1', 'http://[fe80::1]/v1'])('does not take the link-local address %s for a local model', (url) => {
    expect(isLocalDestination(url, {})).toBe(false);
  });

  it.each([false, true])('still answers locally and falls back locally (stream=%s)', async (stream) => {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    expect(await answer(new CodeBuddyClient('local', 'm', localUrl, { fallbackProviders: [] }), stream)).toBe('local answer');
    const client = new CodeBuddyClient('local', 'm', failingUrl, { fallbackProviders: [fallback(localUrl, 'local')] });
    expect(await answer(client, stream)).toBe('local answer');
  });

  it('still uses the cloud fallback when the variable is absent', async () => {
    const client = new CodeBuddyClient('local', 'm', failingUrl, { fallbackProviders: [fallback(cloudUrl, 'api-key')] });
    await expect(answer(client, false)).rejects.toThrow();
    expect(cloudRequests().length).toBeGreaterThan(0);
  }, 60_000);
});
