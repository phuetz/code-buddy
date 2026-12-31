/** A rejected choice must remain selected until the user picks a different model. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const constructedModels = vi.hoisted(() => [] as string[]);
const FALLBACK_MODEL = 'gemini-2.5-flash';
const GEMINI_HOST = 'generativelanguage.googleapis.com';

vi.mock('../../src/codebuddy/providers/provider-gemini-native.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/codebuddy/providers/provider-gemini-native.js')>(
    '../../src/codebuddy/providers/provider-gemini-native.js',
  );
  return {
    ...actual,
    GeminiNativeProvider: class extends actual.GeminiNativeProvider {
      constructor(opts: { model: string }) {
        super(opts as ConstructorParameters<typeof actual.GeminiNativeProvider>[0]);
        constructedModels.push(opts.model);
      }
    },
  };
});

import { CodeBuddyClient } from '../../src/codebuddy/client.js';

const GEMINI_BASE_URL = `https://${GEMINI_HOST}/v1beta`;

interface FakeGemini {
  requested: string[];
  restoreFetch: () => void;
}

async function listen(): Promise<FakeGemini> {
  const requested: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const model = decodeURIComponent(raw.match(/\/models\/([^:?]+)/)?.[1] ?? '');
    requested.push(model);
    if (model !== FALLBACK_MODEL) {
      return new Response(JSON.stringify({ error: { code: 404, message: `models/${model} is not found for API version v1beta` } }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
    const payload = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    return raw.includes('streamGenerateContent')
      ? new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { requested, restoreFetch: () => { globalThis.fetch = original; } };
}

async function closeFake(fake: FakeGemini | undefined): Promise<void> {
  fake?.restoreFetch();
}

describe('Gemini preserves the choice after a model 404', () => {
  let fake: FakeGemini | undefined;

  beforeEach(() => {
    constructedModels.length = 0;
  });

  afterEach(async () => {
    await closeFake(fake);
    fake = undefined;
  });

  it('reports a 404 and accepts an explicit second choice', async () => {
    fake = await listen();
    const client = new CodeBuddyClient('test-gemini-key', 'gemini-2.0-missing', GEMINI_BASE_URL, {
      enableFallbacks: false,
    });
    await expect(client.chat([{ role: 'user', content: 'ping' }])).rejects.toThrow(/404|not found/);
    expect(client.getCurrentModel()).toBe('gemini-2.0-missing');
    expect(fake.requested).toEqual(['gemini-2.0-missing']);
    client.setModel(FALLBACK_MODEL);
    const first = await client.chat([{ role: 'user', content: 'ping' }]);
    expect(first.choices[0]?.message.content).toBe('ok');
    expect(constructedModels).toEqual(['gemini-2.0-missing']);
    expect(fake.requested).toEqual(['gemini-2.0-missing', FALLBACK_MODEL]);
    fake.requested.length = 0;
    const second = await client.chat([{ role: 'user', content: 'ping again' }]);
    expect(second.choices[0]?.message.content).toBe('ok');
    expect(fake.requested).toEqual([FALLBACK_MODEL]);
    expect(client.getCurrentModel()).toBe(FALLBACK_MODEL);
  });

  it('sends an unfamiliar name unchanged', async () => {
    fake = await listen();
    const client = new CodeBuddyClient('test-gemini-key', 'grok-3-latest', GEMINI_BASE_URL, {
      enableFallbacks: false,
    });
    expect(constructedModels).toEqual(['grok-3-latest']);
    await expect(client.chat([{ role: 'user', content: 'ping' }])).rejects.toThrow(/404|not found/);
    expect(fake.requested).toEqual(['grok-3-latest']);
    fake.requested.length = 0;
    client.setModel(FALLBACK_MODEL);
    const response = await client.chat([{ role: 'user', content: 'ping' }]);
    expect(response.choices[0]?.message.content).toBe('ok');
    expect(fake.requested).toEqual([FALLBACK_MODEL]);
  });

  it('does not substitute another model on a streaming 404', async () => {
    fake = await listen();
    const client = new CodeBuddyClient('test-gemini-key', 'gemini-2.0-missing', GEMINI_BASE_URL, {
      enableFallbacks: false,
    });
    await expect(client.chatStream([{ role: 'user', content: 'ping' }]).next()).rejects.toThrow(/404|not found/);
    expect(fake.requested).toEqual(['gemini-2.0-missing', 'gemini-2.0-missing']);
    expect(client.getCurrentModel()).toBe('gemini-2.0-missing');
    client.setModel(FALLBACK_MODEL);
    const chunks: string[] = [];
    for await (const chunk of client.chatStream([{ role: 'user', content: 'ping' }])) {
      const content = chunk.choices[0]?.delta?.content;
      if (typeof content === 'string') chunks.push(content);
    }
    expect(chunks.join('')).toBe('ok');
    expect(constructedModels).toEqual(['gemini-2.0-missing']);
    expect(fake.requested.at(-1)).toBe(FALLBACK_MODEL);
  });
});
