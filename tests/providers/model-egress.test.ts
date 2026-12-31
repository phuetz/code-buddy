import { describe, expect, it, vi } from 'vitest';
import {
  classifyModelEgress,
  modelFetch,
  withSingleModelRequest,
  classifyProviderModelEgress,
} from '../../src/providers/model-egress.js';

describe('model egress classification', () => {
  it('does not confuse a local subscription CLI process with local inference', () => {
    expect(classifyModelEgress('local://gemini-cli', true)).toBe('lan');
    expect(classifyProviderModelEgress('gemini-cli', 'local://gemini-cli', true)).toBe('cloud');
    expect(classifyProviderModelEgress('agy-cli', 'local://agy-cli', true)).toBe('cloud');
  });

  it('treats the OmniRoute gateway as cloud egress even on loopback (it proxies to cloud free tiers)', () => {
    expect(classifyModelEgress('http://localhost:20128/v1', true)).toBe('local');
    expect(classifyProviderModelEgress('omniroute', 'http://localhost:20128/v1', true)).toBe('cloud');
  });

  it('keeps actual loopback inference local and remote APIs cloud', () => {
    expect(classifyProviderModelEgress('ollama', 'http://127.0.0.1:11434', true)).toBe('local');
    expect(classifyProviderModelEgress('grok', 'https://api.x.ai/v1', false)).toBe('cloud');
  });
});

it('stops an SDK retry before the second send and isolates concurrent calls', async () => {
  const { default: OpenAI } = await import('openai');
  const transfer = vi.fn(async () => new Response('{}', { status: 429, headers: { 'retry-after-ms': '1' } }));
  vi.stubGlobal('fetch', transfer);
  const count = vi.fn();
  const attempt = vi.fn(modelFetch);
  try {
    const client = new OpenAI({
      apiKey: 'fixture', baseURL: 'http://127.0.0.1/fixture', fetch: attempt, maxRetries: 1,
    });
    const results = await Promise.allSettled([1, 2].map(() => withSingleModelRequest(count, () =>
      client.chat.completions.create({ model: 'fixture', messages: [{ role: 'user', content: 'fixture' }] }))));
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(attempt).toHaveBeenCalledTimes(4);
    expect(transfer).toHaveBeenCalledTimes(2);
    expect(count).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

it('counts the real paired client POST on the first local comparison without a discovery request', async () => {
  const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({
    id: 'fixture', model: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  }));
  vi.stubGlobal('fetch', send);
  vi.stubEnv('CODEBUDDY_PROVIDER', undefined);
  vi.stubEnv('OLLAMA_HOST', undefined);
  vi.stubEnv('OLLAMA_BASE_URL', undefined);
  vi.stubEnv('CODEBUDDY_AUXILIARY_PAIRED_BASE_URL', 'http://127.0.0.1:11451/v1');
  vi.stubEnv('CODEBUDDY_AUXILIARY_PAIRED_MODEL', 'fixture');
  vi.stubEnv('CODEBUDDY_AUXILIARY_PAIRED_API_KEY', 'local');
  const count = vi.fn();
  try {
    const { createHeadlessRunner } = await import('../../src/agent/self-improvement/paired-runner.js');
    const runner = createHeadlessRunner({ requireHttpTransport: true });
    const answer = await withSingleModelRequest(count, () => runner.run('fixture', null));
    expect(send.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['http://127.0.0.1:11451/v1/chat/completions', 'POST'],
    ]);
    expect(count).toHaveBeenCalledTimes(1);
    expect(answer.text).toBe('ok');
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
}, 20_000);
