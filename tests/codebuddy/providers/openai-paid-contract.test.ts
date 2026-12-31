import { afterEach, expect, it, vi } from 'vitest';
import { getExtendedThinking } from '../../../src/agent/extended-thinking.js';
import { CircuitOpenError, getCircuitBreaker, resetCircuitBreaker } from '../../../src/providers/circuit-breaker.js';
import { OpenAIProvider } from '../../../src/providers/openai-provider.js';
import { OpenAICompatProvider } from '../../../src/codebuddy/providers/provider-openai-compat.js';

const model = 'gpt-6.2-sol';
const messages = [{ role: 'user' as const, content: 'Return JSON.' }];
const tool = { name: 'read', description: 'Read', parameters: { type: 'object' as const, properties: {}, required: [] } };
const tools = [{ type: 'function' as const, function: tool }];
const create = () => new OpenAICompatProvider({
  model, apiKey: 'offline', baseURL: 'https://api.openai.com/v1',
  defaultMaxTokens: 256, getCircuitBreakerConfig: () => undefined,
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetCircuitBreaker('provider:https://api.openai.com/v1');
  getExtendedThinking().applyThinkingLevel('off');
});

function capture(sequence: Array<number | 'invalid' | 'incomplete' | 'tool'> = [], id = 'resp_test') {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(String(init.body));
    calls.push({ path, body });
    const usage = { input_tokens: 7, output_tokens: 4, total_tokens: 11 };
    const step = sequence.shift();
    if (typeof step === 'number') return new Response('error', { status: step });
    const probe = body.tools?.[0]?.name === 'get_current_time';
    const events = path !== '/v1/responses'
      ? [{ id: 'msg', model, choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }]
      : step === 'incomplete' || (probe && body.max_output_tokens <= 50)
        ? [{ type: 'response.incomplete', response: { id, usage, incomplete_details: { reason: 'max_output_tokens' } } }]
        : [
          { type: 'response.created', response: { id } },
          body.text && step !== 'tool'
            ? { type: 'response.output_text.delta', delta: step === 'invalid' ? 'bad JSON' : '{"ok":true}' }
            : { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: body.tools[0].name, arguments: '{}' } },
          { type: 'response.completed', response: { id, model, usage } },
        ];
    if (!body.stream) return Response.json({ id: 'msg', model, choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] });
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  return calls;
}

it('keeps the extended thinking object out of OpenAI Chat even with voice options', async () => {
  const calls = capture();
  getExtendedThinking().applyThinkingLevel('high');
  const provider = create();
  await provider.chat(messages, [], { temperature: 0.3 });
  for await (const _chunk of provider.chatStream(messages, [], { temperature: 0.3 })) { /* drain */ }
  expect(calls).toHaveLength(2);
  for (const { body } of calls) {
    expect(body).not.toHaveProperty('thinking');
    expect(body).not.toHaveProperty('temperature');
    expect(body.max_completion_tokens).toBe(256);
  }
});

it('uses Responses for the tool probe and preserves JSON mode for a real turn', async () => {
  const calls = capture();
  const provider = create();
  const supported = await provider.probeToolSupport();
  const result = await provider.chat(messages, tools, { responseFormat: 'json' });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.body).toMatchObject({
    model, tools: [{ name: 'get_current_time' }], tool_choice: 'required', reasoning: { effort: 'low' },
  });
  expect(calls[0]?.body.max_output_tokens).toBeGreaterThan(50);
  expect(JSON.parse(result.choices[0]!.message.content!)).toEqual({ ok: true });
  expect(result.usage?.total_tokens).toBe(11);
  expect(calls.at(-1)?.body.text).toEqual({ format: { type: 'json_object' } });
  expect(supported).toBe(true);
  expect(calls.every(call => call.path === '/v1/responses')).toBe(true);
});

it('does not remember an incomplete tool probe as lack of support', async () => {
  const calls = capture(['incomplete']);
  const provider = create();
  expect(await provider.probeToolSupport()).toBe(false);
  expect(await provider.probeToolSupport()).toBe(true);
  expect(calls).toHaveLength(2);
});

it('repairs invalid JSON without dropping tool calls or retrying HTTP failures as syntax errors', async () => {
  const calls = capture(['invalid', 400, 'tool']);
  const provider = create();
  const options = { responseFormat: 'json' as const };
  await expect(provider.chat(messages, tools, options)).rejects.toMatchObject({ status: 400 });
  expect(JSON.stringify(calls[1]?.body.input)).toContain('bad JSON');
  const result = await provider.chat(messages, tools, options);
  expect(result.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('read');
  expect(calls).toHaveLength(3);
});

it('returns corrected JSON and retains its metadata', async () => {
  const calls = capture(['invalid']);
  const result = await create().chat(messages, tools, { responseFormat: 'json' });
  expect(calls).toHaveLength(2);
  expect(result.id).toBe('resp_test');
  expect(result.choices[0]?.message.content).toBe('{"ok":true}');
});

it('applies the circuit breaker before a Responses request', async () => {
  const calls = capture([400]);
  getCircuitBreaker('provider:https://api.openai.com/v1', { failureThreshold: 1 });
  const provider = create();
  await expect(provider.chat(messages, tools, { circuitBreaker: true })).rejects.toMatchObject({ status: 400 });
  await expect(provider.chat(messages, tools, { circuitBreaker: true })).rejects.toBeInstanceOf(CircuitOpenError);
  expect(calls).toHaveLength(1);
});

it('does not replay a failed stream after emitting text', async () => {
  const fetch = vi.fn(async () => new Response([
    'data: {"type":"response.output_text.delta","delta":"partial"}',
    'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"HTTP 503"}}}',
    '',
  ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', fetch);
  const stream = create().chatStream(messages, tools);
  expect((await stream.next()).value).toMatchObject({ choices: [{ delta: { content: 'partial' } }] });
  await expect(stream.next()).rejects.toThrow(/503/);
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([0, 1])('honors the configured Responses retry limit of %i', async maxRetries => {
  const calls = capture([503, 503]);
  const provider = new OpenAIProvider();
  await provider.initialize({ apiKey: 'offline', model, maxRetries });
  await expect(provider.complete({ messages, tools: [tool] })).rejects.toMatchObject({ status: 503 });
  expect(calls).toHaveLength(maxRetries + 1);
});

it('trims surrounding whitespace from a Responses id', async () => {
  capture([], '  resp_test  ');
  const provider = new OpenAIProvider();
  await provider.initialize({ apiKey: 'offline', model });
  expect((await provider.complete({ messages, tools: [tool] })).id).toBe('resp_test');
});

it.each(['', '   '])('provides a fallback for a blank response id %j', async id => {
  capture([], id);
  const provider = new OpenAIProvider();
  await provider.initialize({ apiKey: 'offline', model });
  expect((await provider.complete({ messages, tools: [tool] })).id).toMatch(/^chatcmpl-/);
});

it('retries transient errors before streaming and carries the tool result to the next turn', async () => {
  const calls = capture([429, 'tool', 503, 'tool']);
  const provider = new OpenAIProvider();
  await provider.initialize({ apiKey: 'offline', model, maxRetries: 1 });
  const result = await provider.complete({ messages, tools: [tool], forceToolUse: true });
  const next = [...messages, { role: 'assistant' as const, content: '', tool_calls: result.toolCalls },
    { role: 'tool' as const, tool_call_id: 'call_1', content: 'answer' }];
  const chunks = [];
  for await (const chunk of provider.stream({ messages: next, tools: [tool] })) chunks.push(chunk);
  expect(chunks.map(c => c.type)).toEqual(['tool_call', 'done']);
  expect(calls).toHaveLength(4);
  expect(calls[0]?.body.tool_choice).toBe('required');
  expect(calls[3]?.body.input).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'function_call', call_id: 'call_1', name: 'read' }),
    { type: 'function_call_output', call_id: 'call_1', output: 'answer' },
  ]));
});

it('also routes ProviderManager tools to Responses in both modes', async () => {
  const calls = capture();
  const provider = new OpenAIProvider();
  await provider.initialize({ apiKey: 'offline', model, baseUrl: 'https://api.openai.com/v1' });
  const result = await provider.complete({ messages, tools: [tool], maxTokens: 64 });
  const chunks = [];
  for await (const c of provider.stream({ messages, tools: [tool], maxTokens: 64 })) chunks.push(c);
  expect(calls.map(c => c.path)).toEqual(['/v1/responses', '/v1/responses']);
  expect(calls.every(c => c.body.max_output_tokens === 64 && c.body.store === false)).toBe(true);
  expect(result.id).toBe('resp_test');
  expect(result.toolCalls[0]?.function.name).toBe('read');
  expect(result.usage.totalTokens).toBe(11);
  expect(result.finishReason).toBe('tool_calls');
  expect(chunks.map(c => c.type)).toEqual(['tool_call', 'done']);
});
