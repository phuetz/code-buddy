import fixture from '../../fixtures/gemini-provider-config.json' with { type: 'json' };
import { afterEach, expect, it, vi } from 'vitest';
import { GeminiNativeProvider } from '../../../src/codebuddy/providers/provider-gemini-native.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

const provider = () => new GeminiNativeProvider({ apiKey: 'test', ...fixture.provider });
const metadata = { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30, cachedContentTokenCount: 80, totalTokenCount: 150 };
const candidate = { content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' };
const expected = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 30 } };
afterEach(() => vi.unstubAllGlobals());
it('preserves cached input and bills thinking as output in chat', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ candidates: [candidate], usageMetadata: metadata })));
  expect((await provider().chat([{ role: 'user', content: 'hello' }])).usage).toMatchObject(expected);
});
it('uses the last usage metadata, including a trailing usage-only SSE event', async () => {
  const events = [{ candidates: [candidate], usageMetadata: { promptTokenCount: 1 } }, { usageMetadata: metadata }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))));
  const chunks = [];
  for await (const c of provider().chatStream([{ role: 'user', content: 'hello' }])) chunks.push(c);
  expect(chunks.at(-1)?.usage).toMatchObject(expected);
  expect(chunks.filter(c => c.usage)).toHaveLength(1);
});
it('keeps only the initial system instruction stable and late context in order', async () => {
  const fetch = vi.fn().mockImplementation(async () => Response.json({ candidates: [candidate] }));
  vi.stubGlobal('fetch', fetch);
  const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'stable' }, { role: 'system', content: 'workspace' }, { role: 'user', content: 'question' }];
  const p = provider();
  await p.chat(messages);
  await p.chat([...messages, { role: 'assistant', content: 'ok' }, { role: 'system', content: 'hint' }, { role: 'user', content: 'next' }]);
  const bodies = fetch.mock.calls.map(c => JSON.parse(c[1].body));
  expect(bodies[0].systemInstruction).toEqual({ parts: [{ text: 'stable' }] });
  expect(bodies[1].systemInstruction).toEqual(bodies[0].systemInstruction);
  expect(bodies[1].contents.flatMap((c: {parts: {text: string}[]}) => c.parts.map(p => p.text))).toEqual(['<context role="system">\nworkspace\n</context>', 'question', 'ok', '<context role="system">\nhint\n</context>', 'next']);
});
it('preserves usage through the non-streaming fallback', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ candidates: [candidate], usageMetadata: metadata })));
  const chunks = [];
  for await (const c of provider().chatStream([{ role: 'user', content: 'hello' }])) chunks.push(c);
  expect(chunks.at(-1)?.usage).toMatchObject(expected);
});
it('keeps missing usage distinguishable from reported zero usage', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ candidates: [candidate] }))
    .mockResolvedValueOnce(Response.json({ candidates: [candidate], usageMetadata: {} }));
  vi.stubGlobal('fetch', fetch);
  const p = provider();
  expect((await p.chat([{ role: 'user', content: 'hello' }])).usage).toBeUndefined();
  expect((await p.chat([{ role: 'user', content: 'hello' }])).usage).toMatchObject({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0 });
});
it('does not promote a late system message when there is no initial system', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ candidates: [candidate] }));
  vi.stubGlobal('fetch', fetch);
  await provider().chat([{ role: 'user', content: 'hello' }, { role: 'system', content: '<context>hint</context>' }]);
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.systemInstruction).toBeUndefined();
  expect(body.contents[0].parts).toEqual([{ text: 'hello' }, { text: '<context role="system">\n<context>hint</context>\n</context>' }]);
});
it.each(['chat', 'stream'])('preserves thought signatures with late context on %s', async mode => {
  const signed = { candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'example.txt' } }, thoughtSignature: 'opaque-signature' }] }, finishReason: 'STOP' }], usageMetadata: metadata };
  const fetch = vi.fn()
    .mockResolvedValueOnce(mode === 'chat' ? Response.json(signed) : new Response(`data: ${JSON.stringify(signed)}\n\n`))
    .mockResolvedValueOnce(Response.json({ candidates: [candidate] }));
  vi.stubGlobal('fetch', fetch);
  const p = provider();
  const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'stable' }, { role: 'user', content: 'read' }];
  let calls;
  if (mode === 'chat') calls = (await p.chat(messages)).choices[0]?.message.tool_calls;
  else {
    for await (const c of p.chatStream(messages)) {
      if (c.choices[0]?.delta.tool_calls) calls = c.choices[0].delta.tool_calls;
    }
  }
  expect(calls?.[0]).toMatchObject({ thoughtSignature: 'opaque-signature' });
  await p.chat([...messages,
    { role: 'assistant', content: null, tool_calls: calls } as CodeBuddyMessage,
    { role: 'tool', content: 'data', name: 'read_file', tool_call_id: calls?.[0]?.id },
    { role: 'system', content: 'late hint' },
  ]);
  const body = JSON.parse(fetch.mock.calls[1][1].body);
  expect(body.contents.find((c: { role: string }) => c.role === 'model').parts[0]).toMatchObject({ thoughtSignature: 'opaque-signature' });
  expect(body.contents.flatMap((c: { parts: unknown[] }) => c.parts)).toContainEqual({ functionResponse: { name: 'read_file', response: { result: 'data' } } });
});
it('recovers the main instruction after resumed history without promoting contextual blocks', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ candidates: [candidate] }));
  vi.stubGlobal('fetch', fetch);
  await provider().chat([
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'system', content: '<workspace_context>workspace</workspace_context>' },
    { role: 'system', content: 'Main instruction' },
    { role: 'system', content: '<context type="middleware-hint">hint</context>' },
  ]);
  const body = JSON.parse(fetch.mock.calls[0][1].body);
  expect(body.systemInstruction).toEqual({ parts: [{ text: 'Main instruction' }] });
  expect(JSON.stringify(body.contents)).toContain('workspace');
  expect(JSON.stringify(body.contents)).toContain('middleware-hint');
});
it('keeps distinct signed calls in the synthetic stream fallback', async () => {
  const calls = ['first', 'second'].map(name => ({ functionCall: { name, args: {} }, thoughtSignature: `signature-${name}` }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: calls }, finishReason: 'STOP' }] })));
  const emitted = [];
  for await (const chunk of provider().chatStream([{ role: 'user', content: 'read' }])) {
    emitted.push(...(chunk.choices[0]?.delta.tool_calls ?? []));
  }
  expect(emitted).toMatchObject([
    { index: 0, thoughtSignature: 'signature-first' },
    { index: 1, thoughtSignature: 'signature-second' },
  ]);
});
