/**
 * The native Gemini stream emitted every `functionCall` of a response with
 * `tool_calls[0].index = 0`. The stream reducer merges deltas by index and
 * concatenates their strings, so two parallel calls became ONE call named
 * `view_filesearch` with arguments `{"path":"/a"}{"query":"b"}`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyClient } from '../../../src/codebuddy/client.js';
import { reduceStreamChunk } from '../../../src/agent/streaming/message-reducer.js';

function sseResponse(payload: unknown): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('Gemini native stream with parallel function calls', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps two calls of one response as two distinct tool calls', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse({
          candidates: [
            {
              content: {
                parts: [
                  { functionCall: { name: 'view_file', args: { path: '/a' } } },
                  { functionCall: { name: 'search', args: { query: 'b' } } },
                ],
              },
              finishReason: 'STOP',
            },
          ],
        })
      )
    );
    const client = new CodeBuddyClient(
      'test-key',
      'gemini-2.0-flash',
      'https://generativelanguage.googleapis.com/v1beta'
    );
    const tools = ['view_file', 'search'].map((name) => ({
      type: 'function' as const,
      function: { name, description: name, parameters: { type: 'object', properties: {} } },
    }));

    let acc: Record<string, unknown> = {};
    for await (const chunk of client.chatStream([{ role: 'user', content: 'x' }], tools)) {
      acc = reduceStreamChunk(acc, chunk as never) as Record<string, unknown>;
    }

    const calls = acc.tool_calls as Array<{
      id: string;
      function: { name: string; arguments: string };
    }>;
    expect(calls.map((c) => c.function.name)).toEqual(['view_file', 'search']);
    expect(calls.map((c) => JSON.parse(c.function.arguments))).toEqual([
      { path: '/a' },
      { query: 'b' },
    ]);
    expect(new Set(calls.map((c) => c.id)).size).toBe(2);
  });
});
