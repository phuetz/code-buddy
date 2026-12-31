/**
 * Chasse aux bugs 2026-11-09 — zone fournisseurs.
 *
 * Défaut affirmé : `GeminiNativeProvider.chat()` (non-stream) renvoie
 * `finish_reason: candidate.finishReason.toLowerCase()` pour tout motif autre
 * que STOP, soit 'max_tokens' / 'safety', alors que le chemin stream traduit
 * MAX_TOKENS → 'length' et SAFETY/RECITATION → 'content_filter'. Le repli
 * non-stream de `chatStream()` (HTTP non-OK) recopie ce motif tel quel.
 * Or agent-executor et grill ne détectent la troncature que sur 'length'
 * (ou `truncated`).
 *
 * Ce test affirme le comportement CORRECT (parité avec le chemin stream) :
 * il doit échouer sur le code actuel. fetch simulé, aucun réseau.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { ChatCompletionChunk } from 'openai/resources/chat';
import { GeminiNativeProvider } from '../../src/codebuddy/providers/provider-gemini-native.js';

const realFetch = globalThis.fetch;
const calls: string[] = [];

afterEach(() => {
  (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  calls.length = 0;
});

function makeProvider(): GeminiNativeProvider {
  return new GeminiNativeProvider({
    apiKey: 'test-key',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    defaultMaxTokens: 1024,
    geminiRequestTimeoutMs: 5000,
  });
}

/** generateContent → 200 avec le motif donné ; streamGenerateContent → 400. */
function installFetch(finishReason: string, text = 'cut'): void {
  (globalThis as { fetch: unknown }).fetch = async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('streamGenerateContent')) {
      return new Response('bad request', { status: 400 });
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text }] }, finishReason }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1024, totalTokenCount: 1027 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}

async function terminalFinishReasons(p: GeminiNativeProvider): Promise<{ reasons: unknown[]; content: string }> {
  const reasons: unknown[] = [];
  let content = '';
  for await (const chunk of p.chatStream([{ role: 'user', content: 'salut' }]) as AsyncGenerator<ChatCompletionChunk>) {
    const c = chunk.choices[0];
    if (c?.delta?.content) content += c.delta.content;
    if (c && c.finish_reason !== null && c.finish_reason !== undefined) reasons.push(c.finish_reason);
  }
  return { reasons, content };
}

describe('Gemini natif — motif de fin du chemin non-stream', () => {
  it('chat() : MAX_TOKENS est traduit en "length" comme dans le chemin stream', async () => {
    installFetch('MAX_TOKENS');
    const res = await makeProvider().chat([{ role: 'user', content: 'salut' }]);
    expect(res.choices[0]?.message.content).toBe('cut');
    expect(res.choices[0]?.finish_reason).toBe('length');
  });

  it('chat() : une réponse coupée par MAX_TOKENS porte truncated: true', async () => {
    installFetch('MAX_TOKENS');
    const res = await makeProvider().chat([{ role: 'user', content: 'salut' }]);
    expect(res.truncated).toBe(true);
  });

  it('chat() : SAFETY est traduit en "content_filter" comme dans le chemin stream', async () => {
    installFetch('SAFETY', 'partiel');
    const res = await makeProvider().chat([{ role: 'user', content: 'salut' }]);
    expect(res.choices[0]?.finish_reason).toBe('content_filter');
  });

  it('chatStream() replié en non-stream (HTTP 400) : le chunk terminal porte "length"', async () => {
    installFetch('MAX_TOKENS');
    const { reasons, content } = await terminalFinishReasons(makeProvider());
    // Le repli a bien eu lieu : stream refusé puis generateContent.
    expect(calls.some((u) => u.includes('streamGenerateContent'))).toBe(true);
    expect(calls.some((u) => u.includes(':generateContent'))).toBe(true);
    expect(content).toBe('cut');
    expect(reasons).toEqual(['length']);
  });
});
