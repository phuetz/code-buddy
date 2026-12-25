/** Offline QA: real channel handler, agent, executor and SDK; in-memory HTTP transport. */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import type { BaseChannel, InboundMessage, OutboundMessage } from '../../../src/channels/core.js';
import { InboundRobotGuard, signInboundRobotEvent } from '../../../src/channels/inbound-robot-guard.js';

const root = process.env.QA_ARTIFACTS;
assert(root, 'Set QA_ARTIFACTS to a private QA directory');
mkdirSync(root, { recursive: true });
const mode = process.argv[2] ?? 'control';
const logPath = join(root, `live-${mode}.jsonl`);
const record = (kind: string, fields: Record<string, unknown> = {}) => appendFileSync(logPath, JSON.stringify({ kind, ...fields }) + '\n');
let calls = 0;
let aborts = 0;
const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
const held = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const originalFetch = globalThis.fetch;
const encoder = new TextEncoder();

// The SDK still serializes real requests and supplies its actual abort signal.
// No socket is opened and no external endpoint is permitted by this fixture.
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  assert.equal(url.hostname, '127.0.0.1', 'Unexpected external request refused');
  if (url.pathname.endsWith('/models')) return Response.json({ data: [] });
  assert(url.pathname.endsWith('/chat/completions'), `Unexpected QA path ${url.pathname}`);
  const body = await request.json() as { stream?: boolean; messages: Array<{ role: string; content: unknown }> };
  calls++;
  bodies.push(body);
  const texts = body.messages.filter((entry) => entry.role === 'user').map((entry) => String(entry.content));
  const current = texts.at(-1) ?? '';
  const block = current.match(/QA_BLOCK_[AB]/)?.[0];
  record('sdk-request', { call: calls, qaMarkers: texts.flatMap((text) => text.match(/QA_[A-Z_0-9]+/g) ?? []) });
  const response = `QA_ANSWER_${calls}`;
  if (!body.stream) return Response.json({ choices: [{ message: { role: 'assistant', content: response } }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (block) {
        held.set(block, controller);
        request.signal.addEventListener('abort', () => {
          aborts++;
          record('transport-abort', { block });
          held.delete(block);
          controller.error(new DOMException('QA transport received abort', 'AbortError'));
        }, { once: true });
        return;
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: response }, finish_reason: null }] })}\n\n`));
      controller.enqueue(encoder.encode('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
};

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`QA deadline: ${label}`);
    await delay(20);
  }
}

const { CodeBuddyAgent } = await import('../../../src/agent/codebuddy-agent.js');
const originalDispose = CodeBuddyAgent.prototype.dispose;
let disposals = 0;
CodeBuddyAgent.prototype.dispose = function (options) {
  disposals++;
  record('agent-dispose', { skipSessionLearning: options?.skipSessionLearning === true });
  return originalDispose.call(this, options);
};
let cleanup: (() => void) | undefined;
try {
  if (mode.startsWith('robot-')) {
    const keys = new Map([['qa-a', Buffer.alloc(32, 1)], ['qa-b', Buffer.alloc(32, 2)]]);
    const clock = 1_000_000;
    const event = (id: string, patch = {}) => {
      const value = {
      from: 'qa-a', to: 'qa-b', conversation: 'qa-conversation', eventId: id,
      hop: 1, issuedAt: clock, body: `Hello QA_ROBOT_${id}`, ...patch,
      };
      return signInboundRobotEvent(value, keys.get(value.from) ?? Buffer.alloc(32, 3));
    };
    const guard = (ownId = 'qa-b') => new InboundRobotGuard({ ownId, trustedKeys: keys, statePath: join(root, 'robot-state.json'), now: () => clock });
    const { registerAIMessageHandler, createAuthenticatedInboundRobotIntake, __resetChannelAIHandlerForTests } = await import('../../../src/commands/handlers/channel-handlers.js');
    await registerAIMessageHandler({ onMessage: () => undefined } as unknown as Parameters<typeof registerAIMessageHandler>[0]);
    const channel = {
      type: 'slack', getAllowedUsers: () => ['qa-a', 'qa-b'],
      send: async (message: OutboundMessage) => {
        record('robot-channel-send', { content: message.content });
        return { success: true, timestamp: new Date() };
      },
    } as unknown as BaseChannel;
    const dispatch = async (input: unknown) => {
      const conversation = (input as { conversation?: string }).conversation ?? 'qa-conversation';
      // QA operator explicitly configures these two fixed destinations.
      assert(['qa-conversation', 'other'].includes(conversation));
      const to = (input as { to: string }).to;
      assert(['qa-a', 'qa-b'].includes(to));
      return createAuthenticatedInboundRobotIntake({ guard: guard(to), channel, conversationId: conversation })(input);
    };
    cleanup = __resetChannelAIHandlerForTests;
    if (mode === 'robot-first') {
      for (let i = 0; i < 5; i++) {
        const patch = i % 2 ? { from: 'qa-b', to: 'qa-a' } : {};
        assert.equal((await dispatch(event(String(i), patch))).accepted, true);
      }
      assert.equal(calls, 5);
    } else {
      const denied = [event('sixth'), event('over-hop', { hop: 4 }), event('echo', { from: 'qa-b', to: 'qa-a', body: 'Hello QA_ROBOT_0' }), { ...event('forged'), hop: 2 }, event('own', { from: 'qa-b' }), event('unknown', { from: 'unknown' })];
      for (const value of denied) {
        const result = await dispatch(value);
        assert.equal(result.accepted, false);
        record('guard-refusal-after-restart', result);
      }
      assert.equal(calls, 0);
      assert.equal((await dispatch(event('other-conversation', { conversation: 'other' }))).accepted, true);
      assert.equal(calls, 1);
    }
  } else {
    const { registerAIMessageHandler, __resetChannelAIHandlerForTests } = await import('../../../src/commands/handlers/channel-handlers.js');
    let handler: ((message: InboundMessage, channel: BaseChannel) => Promise<void>) | undefined;
    await registerAIMessageHandler({ onMessage: (value: typeof handler) => { handler = value; } } as Parameters<typeof registerAIMessageHandler>[0]);
    const sent: string[] = [];
    const channel = {
      type: 'slack', getAllowedUsers: () => ['qa-owner'],
      send: async (message: OutboundMessage) => {
        sent.push(message.content ?? '');
        record('channel-send', { content: message.content });
        return { success: true, timestamp: new Date() };
      },
    } as unknown as BaseChannel;
    let id = 0;
    const emit = (content: string, conversation = 'qa-a') => handler!({
      id: `qa-${++id}`, content, channel: { id: conversation, type: 'slack', botId: 'qa-bot' },
      sender: { id: 'qa-owner' }, contentType: 'text', timestamp: new Date(), sessionKey: conversation,
    }, channel);
    cleanup = __resetChannelAIHandlerForTests;
    const first = emit('Hello QA_BLOCK_A');
    await until(() => held.has('QA_BLOCK_A'), 'first provider request');
    const queued = emit('Hello QA_CANCELLED_QUEUED');
    const second = emit('Hello QA_BLOCK_B', 'qa-b');
    await until(() => held.has('QA_BLOCK_B'), 'independent conversation');
    await emit('/stop');
    await Promise.all([first, queued]);
    await until(() => aborts === 1, 'provider abort');
    assert.equal(held.has('QA_BLOCK_B'), true);
    assert(disposals >= 1);
    await emit('Hello QA_FRESH');
    const beforeNew = calls;
    await emit('/new');
    await emit('Hello QA_NEW_HISTORY');
    assert.equal(calls, beforeNew + 1);
    const latestUsers = bodies.at(-1)!.messages.filter((entry) => entry.role === 'user').map((entry) => String(entry.content)).join('\n');
    assert(!latestUsers.includes('QA_FRESH'), 'New session must not contain old user history');
    assert(!bodies.some((body) => body.messages.some((entry) => String(entry.content).includes('QA_CANCELLED_QUEUED'))));
    await emit('/stop', 'qa-b');
    await second;
    await until(() => aborts === 2, 'second provider abort');
    assert.equal(sent.some((text) => text.includes('cancelled by user')), false);
    record('control-proof', { calls, aborts, disposals, newHistoryExcludesPrevious: true, oldQueuedCalls: 0 });
  }
  record('passed', { mode, calls, aborts, disposals });
} finally {
  cleanup?.();
  CodeBuddyAgent.prototype.dispose = originalDispose;
  globalThis.fetch = originalFetch;
}
if (mode === 'control') {
  for (const phase of ['robot-first', 'robot-restarted']) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), phase], { env: process.env, encoding: 'utf8', timeout: 45_000 });
    assert.equal(result.status, 0, `${phase}: ${result.stderr}\n${result.stdout}`);
  }
  const summary = { control: JSON.parse(readFileSync(logPath, 'utf8').trim().split('\n').find((line) => line.includes('control-proof'))!), robotFirst: 5, robotAfterRestartRefusals: 6, robotAfterRestartPositive: 1 };
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}
// Headless QA owns this process; agents and their timers have been disposed above.
process.exit(0);
