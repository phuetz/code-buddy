/**
 * Chasse aux bugs 2026-11-09 — zone fournisseurs.
 *
 * Après un repli de modèle sur 400 « model not supported », le provider
 * ChatGPT Responses étiquette les chunks avec le modèle qui a réellement
 * servi (gpt-5.5). getEffectiveModel(), que CodeBuddyClient préfère à
 * chunk.model (MODELLABEL1), doit annoncer ce même modèle et non le
 * modèle refusé par le backend.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatGptResponsesProvider } from '../../src/codebuddy/providers/provider-chatgpt-responses.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { logger } from '../../src/utils/logger.js';

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) controller.enqueue(encoder.encode(ev));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ChatGptResponsesProvider — modèle effectif après repli sur 400', () => {
  it('getEffectiveModel() renvoie le modèle qui a servi la réponse, pas le modèle refusé', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const responses: Response[] = [
      new Response(
        JSON.stringify({ detail: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account." }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
      sseResponse([
        'data: {"type":"response.output_text.delta","delta":"OK"}\n\n',
        'data: {"type":"response.completed"}\n\n',
      ]),
    ];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      responses.shift() ?? new Response('', { status: 500 }),
    );

    const provider = new ChatGptResponsesProvider({
      authProvider: async () => ({ access_token: 'fixture', is_fedramp: false }),
      model: 'gpt-5.6-sol',
      defaultMaxTokens: 1000,
    });

    const chunkModels = new Set<string>();
    let text = '';
    for await (const chunk of provider.chatStream(
      [{ role: 'user', content: 'X' } as CodeBuddyMessage],
      [],
      {},
    )) {
      chunkModels.add(chunk.model);
      text += chunk.choices[0]?.delta?.content ?? '';
    }

    // Préconditions : le repli a bien eu lieu et gpt-5.5 a servi la réponse.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body));
    expect(secondBody.model).toBe('gpt-5.5');
    expect(text).toBe('OK');
    expect(chunkModels).toEqual(new Set(['gpt-5.5']));

    // Le défaut : le modèle effectif annoncé reste celui que le backend a refusé.
    expect(provider.getEffectiveModel()).toBe('gpt-5.5');
  });
});
