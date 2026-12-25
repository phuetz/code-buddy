import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';

const agentMock = vi.hoisted(() => ({
  streamCalls: [] as Array<{ input: string; options: Record<string, unknown> | undefined }>,
}));

vi.mock('../../src/server/agent-adapter.js', () => ({
  createServerAgent: vi.fn(async () => ({
    processUserMessage: vi.fn(async () => []),
    processUserMessageStream: vi.fn(async function* () {}),
    getChatHistory: () => [],
    getCurrentModel: () => 'mock-model',
    setModel: vi.fn(),
    setRecoverySessionId: vi.fn(),
    abortCurrentOperation: vi.fn(),
    executeToolByName: vi.fn(),
    systemPromptReady: Promise.resolve(),
  })),
  listServerModels: vi.fn(() => []),
  runAgentCompletion: vi.fn(),
  streamAgentDeltas: vi.fn(async function* (
    _agent: unknown,
    input: string,
    options?: Record<string, unknown>,
  ) {
    agentMock.streamCalls.push({ input, options });
    yield 'ok';
  }),
}));

import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { generateToken } from '../../src/server/auth/jwt.js';
import { closeAllConnections, setupWebSocket } from '../../src/server/websocket/handler.js';
import { wireLocationBridge } from '../../src/server/websocket/location-bridge.js';
import {
  SharedLocationStore,
  getSharedLocationStore,
  resetSharedLocationStoreForTests,
} from '../../src/location/shared-location-store.js';
import * as companionTurn from '../../src/companion/companion-turn.js';
import { logger } from '../../src/utils/logger.js';

const JWT_SECRET = 'location-websocket-test-secret-not-a-real-one';
// Fictitious position: Place Bellecour, Lyon.
const LYON = { lat: 45.757814, lon: 4.832011 };

interface Frame {
  type: string;
  requestId?: string;
  payload?: Record<string, unknown>;
  error?: { code?: string };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for WebSocket condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

interface Client {
  ws: WebSocket;
  frames: Frame[];
  send(type: string, payload?: unknown, requestId?: string): void;
  next(type: string, from?: number): Promise<Frame>;
}

function liveUpdate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    lat: LYON.lat,
    lon: LYON.lon,
    accuracyM: 20,
    capturedAt: new Date(now - 30_000).toISOString(),
    mode: 'live',
    expiresAt: new Date(now + 30 * 60_000).toISOString(),
    ...overrides,
  };
}

describe('bmp.location.* over /ws', () => {
  let server: HttpServer;
  let wss: WebSocketServer;
  let url: string;
  let unwire: (() => void) | undefined;
  let previousSecret: string | undefined;
  const clients: WebSocket[] = [];

  beforeEach(async () => {
    agentMock.streamCalls.length = 0;
    previousSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = JWT_SECRET;
    resetSharedLocationStoreForTests();
    server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    wss = await setupWebSocket(server, {
      ...DEFAULT_SERVER_CONFIG,
      port: 0,
      host: '127.0.0.1',
      authEnabled: true,
      jwtSecret: JWT_SECRET,
      websocketEnabled: true,
      cors: false,
      corsOrigins: '*',
      logging: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    unwire?.();
    unwire = undefined;
    for (const ws of clients.splice(0)) ws.terminate();
    closeAllConnections();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetSharedLocationStoreForTests();
    vi.restoreAllMocks();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  async function open(auth?: { sub: string; scopes: string[] }): Promise<Client> {
    const ws = new WebSocket(url);
    clients.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await waitUntil(() => frames.some((f) => f.type === 'connected'));
    const client: Client = {
      ws,
      frames,
      send(type, payload = {}, requestId) {
        ws.send(JSON.stringify({ type, payload, ...(requestId ? { requestId } : {}) }));
      },
      async next(type, from = 0) {
        await waitUntil(() => frames.slice(from).some((f) => f.type === type));
        return frames.slice(from).find((f) => f.type === type)!;
      },
    };
    if (auth) {
      const token = generateToken({ sub: auth.sub, scopes: auth.scopes, type: 'user' }, JWT_SECRET, '1h');
      client.send('authenticate', { token });
      await client.next('authenticated');
    }
    return client;
  }

  async function chat(client: Client, message: string): Promise<void> {
    const before = agentMock.streamCalls.length;
    const from = client.frames.length;
    client.send('chat', { message, stream: true, assistant: 'agent' });
    await client.next('stream_end', from);
    expect(agentMock.streamCalls.length).toBe(before + 1);
  }

  it('acks a valid update, injects it into the next agent turn, and removes it on stop', async () => {
    unwire = wireLocationBridge();
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });

    const update = liveUpdate();
    phone.send('bmp.location.update', update, 'req-1');
    const ack = await phone.next('bmp.location.ack');
    expect(ack.requestId).toBe('req-1');
    expect(ack.payload).toEqual({
      capturedAt: new Date(update.capturedAt as string).toISOString(),
      expiresAt: new Date(update.expiresAt as string).toISOString(),
    });

    await chat(phone, 'où suis-je ?');
    const withLocation = agentMock.streamCalls.at(-1)!;
    expect(withLocation.input).toBe('où suis-je ?');
    expect(String(withLocation.options?.locationContext)).toContain('lat: 45.758');
    expect(String(withLocation.options?.locationContext)).toContain('lon: 4.832');
    expect(String(withLocation.options?.locationContext)).not.toContain('45.7578');

    const from = phone.frames.length;
    phone.send('bmp.location.stop', {}, 'req-2');
    const stopped = await phone.next('bmp.location.stopped', from);
    expect(stopped).toMatchObject({ requestId: 'req-2', payload: { reason: 'user' } });
    expect(getSharedLocationStore().size).toBe(0);

    await chat(phone, 'et maintenant ?');
    expect(agentMock.streamCalls.at(-1)!.options).not.toHaveProperty('locationContext');
  });

  it('keeps the position per identity: a second connection of the same user sees it, another user does not', async () => {
    unwire = wireLocationBridge();
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    await phone.next('bmp.location.ack');

    const sameUser = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    await chat(sameUser, 'où suis-je ?');
    expect(agentMock.streamCalls.at(-1)!.options).toHaveProperty('locationContext');

    const otherUser = await open({ sub: 'someone-else', scopes: ['chat'] });
    await chat(otherUser, 'où suis-je ?');
    expect(agentMock.streamCalls.at(-1)!.options).not.toHaveProperty('locationContext');

    // Closing the phone socket does not erase a live share.
    phone.ws.close();
    await waitUntil(() => phone.ws.readyState === WebSocket.CLOSED);
    await chat(sameUser, 'toujours là ?');
    expect(agentMock.streamCalls.at(-1)!.options).toHaveProperty('locationContext');
  });

  it('rejects an invalid update and keeps the previous valid position', async () => {
    unwire = wireLocationBridge();
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    await phone.next('bmp.location.ack');

    const from = phone.frames.length;
    phone.send('bmp.location.update', liveUpdate({ accuracyM: 9_000 }), 'bad');
    const rejected = await phone.next('bmp.location.rejected', from);
    expect(rejected).toMatchObject({ requestId: 'bad', payload: { reason: 'accuracy_too_low' } });
    expect(getSharedLocationStore().get('user:Auteur-test')?.lat).toBe(LYON.lat);
  });

  it('refuses a connection without the chat scope and an unauthenticated one', async () => {
    unwire = wireLocationBridge();
    const noScope = await open({ sub: 'reader', scopes: ['avatar:read'] });
    noScope.send('bmp.location.update', liveUpdate());
    expect((await noScope.next('bmp.location.rejected')).payload).toEqual({ reason: 'forbidden' });

    const anonymous = await open();
    anonymous.send('bmp.location.update', liveUpdate());
    await waitUntil(() =>
      anonymous.frames.some((f) => f.type === 'bmp.location.rejected' || f.type === 'error'),
    );
    expect(anonymous.frames.some((f) => f.type === 'bmp.location.ack')).toBe(false);
    expect(getSharedLocationStore().size).toBe(0);
  });

  it('tells every open connection of the identity when the share expires', async () => {
    let fire: (() => void) | undefined;
    const store = new SharedLocationStore({
      scheduleExpiry: (callback) => {
        fire = callback;
        return () => {
          fire = undefined;
        };
      },
    });
    unwire = wireLocationBridge(store);
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    await phone.next('bmp.location.ack');

    const from = phone.frames.length;
    fire?.();
    const stopped = await phone.next('bmp.location.stopped', from);
    expect(stopped.payload).toEqual({ reason: 'expired' });
    expect(store.size).toBe(0);
  });

  it('never writes coordinates to the logs', async () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(logger, level),
    );
    unwire = wireLocationBridge();
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    await phone.next('bmp.location.ack');
    phone.send('bmp.location.update', liveUpdate({ lat: 200 }));
    await phone.next('bmp.location.rejected');
    await chat(phone, 'où suis-je ?');
    phone.send('bmp.location.stop', {});
    await phone.next('bmp.location.stopped');

    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(logged).not.toContain('45.75');
    expect(logged).not.toContain('4.83');
  });

  it('injects the position into a non-streaming agent turn too (single chat_response)', async () => {
    unwire = wireLocationBridge();
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    await phone.next('bmp.location.ack');

    const from = phone.frames.length;
    phone.send('chat', { message: 'où suis-je ?', stream: false, assistant: 'agent' });
    const response = await phone.next('chat_response', from);
    expect(response.payload).toMatchObject({ content: 'ok', finishReason: 'stop' });
    expect(phone.frames.slice(from).some((f) => f.type === 'stream_start')).toBe(false);
    const call = agentMock.streamCalls.at(-1)!;
    expect(call.input).toBe('où suis-je ?');
    expect(String(call.options?.locationContext)).toContain('lat: 45.758');

    phone.send('bmp.location.stop', {});
    await phone.next('bmp.location.stopped');
    const fromAfter = phone.frames.length;
    phone.send('chat', { message: 'et maintenant ?', stream: false, assistant: 'agent' });
    await phone.next('chat_response', fromAfter);
    expect(agentMock.streamCalls.at(-1)!.options).not.toHaveProperty('locationContext');
  });

  it('passes the position to the companion turn as turnContext, and drops it after stop', async () => {
    unwire = wireLocationBridge();
    const turnSpy = vi
      .spyOn(companionTurn, 'runCompanionTurn')
      .mockResolvedValue({ text: 'Tu es près de Bellecour.', kind: 'text' });
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    await phone.next('bmp.location.ack');

    const from = phone.frames.length;
    phone.send('chat', { message: 'où suis-je ?', stream: false, assistant: 'companion' });
    await phone.next('chat_response', from);
    expect(turnSpy).toHaveBeenCalledTimes(1);
    expect(turnSpy.mock.calls[0]?.[0]).toBe('où suis-je ?');
    const first = turnSpy.mock.calls[0]?.[1]?.turnContext;
    expect(String(first)).toContain('lat: 45.758');
    expect(String(first)).not.toContain('45.7578');
    // The agent path is not used for a companion turn.
    expect(agentMock.streamCalls).toHaveLength(0);

    phone.send('bmp.location.stop', {});
    await phone.next('bmp.location.stopped');
    const fromAfter = phone.frames.length;
    phone.send('chat', { message: 'et maintenant ?', stream: false, assistant: 'companion' });
    await phone.next('chat_response', fromAfter);
    expect(turnSpy).toHaveBeenCalledTimes(2);
    expect(turnSpy.mock.calls[1]?.[1]).not.toHaveProperty('turnContext');
  });

  it('is absent when the bridge is not wired', async () => {
    const phone = await open({ sub: 'Auteur-test', scopes: ['chat'] });
    phone.send('bmp.location.update', liveUpdate());
    const error = await phone.next('error');
    expect(error.error?.code).toBeDefined();
    expect(getSharedLocationStore().size).toBe(0);
    await chat(phone, 'où suis-je ?');
    expect(agentMock.streamCalls.at(-1)!.options).not.toHaveProperty('locationContext');
  });
});
