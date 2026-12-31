import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { CodeBuddyClient, type CodeBuddyMessage, type CodeBuddyTool } from '../../../src/codebuddy/client.js';
import { StreamingHandler } from '../../../src/agent/streaming/streaming-handler.js';
import { getExtendedThinking } from '../../../src/agent/extended-thinking.js';

const model = 'claude-sonnet-5-5';
const tool: CodeBuddyTool = { type: 'function', function: {
  name: 'view_file', description: 'Read a file',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
} };
const blocks = [
  { type: 'thinking', thinking: 'réflexion', signature: 'opaque-signed-by-server' },
  { type: 'redacted_thinking', data: 'opaque-redacted' },
  { type: 'text', text: 'Je lis.' },
  { type: 'tool_use', id: 'toolu_1', name: 'view_file', input: { path: 'README.md' } },
];
const usage = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 100,
  cache_creation_input_tokens: 40, cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 10 } };
type Capture = { url: string; body: Record<string, unknown>; raw: string; headers: Headers };

function captureTransport(stream = false): Capture[] {
  const captures: Capture[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body);
    captures.push({ url: String(url), body: JSON.parse(raw), raw, headers: new Headers(init?.headers) });
    const native = String(url).endsWith('/messages');
    if (stream && native && JSON.parse(raw).stream) {
      const events: unknown[] = [{ type: 'message_start', message: { id: 'msg_offline', model, role: 'assistant', type: 'message', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } }];
      blocks.forEach((block, index) => {
        events.push({ type: 'content_block_start', index, content_block: block.type === 'thinking'
          ? { ...block, thinking: '', signature: '' } : block.type === 'text'
            ? { ...block, text: '' } : block.type === 'tool_use' ? { ...block, input: {} } : block });
        if (block.type === 'thinking') {
          events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } });
          events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
        } else if (block.type === 'text') {
          events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } });
        } else if (block.type === 'tool_use') {
          for (const partial_json of ['{"path":', '"README.md"}']) events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } });
        }
        events.push({ type: 'content_block_stop', index });
      });
      events.push({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } });
      events.push({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 7 } });
      events.push({ type: 'message_stop' });
      return new Response(events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_offline' } });
    }
    const compat = { id: 'offline', model, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Je lis.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 151, completion_tokens: 7, total_tokens: 158 } };
    if (stream && JSON.parse(raw).stream) return new Response(`data: ${JSON.stringify({ ...compat, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Je lis.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    return new Response(JSON.stringify(native ? { id: 'msg_offline', model, type: 'message', role: 'assistant', content: blocks, stop_reason: 'tool_use', stop_sequence: null, usage } : compat), { headers: { 'content-type': 'application/json', 'request-id': 'req_offline' } });
  }));
  return captures;
}

function save(name: string, captures: Capture[]): void {
  const dir = process.env.ANTHROPIC_QA_ARTIFACTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(captures.map(({ headers: _headers, ...capture }) => capture), null, 2));
}

function client(baseURL = 'https://api.anthropic.com/v1'): CodeBuddyClient {
  return new CodeBuddyClient('offline-placeholder', model, baseURL, { enableFallbacks: false, enableCredentialPool: false });
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); getExtendedThinking().applyThinkingLevel('off'); });

describe('Anthropic native contract — serialized transport', () => {
  it('keeps the explicit compatibility rollback available', async () => {
    vi.stubEnv('CODEBUDDY_ANTHROPIC_NATIVE', 'false');
    const captures = captureTransport();
    await client().chat([{ role: 'user', content: 'OK' }]);
    expect(captures[0]!.url).toBe('https://api.anthropic.com/v1/chat/completions');
  });

  it.each(['claude-mythos-5', 'claude-mythos-5-1', 'claude-opus-4-7', 'claude-opus-4-8'])(
    'omits sampling on %s', async model => {
      const captures = captureTransport();
      await client().chat([{ role: 'user', content: 'Bonjour' }], [], { model, temperature: 0.3 });
      expect(captures[0]?.body.model).toBe(model);
      expect(captures[0]?.body).not.toHaveProperty('temperature');
    });

  it('omits voice sampling for recent Claude, preserving it on older models', async () => {
    const captures = captureTransport(true);
    const c = client();
    const messages = [{ role: 'user' as const, content: 'Bonjour' }];
    await c.chat(messages, [], { temperature: 0.2 });
    for await (const _chunk of c.chatStream(messages, [], { model: 'claude-haiku-5-5', temperature: 0 })) {
      // Consume the whole Messages stream.
    }
    await c.chat(messages, [], { model: 'claude-sonnet-4-5', temperature: 0.3 });
    expect(captures.map(capture => capture.body.temperature)).toEqual([undefined, undefined, 0.3]);
  });

  it('uses adaptive thinking for new Claude and manual budgets only for supported older models', async () => {
    const captures = captureTransport();
    getExtendedThinking().applyThinkingLevel('high');
    const c = client();
    await c.chat([{ role: 'user', content: 'Réfléchis' }], [], { temperature: 0.3 });
    await c.chat([{ role: 'user', content: 'Réfléchis' }], [], { model: 'claude-sonnet-4-5', maxTokens: 16000 });
    expect(captures[0]!.body.thinking).toEqual({ type: 'adaptive' });
    expect(captures[0]!.body.output_config).toEqual({ effort: 'high' });
    expect(captures[0]!.body.temperature).toBeUndefined();
    expect(captures[1]!.body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
  });

  it('keeps unsupported models free of mid-conversation system roles', async () => {
    const captures = captureTransport();
    await client().chat([{ role: 'system', content: 'STABLE' }, { role: 'user', content: 'OK' }, { role: 'system', content: 'CONTEXT' }], [], { model: 'claude-sonnet-4-5' });
    expect(captures[0]!.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'OK' }] }]);
    expect(captures[0]!.body.system).toEqual([{ type: 'text', text: 'STABLE', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'CONTEXT' }]);
  });

  it('accepts text system blocks without mutating the caller transcript', async () => {
    const captures = captureTransport();
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: [{ type: 'text', text: 'STABLE' }, { type: 'text', text: '- Current date: 2026-10-16' }] },
      { role: 'user', content: 'OK' },
    ];
    const original = structuredClone(messages);
    await client().chat(messages);
    expect(captures[0]!.body.system).toEqual([{ type: 'text', text: 'STABLE', cache_control: { type: 'ephemeral' } }, { type: 'text', text: '- Current date: 2026-10-16' }]);
    expect(messages).toEqual(original);
  });

  it('rejects too many cache boundaries before the transport', async () => {
    const captures = captureTransport();
    const result = client().chat([
      { role: 'system', content: 'STABLE' }, { role: 'user', content: 'OK' },
      { role: 'assistant', content: 'opaque', anthropic_content: Array.from({ length: 4 }, () => ({ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } })) },
      { role: 'user', content: 'Continue' },
    ]);
    // SDK wraps a rejected transport as a connection error, preserving its cause.
    await expect(result).rejects.toThrow();
    expect(captures).toHaveLength(0);
  });

  it('refuses a truncated native stream instead of completing a partial tool call', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"claude-sonnet-5-5","usage":{"input_tokens":1,"output_tokens":0}}}\n\n', { headers: { 'content-type': 'text/event-stream' } })));
    const c = client();
    await expect((async () => { for await (const _chunk of c.chatStream([{ role: 'user', content: 'OK' }])) { /* consume */ } })()).rejects.toThrow('message_stop');
    expect(c.getAnthropicCacheDiagnostics().filter(e => e.kind === 'response')).toHaveLength(0);
  });

  it('honors a pre-aborted request without calling the transport', async () => {
    const captures = captureTransport();
    const controller = new AbortController(); controller.abort();
    await expect(client().chat([{ role: 'user', content: 'OK' }], [], { signal: controller.signal })).rejects.toThrow();
    expect(captures).toHaveLength(0);
  });

  it.each([false, true])('step 5: measures the serialized request and authoritative usage (stream=%s)', async stream => {
    const captures = captureTransport(stream);
    const c = client();
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'STABLE' }, { role: 'user', content: 'Lis' }];
    if (stream) { for await (const _chunk of c.chatStream(messages, [tool])) { /* consume */ } }
    else await c.chat(messages, [tool]);
    const events = c.getAnthropicCacheDiagnostics?.();
    expect(events).toHaveLength(2);
    const request = events![0]!;
    expect(request).toMatchObject({ kind: 'request', model, bodySha256: createHash('sha256').update(captures[0]!.raw).digest('hex'),
      markers: [{ path: 'system[0]', ttl: '5m' }, { path: 'request', ttl: '5m' }] });
    expect(events![1]).toMatchObject({ kind: 'response', responseId: 'msg_offline', requestId: 'req_offline',
      usage: { input_tokens: 11, cache_read_input_tokens: 100, cache_creation_input_tokens: 40, completion_tokens: 7 } });
    expect(JSON.stringify(events)).not.toContain('offline-placeholder');
    expect(JSON.stringify(events)).not.toContain('Je lis.');
    expect(captures[0]!.raw.indexOf('"tools":')).toBeLessThan(captures[0]!.raw.indexOf('"system":'));
    const dir = process.env.ANTHROPIC_QA_ARTIFACTS;
    if (dir) writeFileSync(join(dir, `step-5-${stream ? 'stream' : 'chat'}-metrics.json`), JSON.stringify(events, null, 2));
  });

  it('step 2: marks the stable system BLOCK and enables automatic caching within four markers', async () => {
    const captures = captureTransport();
    const c = client();
    for (const day of ['2026-10-16', '2026-10-17']) {
      await c.chat([
        { role: 'system', content: `IDENTITÉ STABLE\n- Current date: ${day}\n<persistent_memory>état ${day}</persistent_memory>` },
        { role: 'user', content: 'Bonjour' },
        { role: 'system', content: `<lessons_context>leçon ${day}</lessons_context>` },
      ], [tool]);
    }
    save('step-2-system', captures);
    for (const capture of captures) {
      expect(capture.body.cache_control).toEqual({ type: 'ephemeral' });
      expect((capture.body.system as unknown[])[0]).toEqual({ type: 'text', text: 'IDENTITÉ STABLE', cache_control: { type: 'ephemeral' } });
      expect(capture.raw.match(/"cache_control"/g)?.length).toBeLessThanOrEqual(4);
      expect(capture.raw.match(/"cache_control"/g)?.length).toBe(2);
    }
    const prefix = (raw: string) => raw.slice(0, raw.indexOf('"cache_control":{"type":"ephemeral"}') + '"cache_control":{"type":"ephemeral"}'.length);
    expect(prefix(captures[0]!.raw)).toBe(prefix(captures[1]!.raw));
  });

  it('step 1: selects Messages, converts tools/results, preserves signed blocks and R/W/U', async () => {
    const captures = captureTransport();
    const c = client();
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'IDENTITÉ STABLE' }, { role: 'user', content: 'Lis README.md' }];
    const response = await c.chat(messages, [tool]);
    const assistant = response.choices[0]!.message;
    await c.chat([...messages, { ...assistant, role: 'assistant' }, { role: 'tool', tool_call_id: 'toolu_1', content: 'Contenu du fichier' }], [tool]);
    save('step-1-chat', captures);
    expect(captures.map(capture => capture.url)).toEqual(['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages']);
    expect(captures[0]!.headers.get('x-api-key')).toBe('offline-placeholder');
    expect(captures[0]!.headers.get('anthropic-version')).toBe('2023-06-01');
    expect(captures[0]!.body.tools).toEqual([{ name: 'view_file', description: 'Read a file', input_schema: tool.function.parameters }]);
    expect((captures[1]!.body.messages as unknown[]).slice(-2)).toEqual([
      { role: 'assistant', content: blocks },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Contenu du fichier' }] },
    ]);
    expect(response.usage).toMatchObject({ prompt_tokens: 151, completion_tokens: 7, total_tokens: 158,
      cached_tokens: 100, input_tokens: 11, cache_read_input_tokens: 100, cache_creation_input_tokens: 40,
      cache_creation: usage.cache_creation });
  });

  it('step 1: streaming keeps signatures through the real accumulator and counts cumulative usage once', async () => {
    const captures = captureTransport(true);
    const c = client();
    const handler = new StreamingHandler({ trackTokens: false });
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Lis README.md' }];
    const chunks = [];
    for await (const chunk of c.chatStream(messages, [tool])) { chunks.push(chunk); handler.accumulateChunk(chunk); }
    const accumulated = handler.getAccumulatedMessage();
    await c.chat([...messages, { role: 'assistant', content: accumulated.content, tool_calls: accumulated.tool_calls,
      anthropic_content: accumulated.anthropic_content }, { role: 'tool', tool_call_id: 'toolu_1', content: 'fichier' }], [tool]);
    save('step-1-stream', captures);
    expect(captures[0]!.url).toBe('https://api.anthropic.com/v1/messages');
    expect(accumulated.anthropic_content).toEqual(blocks);
    // Cached usage is now exposed separately; it must not be added to prompt usage again.
    expect(handler.getProviderUsage()).toEqual({ promptTokens: 151, completionTokens: 7, cachedTokens: 100 });
    expect(chunks.filter(c => c.usage).at(-1)?.usage).toMatchObject({ cached_tokens: 100, cache_creation_input_tokens: 40, input_tokens: 11 });
  });

  it.each(['https://openrouter.ai/api/v1', 'https://gateway.example/v1', 'https://api.anthropic.com.example/v1'])('keeps compatibility routing for %s', async baseURL => {
    const captures = captureTransport();
    await client(baseURL).chat([{ role: 'user', content: 'OK' }]);
    expect(captures[0]!.url).toBe(`${baseURL}/chat/completions`);
  });
});
