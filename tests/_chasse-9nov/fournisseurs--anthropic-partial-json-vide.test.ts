/**
 * Chasse aux bugs 2026-11-09 — fournisseurs.
 * Flux Anthropic natif : un tool_use sans arguments arrive avec un seul
 * input_json_delta dont partial_json vaut "". Le fournisseur doit rendre un appel
 * d'outil d'input {} (arguments '{}'), pas lever JSON.parse('').
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyClient, type CodeBuddyTool } from '../../src/codebuddy/client.js';
import { StreamingHandler } from '../../src/agent/streaming/streaming-handler.js';

const model = 'claude-sonnet-5-5';
const tool: CodeBuddyTool = { type: 'function', function: {
  name: 'get_todo_list', description: 'List todos',
  parameters: { type: 'object', properties: {} },
} };

function stubEmptyInputToolStream(): void {
  const events: unknown[] = [
    { type: 'message_start', message: { id: 'msg_vide', model, role: 'assistant', type: 'message', content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_todo_list', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ];
  const sse = events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(sse, {
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req_vide' },
  })));
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Anthropic natif — tool_use sans arguments en flux', () => {
  it('rend un appel d\'outil d\'input {} quand partial_json est vide', async () => {
    stubEmptyInputToolStream();
    const c = new CodeBuddyClient('offline-placeholder', model, 'https://api.anthropic.com/v1',
      { enableFallbacks: false, enableCredentialPool: false });
    expect(c.isAnthropicNative()).toBe(true);
    const handler = new StreamingHandler({ trackTokens: false });

    let error: unknown = null;
    try {
      for await (const chunk of c.chatStream([{ role: 'user', content: 'Mes tâches ?' }], [tool])) handler.accumulateChunk(chunk);
    } catch (e) { error = e; }

    expect(error === null ? null : String(error)).toBeNull();
    const accumulated = handler.getAccumulatedMessage();
    expect(accumulated.tool_calls?.[0]).toMatchObject({ id: 'toolu_1', function: { name: 'get_todo_list', arguments: '{}' } });
    expect(accumulated.anthropic_content).toEqual([{ type: 'tool_use', id: 'toolu_1', name: 'get_todo_list', input: {} }]);
  });
});
