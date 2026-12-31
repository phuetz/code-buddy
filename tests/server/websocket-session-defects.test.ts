import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';

const agents = vi.hoisted(() => [] as Array<{ dispose: ReturnType<typeof vi.fn>; release?: () => void }>);
vi.mock('../../src/server/agent-adapter.js', () => ({
  createServerAgent: vi.fn(async () => {
    const record: (typeof agents)[number] = { dispose: vi.fn() };
    agents.push(record);
    return {
      processUserMessage: async () => [],
      processUserMessageStream: async function* () {
        yield { type: 'content', content: 'partial' };
        await new Promise<void>((resolve) => { record.release = resolve; });
      },
      getChatHistory: () => [],
      getCurrentModel: () => 'mock',
      setModel: () => {},
      setRecoverySessionId: () => {},
      abortCurrentOperation: () => {},
      dispose: record.dispose,
      systemPromptReady: Promise.resolve(),
    };
  }),
  listServerModels: () => [],
  streamAgentDeltas: async function* (agent: { processUserMessageStream(input: string): AsyncIterable<{ content?: string }> }, input: string) {
    for await (const chunk of agent.processUserMessageStream(input)) if (chunk.content) yield chunk.content;
  },
}));

import { createUserToken } from '../../src/server/auth/jwt.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import {
  closeAllConnections,
  registerWebSocketExtension,
  setupWebSocket,
} from '../../src/server/websocket/handler.js';
import { closeDesktopWebSocket, setupDesktopWebSocket } from '../../src/server/websocket/desktop-handler.js';

const SECRET = 'websocket-session-test-secret-32-bytes';
type Frame = { type: string; payload?: Record<string, unknown> };

async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('WebSocket sessions', () => {
  let server: HttpServer;
  let wss: WebSocketServer;
  let base: string;
  const previous = process.env.JWT_SECRET;

  beforeEach(async () => {
    agents.length = 0;
    process.env.JWT_SECRET = SECRET;
    server = createServer();
    const config = { ...DEFAULT_SERVER_CONFIG, host: '127.0.0.1', authEnabled: true, jwtSecret: SECRET,
      websocketEnabled: true, cors: false, logging: false, maxConnections: 2 };
    wss = await setupWebSocket(server, config);
    await setupDesktopWebSocket(server, config);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    closeDesktopWebSocket();
    closeAllConnections();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  });

  const token = (expiresIn?: string) =>
    createUserToken('owner', ['chat', 'tools', 'approvals', 'admin'], SECRET, expiresIn);

  async function open(path: string): Promise<{ ws: WebSocket; events: Frame[] }> {
    const headers = path === '/desktop' ? { Authorization: `Bearer ${token()}` } : {};
    const ws = new WebSocket(`${base}${path}`, { headers });
    const events: Frame[] = [];
    ws.on('message', (data) => events.push(JSON.parse(data.toString()) as Frame));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return { ws, events };
  }

  async function authenticated(expiresIn?: string) {
    const client = await open('/ws');
    client.ws.send(JSON.stringify({ type: 'authenticate', payload: { token: token(expiresIn) } }));
    await until(() => client.events.some((event) => event.type === 'authenticated'));
    return client;
  }

  it('stops an extension from reaching a client whose token expired', async () => {
    let context: { send(m: unknown): boolean; onClose(l: () => void): () => void } | undefined;
    let released = false;
    const unregister = registerWebSocketExtension({ type: 'test.subscribe', handle: async (ctx) => {
      context = ctx as never;
      context!.onClose(() => { released = true; });
    } });
    try {
      // Long enough to authenticate on a cold start, then waited out.
      const client = await authenticated('8s');
      const expired = Date.now() + 8000;
      client.ws.send(JSON.stringify({ type: 'test.subscribe' }));
      await until(() => context !== undefined).catch(() => { throw new Error(JSON.stringify(client.events)); });
      expect(context!.send({ type: 'test.event' })).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, expired - Date.now() + 100));
      expect(context!.send({ type: 'test.event' })).toBe(false);
      client.ws.send(JSON.stringify({ type: 'ping' }));
      await until(() => released);
    } finally {
      unregister();
    }
  }, 20_000);

  it('/desktop refuses a tool restriction it cannot apply and claims no directory', async () => {
    const client = await open('/desktop');
    client.ws.send(JSON.stringify({ type: 'session.start', payload: { prompt: 'x', allowedTools: ['view_file'] } }));
    await until(() => client.events.some((event) => event.type === 'error'));
    expect(agents).toHaveLength(0);

    client.ws.send(JSON.stringify({ type: 'session.start', payload: { prompt: 'x', cwd: '/somewhere', allowedTools: [] } }));
    await until(() => client.events.some((event) => event.type === 'session.update'));
    const updates = client.events.find((event) => event.type === 'session.update')!.payload!.updates as object;
    expect(updates).not.toHaveProperty('cwd');
  });

  it('/desktop reports idle only once a stopped turn has ended, then frees the agent', async () => {
    const client = await open('/desktop');
    client.ws.send(JSON.stringify({ type: 'session.start', payload: { prompt: 'x' } }));
    await until(() => agents[0]?.release !== undefined);
    const sessionId = client.events.find((event) => event.type === 'session.update')!.payload!.sessionId;
    const idle = () => client.events.filter(
      (event) => event.type === 'session.status' && event.payload?.status === 'idle').length;
    client.ws.send(JSON.stringify({ type: 'session.stop', payload: { sessionId } }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(idle()).toBe(0);
    agents[0]!.release!();
    await until(() => idle() === 1);
    client.ws.close();
    await until(() => agents[0]!.dispose.mock.calls.length === 1);
  });

  it('/ws frees the agent of a closed connection', async () => {
    const client = await authenticated();
    client.ws.send(JSON.stringify({ type: 'chat', payload: { message: 'hi', stream: true } }));
    await until(() => agents[0]?.release !== undefined).catch(() => {
      throw new Error(JSON.stringify(client.events));
    });
    client.ws.close();
    agents[0]!.release!();
    await until(() => agents[0]!.dispose.mock.calls.length === 1);
  });

  it('/desktop honours the connection limit', async () => {
    await open('/desktop');
    await open('/desktop');
    await expect(open('/desktop')).rejects.toThrow('503');
  });
});
