import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';

const tmpDir = path.join(os.tmpdir(), `cowork-a2a-polling-${Date.now()}`);

// Keep the real URL policy and transport wrapper, without depending on external DNS.
vi.mock('node:dns/promises', () => ({
  lookup: async () => [{ address: [192, 0, 2, 1].join('.'), family: 4 }],
}));

vi.mock('electron', () => ({
  app: {
    isReady: () => true,
    getPath: () => tmpDir,
  },
}));

vi.mock('../src/main/utils/logger', () => ({
  log: () => {},
  logWarn: () => {},
  logError: () => {},
}));

import { A2ABridge } from '../src/main/a2a/a2a-bridge';
import type { ServerEvent } from '../src/renderer/types';

const AGENT_URL = 'https://example.com/a2a';
const AGENT_NAME = 'TestAgent';

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function makeFetchMock(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: FetchCall[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    for (const [pattern, handler] of Object.entries(routes)) {
      if (url.endsWith(pattern)) return handler();
    }
    return new Response('Not Found', { status: 404 });
  });
  return { fn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const cardBody = {
  name: AGENT_NAME,
  description: 'desc',
  url: AGENT_URL,
  version: '1.0.0',
  skills: [],
};

describe('A2ABridge — task polling (GAP 1)', () => {
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    originalFetch = global.fetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    global.fetch = originalFetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  async function bootstrapBridge(events: ServerEvent[], streaming = false) {
    const bridge = new A2ABridge((e) => events.push(e));
    // First seed the registry by mocking a discover+add flow
    const { fn } = makeFetchMock({
      '/.well-known/agent.json': () => jsonResponse({ ...cardBody, capabilities: { streaming } }),
    });
    global.fetch = fn as unknown as typeof fetch;
    const added = await bridge.add(AGENT_URL);
    expect(added.success).toBe(true);
    return { bridge, agentId: added.agent!.id };
  }

  it('refuses redirects through the production model transport', async () => {
    const { bridge, agentId } = await bootstrapBridge([]);
    const { fn, calls } = makeFetchMock({
      '/tasks/send': () => new Response(null, { status: 302 }),
    });
    global.fetch = fn as unknown as typeof fetch;
    await expect(bridge.invoke(agentId, 'test')).resolves.toMatchObject({
      success: false, error: expect.stringMatching(/redirect refused/i),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe('manual');
  });

  it('expires after persistent network errors and stops polling', async () => {
    vi.useFakeTimers();
    const events: ServerEvent[] = [];
    const { bridge, agentId } = await bootstrapBridge(events);
    const { fn } = makeFetchMock({
      '/tasks/send': () => jsonResponse({ id: 'offline', status: { status: 'working' } }),
      '/tasks/offline': async () => { throw new Error('offline'); },
    });
    global.fetch = fn as unknown as typeof fetch;
    await bridge.invoke(agentId, 'test');
    await vi.advanceTimersByTimeAsync(602_000);
    expect(events.at(-1)).toMatchObject({ payload: { status: 'failed', error: 'Polling timeout (10 min)' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a poll resolving after timeout', async () => {
    vi.useFakeTimers();
    const { bridge, agentId } = await bootstrapBridge([]);
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const { fn } = makeFetchMock({
      '/tasks/send': () => jsonResponse({ id: 'slow', status: { status: 'working' } }),
      '/tasks/slow': () => pending,
    });
    global.fetch = fn as unknown as typeof fetch;
    await bridge.invoke(agentId, 'test');
    await vi.advanceTimersByTimeAsync(602_000);
    finish(jsonResponse({ status: { status: 'completed' } }));
    await vi.advanceTimersByTimeAsync(1);
    expect((await bridge.listTasks())[0]?.status).toBe('failed');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('emits a single update for an immediately-completed task', async () => {
    const events: ServerEvent[] = [];
    const { bridge, agentId } = await bootstrapBridge(events);

    const { fn } = makeFetchMock({
      '/tasks/send': () =>
        jsonResponse({
          id: 'task-1',
          status: { status: 'completed', timestamp: Date.now() },
          messages: [
            { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
            { role: 'agent', parts: [{ type: 'text', text: 'pong' }] },
          ],
        }),
    });
    global.fetch = fn as unknown as typeof fetch;

    const result = await bridge.invoke(agentId, 'hi');
    expect(result.success).toBe(true);
    expect(result.taskId).toBe('task-1');
    expect(result.status).toBe('completed');

    const updates = events.filter((e) => e.type === 'a2a.task.update');
    expect(updates).toHaveLength(1);
    expect(updates[0].payload.status).toBe('completed');
    expect(updates[0].payload.result).toBe('pong');
  });

  it('polls a working task until terminal state', async () => {
    vi.useFakeTimers();
    const events: ServerEvent[] = [];
    const { bridge, agentId } = await bootstrapBridge(events);

    let pollCount = 0;
    const { fn } = makeFetchMock({
      '/tasks/send': () =>
        jsonResponse({ id: 'task-2', status: { status: 'submitted' } }),
      '/tasks/task-2': () => {
        pollCount++;
        if (pollCount === 1) {
          return jsonResponse({
            id: 'task-2',
            status: { status: 'working' },
          });
        }
        return jsonResponse({
          id: 'task-2',
          status: { status: 'completed' },
          messages: [
            { role: 'agent', parts: [{ type: 'text', text: 'done' }] },
          ],
        });
      },
    });
    global.fetch = fn as unknown as typeof fetch;

    const invokePromise = bridge.invoke(agentId, 'hi');
    await invokePromise;

    // Advance through 2 poll intervals
    await vi.advanceTimersByTimeAsync(2100);
    await vi.advanceTimersByTimeAsync(2100);
    // Allow the async fetch.then to settle
    await Promise.resolve();
    await Promise.resolve();

    const updates = events.filter((e) => e.type === 'a2a.task.update');
    const statuses = updates.map((u) => u.payload.status);
    expect(statuses[0]).toBe('submitted');
    expect(statuses).toContain('working');
    expect(statuses[statuses.length - 1]).toBe('completed');
  });

  it('cancelTask POSTs and emits canceled status', async () => {
    const events: ServerEvent[] = [];
    const { bridge, agentId } = await bootstrapBridge(events);

    const { fn, calls } = makeFetchMock({
      '/tasks/send': () =>
        jsonResponse({ id: 'task-3', status: { status: 'working' } }),
      '/tasks/task-3': () =>
        jsonResponse({ id: 'task-3', status: { status: 'working' } }),
      '/tasks/task-3/cancel': () => jsonResponse({ ok: true }),
    });
    global.fetch = fn as unknown as typeof fetch;

    await bridge.invoke(agentId, 'long-running');
    const result = await bridge.cancelTask(agentId, 'task-3');
    expect(result.success).toBe(true);

    const cancelCall = calls.find((c) => c.url.endsWith('/tasks/task-3/cancel'));
    expect(cancelCall).toBeTruthy();
    expect(cancelCall!.init?.method).toBe('POST');

    const updates = events.filter((e) => e.type === 'a2a.task.update');
    expect(updates[updates.length - 1].payload.status).toBe('canceled');
  });

  it.each(['cancel', 'remove'] as const)('ignores a pending SSE read after %s', async (action) => {
    const events: ServerEvent[] = [];
    const { bridge, agentId } = await bootstrapBridge(events, true);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; },
    }));
    // Simulate a transport that ignores cancellation and still completes its read.
    const reader = response.body!.getReader();
    vi.spyOn(reader, 'cancel').mockResolvedValue(undefined);
    vi.spyOn(response.body!, 'getReader').mockReturnValue(reader);
    const { fn } = makeFetchMock({
      '/tasks/send': () => jsonResponse({ id: 'late', status: { status: 'submitted' } }),
      '/tasks/late/stream': () => response,
      '/tasks/late/cancel': () => jsonResponse({ ok: true }),
    });
    global.fetch = fn as unknown as typeof fetch;
    await bridge.invoke(agentId, 'test');
    const send = (status: string) => stream.enqueue(
      new TextEncoder().encode(`data: ${JSON.stringify({ status: { status } })}\n\n`)
    );
    send('working');
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ payload: { status: 'working' } }));
    const stopped = action === 'cancel' ? await bridge.cancelTask(agentId, 'late') : await bridge.remove(agentId);
    expect(stopped.success).toBe(true);
    const count = events.length;
    send('completed');
    stream.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await bridge.listTasks())[0]?.status).toBe(action === 'cancel' ? 'canceled' : 'working');
    expect(events).toHaveLength(count);
  });

  it.each(['eof', 'null', 'undefined'] as const)('polls after a nonterminal stream ends with %s', async reason => {
    vi.useFakeTimers();
    const { bridge, agentId } = await bootstrapBridge([], true);
    const { fn } = makeFetchMock({
      '/tasks/send': () => jsonResponse({ id: 'lost', status: { status: 'working' } }),
      '/tasks/lost/stream': () => {
        if (reason !== 'eof') return Promise.reject(reason === 'null' ? null : undefined);
        return new Response('data: {"status":{"status":"working"}}\n\n');
      },
      '/tasks/lost': () => jsonResponse({ status: { status: 'completed' } }),
    });
    global.fetch = fn as unknown as typeof fetch;
    await bridge.invoke(agentId, 'test');
    await vi.advanceTimersByTimeAsync(4100);
    expect((await bridge.listTasks())[0]?.status).toBe('completed');
    expect(fn).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops monitoring before a slow, unsuccessful cancellation returns', async () => {
    vi.useFakeTimers();
    const { bridge, agentId } = await bootstrapBridge([], true);
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; }, cancel,
    }));
    const { fn, calls } = makeFetchMock({
      '/tasks/send': () => jsonResponse({ id: 'slow', status: { status: 'working' } }),
      '/tasks/slow/stream': () => response,
      '/tasks/slow/cancel': () => pending,
      '/tasks/slow': () => jsonResponse({ status: { status: 'completed' } }),
    });
    global.fetch = fn as unknown as typeof fetch;
    await bridge.invoke(agentId, 'test');
    await vi.advanceTimersByTimeAsync(1);
    const request = bridge.cancelTask(agentId, 'slow');
    await vi.advanceTimersByTimeAsync(1);
    stream.error(new Error('stream disconnected'));
    await vi.advanceTimersByTimeAsync(2100);
    finish(jsonResponse({}, 503));
    expect((await request).success).toBe(false);
    await vi.advanceTimersByTimeAsync(2100);
    expect.soft(calls.filter(call => call.url.endsWith('/tasks/slow'))).toHaveLength(0);
    expect.soft(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
    expect((await bridge.listTasks())[0]?.status).not.toBe('canceled');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the reader on a terminal event without polling', async () => {
    vi.useFakeTimers();
    const { bridge, agentId } = await bootstrapBridge([], true);
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"status":{"status":"completed"}}\n\n'));
      }, cancel,
    }));
    const { fn } = makeFetchMock({
      '/tasks/send': () => jsonResponse({ id: 'end', status: { status: 'working' } }),
      '/tasks/end/stream': () => response,
    });
    global.fetch = fn as unknown as typeof fetch;
    await bridge.invoke(agentId, 'test');
    await vi.advanceTimersByTimeAsync(4100);
    expect((await bridge.listTasks())[0]?.status).toBe('completed');
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('falls back to polling when SSE stream returns non-OK', async () => {
    // Streaming agent — SSE attempt will 503, bridge must fall back to /tasks/:id polling.
    const events: ServerEvent[] = [];
    const bridge = new A2ABridge((e) => events.push(e));
    const streamingCard = {
      ...cardBody,
      capabilities: { streaming: true, pushNotifications: false },
    };
    {
      const { fn } = makeFetchMock({
        '/.well-known/agent.json': () => jsonResponse(streamingCard),
      });
      global.fetch = fn as unknown as typeof fetch;
    }
    const added = await bridge.add(AGENT_URL);
    expect(added.success).toBe(true);
    const agentId = added.agent!.id;

    let pollCount = 0;
    const { fn } = makeFetchMock({
      '/tasks/send': () =>
        jsonResponse({ id: 'task-sse', status: { status: 'working' } }),
      '/tasks/task-sse/stream': () =>
        new Response('Service Unavailable', { status: 503 }),
      '/tasks/task-sse': () => {
        pollCount++;
        return jsonResponse({
          id: 'task-sse',
          status: { status: 'completed' },
          messages: [{ role: 'agent', parts: [{ type: 'text', text: 'streamed' }] }],
        });
      },
    });
    global.fetch = fn as unknown as typeof fetch;

    vi.useFakeTimers();
    await bridge.invoke(agentId, 'go');
    // Let the SSE attempt fail and fall back to polling, then advance once.
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(2100);
    await Promise.resolve();

    const updates = events.filter((e) => e.type === 'a2a.task.update');
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(updates[updates.length - 1].payload.status).toBe('completed');
    expect(pollCount).toBeGreaterThan(0);
  });

  it('listTasks returns submitted tasks sorted by recency', async () => {
    const events: ServerEvent[] = [];
    const { bridge, agentId } = await bootstrapBridge(events);

    const { fn } = makeFetchMock({
      '/tasks/send': () =>
        jsonResponse({
          id: `task-${Date.now()}`,
          status: { status: 'completed' },
        }),
    });
    global.fetch = fn as unknown as typeof fetch;

    await bridge.invoke(agentId, 'first');
    await new Promise((r) => setTimeout(r, 5));
    await bridge.invoke(agentId, 'second');

    const list = await bridge.listTasks();
    expect(list.length).toBe(2);
    expect(list[0].startedAt).toBeGreaterThanOrEqual(list[1].startedAt);
  });
});
