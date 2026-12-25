/** A rejected choice must remain selected until the user picks a different model. */
import http from 'node:http';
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

import { CodeBuddyClient } from '../../src/codebuddy/client';

const GEMINI_BASE_URL = `https://${GEMINI_HOST}/v1beta`;

interface FakeGemini {
  server: http.Server;
  port: number;
  requested: string[];
  restoreFetch: () => void;
}

function listen(): Promise<FakeGemini> {
  const requested: string[] = [];
  const server = http.createServer((req, res) => {
    const match = req.url?.match(/\/models\/([^:?]+)/);
    const model = decodeURIComponent(match?.[1] ?? '');
    requested.push(model);
    if (model !== FALLBACK_MODEL) {
      const body = JSON.stringify({
        error: { code: 404, message: `models/${model} is not found for API version v1beta` },
      });
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    const payload = {
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: 'ok' }] },
      }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    };
    if (req.url?.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify(payload)}\n\n`);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('fake Gemini server has no port'));
        return;
      }
      const original = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const next = raw.replace(`https://${GEMINI_HOST}`, `http://127.0.0.1:${address.port}`);
        return original(next, init);
      }) as typeof fetch;
      resolve({
        server,
        port: address.port,
        requested,
        restoreFetch: () => {
          globalThis.fetch = original;
        },
      });
    });
    server.on('error', reject);
  });
}

async function closeFake(fake: FakeGemini | undefined): Promise<void> {
  fake?.restoreFetch();
  if (!fake) return;
  await new Promise<void>((resolve) => fake.server.close(() => resolve()));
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
