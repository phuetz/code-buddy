import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnthropicMessagesProvider } from '../../../src/codebuddy/providers/provider-anthropic-messages.js';
import { AnthropicAdvisor, advisorCostParts, advisorHeartbeats } from '../../../src/codebuddy/providers/anthropic-advisor.js';
import { getAdvisorSettings } from '../../../src/config/advisor-config.js';
import defaults from '../../../src/config/data/advisor.json';
import { ADVISOR_TOOL } from '../../../src/codebuddy/tool-definitions/advisor-tools.js';
import { logger } from '../../../src/utils/logger.js';
import { CodeBuddyClient } from '../../../src/codebuddy/client.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';
const state = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));
vi.mock('../../../src/config/toml-config.js', async original => ({ ...await original<typeof import('../../../src/config/toml-config.js')>(), getConfigManager: () => ({ getConfig: () => ({ advisor: state.config }) }) }));
const executor = 'claude-haiku-5-5';
const reviewer = 'claude-sonnet-5-5';
const input: CodeBuddyMessage[] = [{ role: 'user', content: 'Implement a queue.' }];
const called = { type: 'server_tool_use', name: 'advisor', id: 'srv_1', input: {} };
const result = { type: 'advisor_tool_result', tool_use_id: 'srv_1', content: { type: 'advisor_redacted_result', encrypted_content: 'opaque', stop_reason: 'end_turn' } };
const usage = { input_tokens: 10, output_tokens: 20, iterations: [
  { type: 'message', input_tokens: 10, output_tokens: 20 },
  { type: 'advisor_message', model: reviewer, input_tokens: 100, output_tokens: 200 },
] };
function provider() {
  return new AnthropicMessagesProvider({ apiKey: 'test', baseURL: 'https://api.anthropic.com', model: executor, defaultMaxTokens: 3000 });
}
function transport(content = [called, result, { type: 'text', text: 'Done' }], stop = 'end_turn', stream = false) {
  const captures: { body: Record<string, unknown>; headers: Headers }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    captures.push({ body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    const response = { id: 'test', type: 'message', role: 'assistant', content, model: executor, usage, stop_reason: stop, stop_sequence: null };
    if (!stream) return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
    const events = [ { type: 'message_start', message: { ...response, content: [] } },
      ...content.map((block, index) => ({ type: 'content_block_start', index, content_block: block })),
      { type: 'ping' }, { type: 'message_delta', delta: { stop_reason: stop }, usage }, { type: 'message_stop' } ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  }));
  return captures;
}
beforeEach(() => { state.config = { native_enabled: true }; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
describe('native advisor contract', () => {
  it('serializes the server tool and beta, with no forced tool choice', async () => {
    const requests = transport();
    await provider().chat(input, [ADVISOR_TOOL], { tool_choice: 'required' });
    expect(requests[0]!.body.tools).toEqual([{ type: defaults.tool_type, name: 'advisor', model: reviewer, max_uses: 2, max_tokens: 2048, caching: null }]);
    expect(requests[0]!.body.tool_choice).toBeUndefined();
    expect(requests[0]!.headers.get('anthropic-beta')).toBe(defaults.beta_header);
  });
  it('rejects invalid pairs before a network request', async () => {
    state.config.model = executor;
    state.config.pairs = { ...defaults.pairs, [executor]: [reviewer] };
    const requests = transport();
    await expect(provider().chat(input, [ADVISOR_TOOL])).rejects.toThrow('Invalid advisor pair');
    expect(requests).toHaveLength(0);
  });
  it('keeps disabled requests identical and retains the legacy tool', async () => {
    state.config = {};
    const requests = transport();
    await provider().chat(input, [ADVISOR_TOOL]);
    state.config = { native_enabled: false };
    await provider().chat(input, [ADVISOR_TOOL]);
    expect(requests[0]!.body).toEqual(requests[1]!.body);
    expect(requests[0]!.headers.has('anthropic-beta')).toBe(false);
    expect((requests[0]!.body.tools as Record<string, unknown>[])[0]).toHaveProperty('input_schema');
  });
  it('preserves redacted blocks byte for byte and removes the tool at the conversation cap', async () => {
    state.config.conversation_max_uses = 1;
    const requests = transport(); const p = provider();
    const reply = await p.chat(input, [ADVISOR_TOOL]);
    await p.chat([...input, { ...reply.choices[0]!.message, role: 'assistant' }, { role: 'user', content: 'Continue' }], [ADVISOR_TOOL]);
    expect((requests[1]!.body.messages as { content: unknown }[])[1]!.content).toEqual([called, result, { type: 'text', text: 'Done' }]);
    expect(requests[1]!.body.tools).toBeUndefined();
    expect(requests[1]!.headers.get('anthropic-beta')).toContain(defaults.beta_header);
  });
  it('honors configured error actions and never replaces an exhausted native advisor with the home tool', async () => {
    state.config.error_actions = { ...defaults.error_actions, overloaded: 'disable' };
    const error = { ...result, content: { type: 'advisor_tool_result_error', error_code: 'overloaded' } };
    const requests = transport([called, error, { type: 'text', text: 'Done' }] as never);
    const p = provider();
    const reply = await p.chat(input, [ADVISOR_TOOL]);
    await p.chat([...input, { ...reply.choices[0]!.message, role: 'assistant' }, { role: 'user', content: 'Next' }], [ADVISOR_TOOL]);
    expect(requests[1]!.body.tools).toBeUndefined();
  });
  it('refuses automatic expensive-only pairs rather than silently selecting a paid reviewer', async () => {
    const requests = transport();
    await expect(provider().chat(input, [ADVISOR_TOOL], { model: 'claude-opus-5-5' })).rejects.toThrow('configure advisor.model explicitly');
    expect(requests).toHaveLength(0);
  });
  it('retains the conversation cap after a provider restart with compacted history', async () => {
    state.config.conversation_max_uses = 1;
    const requests = transport();
    const reply = await provider().chat(input);
    const compacted: CodeBuddyMessage[] = [input[0]!, { role: 'assistant', content: 'Summary', anthropic_advisor_state: reply.choices[0]!.message.anthropic_advisor_state }, { role: 'user', content: 'Continue' }];
    const next = provider();
    await next.chat(compacted, [ADVISOR_TOOL]);
    expect(requests[1]!.body.tools).toBeUndefined();
    next.resetConversation();
    await next.chat(input, [ADVISOR_TOOL]);
    expect(requests[2]!.body.tools).toHaveLength(1);
  });
  it('prices both cache write durations and cache reads explicitly', () => {
    const parts = advisorCostParts({ iterations: [{ type: 'advisor_message', model: reviewer,
      input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 100,
      cache_creation_input_tokens: 40, cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 10 } }] }, executor);
    expect(parts[0]!.cost).toBeCloseTo((10 * 2 + 20 * 10 + 100 * 0.1 + 30 * 2.5 + 10 * 4) / 1e6);
  });
  it('retains the pending tool after pause_turn even at the cap', async () => {
    state.config.conversation_max_uses = 1;
    const requests = transport([called], 'pause_turn'); const p = provider();
    const reply = await p.chat(input, [ADVISOR_TOOL]);
    expect(reply.choices[0]!.finish_reason).toBe('pause_turn');
    await p.chat([...input, { ...reply.choices[0]!.message, role: 'assistant' }], [ADVISOR_TOOL]);
    expect(requests[1]!.body.tools).toEqual(requests[0]!.body.tools);
  });
  it.each(Object.keys(defaults.error_actions))('continues after advisor error %s', async error_code => {
    const error = { ...result, content: { type: 'advisor_tool_result_error', error_code } };
    transport([called, error, { type: 'text', text: 'Done without advice' }] as never);
    const reply = await provider().chat(input, [ADVISOR_TOOL]);
    expect(reply.choices[0]!.message.content).toBe('Done without advice');
    expect(reply.choices[0]!.message.anthropic_content?.[1]).toEqual(error);
  });
  it('streams only executor text, preserves opaque results and cumulative iterations', async () => {
    transport(undefined, undefined, true);
    const chunks = [];
    for await (const chunk of provider().chatStream(input, [ADVISOR_TOOL])) chunks.push(chunk);
    expect(chunks.map(c => c.choices[0]?.delta.content ?? '').join('')).toBe('Done');
    expect(chunks.at(-1)?.usage).toMatchObject({ costParts: [ { role: 'executor', model: executor }, { role: 'advisor', model: reviewer } ] });
    expect(chunks.at(-1)?.choices[0]?.delta).toHaveProperty('anthropic_content', [called, result, { type: 'text', text: 'Done' }]);
  });
  it('prices executor and advisor separately without double counting top-level totals', () => {
    const parts = advisorCostParts(usage, executor);
    expect(parts[0]!.cost).toBeCloseTo(0.000011);
    expect(parts[1]!.cost).toBeCloseTo(0.0022);
  });
  it('validates configuration and never chooses an expensive automatic advisor', () => {
    const cfg = getAdvisorSettings();
    for (const model of Object.values(cfg.defaults).filter(Boolean)) expect(cfg.expensive_patterns.some(p => model!.includes(p))).toBe(false);
    expect(() => getAdvisorSettings({ max_tokens: 1 })).toThrow();
    expect(() => getAdvisorSettings({ defaults: { [executor]: 'claude-opus-5-5' } })).toThrow();
  });
  it('warns once only for an explicitly selected expensive advisor', async () => {
    state.config.model = 'claude-opus-5-5';
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    transport();
    await provider().chat(input);
    await provider().chat(input);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('coûteux');
    expect(warn.mock.calls[0]?.[0]).toContain('$');
  });
  it('keeps the home advisor on an OpenAI-compatible endpoint with native enabled', async () => {
    let request: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      request = JSON.parse(String(init.body));
      expect(new Headers(init.headers).has('anthropic-beta')).toBe(false);
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }], model: executor }), { headers: { 'content-type': 'application/json' } });
    }));
    const client = new CodeBuddyClient('test', executor, 'https://compat.example/v1', { enableFallbacks: false, enableCredentialPool: false });
    await client.chat(input, [ADVISOR_TOOL]);
    expect(request.tools).toContainEqual(ADVISOR_TOOL);
  });
  it('keeps silent advisor waits alive without generating text', async () => {
    vi.useFakeTimers();
    let resolve!: (value: IteratorResult<string>) => void;
    const stream = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(r => { resolve = r; }) }) };
    const iterator = advisorHeartbeats(stream, 10);
    const heartbeat = iterator.next();
    await vi.advanceTimersByTimeAsync(10);
    expect(await heartbeat).toEqual({ value: null, done: false });
    resolve({ value: 'resumed', done: false });
    expect(await iterator.next()).toEqual({ value: 'resumed', done: false });
    await iterator.return();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('enables caching only at the configured expected-call threshold', () => {
    state.config.expected_calls = 3;
    expect(new AnthropicAdvisor().prepare(input, [], executor)?.tool?.caching).toEqual({ type: 'ephemeral', ttl: '5m' });
  });
});
