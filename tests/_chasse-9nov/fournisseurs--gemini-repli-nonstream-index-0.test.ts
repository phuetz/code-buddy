/**
 * Chasse aux bugs 2026-11-09 — zone fournisseurs.
 *
 * Défaut affirmé : quand streamGenerateContent échoue (HTTP 4xx/5xx), chatStream()
 * bascule sur geminiChatStreamFallback(), qui émet CHAQUE appel d'outil avec
 * `index: 0`. Le réducteur de stream (reduceStreamChunk, appelé par
 * StreamingHandler.accumulateChunk dans agent-executor) fusionne par index :
 * deux appels parallèles deviennent un seul appel au nom et aux arguments
 * concaténés. Le chemin stream (SSE 200) numérote déjà les appels ; il sert de
 * témoin.
 *
 * fetch mocké, zéro réseau.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GeminiNativeProvider } from '../../src/codebuddy/providers/provider-gemini-native.js';
import { reduceStreamChunk } from '../../src/agent/streaming/message-reducer.js';

const realFetch = globalThis.fetch;
let fetchImpl: (url: string) => Promise<Response>;

beforeEach(() => {
  (globalThis as unknown as { fetch: unknown }).fetch = async (url: unknown) => fetchImpl(String(url));
});
afterEach(() => {
  (globalThis as unknown as { fetch: unknown }).fetch = realFetch;
  vi.restoreAllMocks();
});

const parallelParts = [
  { functionCall: { name: 'view_file', args: { path: '/a' } }, thoughtSignature: 'sig-a' },
  { functionCall: { name: 'search', args: { query: 'b' } }, thoughtSignature: 'sig-b' },
];

function makeProvider(): GeminiNativeProvider {
  return new GeminiNativeProvider({
    apiKey: 'test-key',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    defaultMaxTokens: 1024,
    geminiRequestTimeoutMs: 5000,
  });
}

type ReducedToolCall = {
  id?: string;
  function?: { name?: string; arguments?: string };
  thoughtSignature?: string;
};

async function reduceWholeStream(p: GeminiNativeProvider): Promise<ReducedToolCall[]> {
  let acc: Record<string, unknown> = {};
  for await (const chunk of p.chatStream([{ role: 'user', content: 'lis /a et cherche b' }])) {
    acc = reduceStreamChunk(acc, chunk) as Record<string, unknown>;
  }
  return ((acc.tool_calls as ReducedToolCall[] | undefined) ?? []).filter(Boolean);
}

function nonStreamResponse(): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts: parallelParts }, finishReason: 'STOP' }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('Gemini natif — appels d\'outils parallèles et repli non-stream', () => {
  it('témoin : chemin stream (SSE 200) → deux appels distincts', async () => {
    fetchImpl = async (url) => {
      if (url.includes('streamGenerateContent')) {
        const enc = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  candidates: [{ content: { parts: parallelParts }, finishReason: 'STOP' }],
                })}\n\n`,
              ),
            );
            c.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error(`appel inattendu : ${url}`);
    };

    const calls = await reduceWholeStream(makeProvider());
    expect(calls.map((c) => c.function?.name)).toEqual(['view_file', 'search']);
  });

  it('repli non-stream (streamGenerateContent → 503) → deux appels distincts, deux ids, JSON valide', async () => {
    fetchImpl = async (url) => {
      if (url.includes('streamGenerateContent')) {
        return new Response('{"error":{"code":503,"message":"overloaded"}}', { status: 503 });
      }
      if (url.includes(':generateContent')) return nonStreamResponse();
      throw new Error(`appel inattendu : ${url}`);
    };

    const calls = await reduceWholeStream(makeProvider());

    expect(calls.map((c) => c.function?.name)).toEqual(['view_file', 'search']);
    expect(calls.map((c) => JSON.parse(c.function?.arguments ?? 'null'))).toEqual([
      { path: '/a' },
      { query: 'b' },
    ]);
    expect(new Set(calls.map((c) => c.id)).size).toBe(2);
  });

  it('repli non-stream → le thoughtSignature de chaque appel est conservé', async () => {
    fetchImpl = async (url) => {
      if (url.includes('streamGenerateContent')) {
        return new Response('{"error":{"code":400,"message":"bad"}}', { status: 400 });
      }
      if (url.includes(':generateContent')) return nonStreamResponse();
      throw new Error(`appel inattendu : ${url}`);
    };

    const calls = await reduceWholeStream(makeProvider());
    expect(calls.map((c) => c.thoughtSignature)).toEqual(['sig-a', 'sig-b']);
  });
});
