/**
 * Position partagée + reprise de session (`sessionId`) sur /ws.
 *
 * La reprise de session passe par `runBoundAgentTurn` sous `enqueueSessionTurn` :
 * le bloc <location_context> doit atteindre l'agent pour ce tour seulement,
 * et rien de la position ne doit être écrit dans la session persistée.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { drainSessionTurnQueueForTests } from '../../src/server/mobile/resume-sessions.js';
import { removeTmpDirStrict } from '../helpers/tmp.js';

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
    exportConversationState: vi.fn(() => ({ messages: [], chatHistory: [] })),
    importConversationState: vi.fn(),
    addToHistory: vi.fn(),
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

import { SessionStore } from '../../src/persistence/session-store.js';
import { createUserToken } from '../../src/server/auth/jwt.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { closeAllConnections, setupWebSocket } from '../../src/server/websocket/handler.js';
import { wireLocationBridge } from '../../src/server/websocket/location-bridge.js';
import { resetSharedLocationStoreForTests } from '../../src/location/shared-location-store.js';

const SECRET = 'location-resume-test-secret-not-a-real-one';
// Fictitious position: Place Bellecour, Lyon.
const LYON = { lat: 45.757814, lon: 4.832011 };

type Frame = { type: string; payload?: Record<string, unknown>; error?: { code?: string } };

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('bmp.location.* with a resumed session', () => {
  let server: HttpServer;
  let wss: WebSocketServer;
  let url: string;
  let sessionsDir: string;
  let store: SessionStore;
  let unwire: (() => void) | undefined;
  const clients: WebSocket[] = [];
  const saved: Record<string, string | undefined> = {};
  const ENV = ['JWT_SECRET', 'CODEBUDDY_SESSIONS_DIR', 'CODEBUDDY_RECENTS_INDEX', 'CODEBUDDY_COWORK_DB'];

  beforeEach(async () => {
    agentMock.streamCalls.length = 0;
    for (const key of ENV) saved[key] = process.env[key];
    sessionsDir = mkdtempSync(path.join(os.tmpdir(), 'cb-ws-location-resume-'));
    mkdirSync(sessionsDir, { recursive: true });
    process.env.CODEBUDDY_SESSIONS_DIR = sessionsDir;
    process.env.CODEBUDDY_RECENTS_INDEX = path.join(sessionsDir, 'recents-index.json');
    process.env.CODEBUDDY_COWORK_DB = path.join(sessionsDir, 'missing-cowork.db');
    process.env.JWT_SECRET = SECRET;
    resetSharedLocationStoreForTests();
    store = new SessionStore({ useSQLite: false });
    server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    wss = await setupWebSocket(server, {
      ...DEFAULT_SERVER_CONFIG,
      port: 0,
      host: '127.0.0.1',
      authEnabled: true,
      jwtSecret: SECRET,
      websocketEnabled: true,
      cors: false,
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
    await drainSessionTurnQueueForTests();
    resetSharedLocationStoreForTests();
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    removeTmpDirStrict(sessionsDir);
  });

  async function authedClient(userId: string): Promise<{ ws: WebSocket; frames: Frame[] }> {
    const ws = new WebSocket(url);
    clients.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'authenticate', payload: { token: createUserToken(userId, ['chat'], SECRET) } }));
    await waitUntil(() => frames.some((f) => f.type === 'authenticated'));
    return { ws, frames };
  }

  it('sends the position to the resumed turn only, and never persists it in the session', async () => {
    unwire = wireLocationBridge();
    const session = await store.createSession('Session de Alice');
    session.metadata = { ownerUserId: 'alice', handoffSource: 'cli' };
    session.messages = [
      { type: 'user', content: 'Message initial', timestamp: '2026-10-26T10:00:00.000Z' },
      { type: 'assistant', content: 'Réponse initiale', timestamp: '2026-10-26T10:00:01.000Z' },
    ];
    await store.saveSession(session);

    const { ws, frames } = await authedClient('alice');
    const now = Date.now();
    ws.send(JSON.stringify({
      type: 'bmp.location.update',
      payload: {
        lat: LYON.lat,
        lon: LYON.lon,
        accuracyM: 20,
        capturedAt: new Date(now - 30_000).toISOString(),
        mode: 'live',
        expiresAt: new Date(now + 30 * 60_000).toISOString(),
      },
    }));
    await waitUntil(() => frames.some((f) => f.type === 'bmp.location.ack'));

    ws.send(JSON.stringify({
      type: 'chat',
      payload: { message: 'où suis-je ?', sessionId: session.id, stream: true, assistant: 'agent' },
    }));
    await waitUntil(() => frames.some((f) => f.type === 'stream_end'));
    const withLocation = agentMock.streamCalls.at(-1)!;
    expect(String(withLocation.options?.locationContext)).toContain('lat: 45.758');
    expect(String(withLocation.options?.locationContext)).not.toContain('45.7578');

    await waitUntil(async () => (await store.loadSession(session.id))?.messages.length === 4);
    const reloaded = await store.loadSession(session.id);
    const persisted = JSON.stringify(reloaded);
    expect(persisted).not.toContain('location_context');
    expect(persisted).not.toContain('45.75');
    expect(persisted).not.toContain('4.832');

    // After stop, the next resumed turn carries nothing.
    ws.send(JSON.stringify({ type: 'bmp.location.stop', payload: {} }));
    await waitUntil(() => frames.some((f) => f.type === 'bmp.location.stopped'));
    const from = frames.length;
    ws.send(JSON.stringify({
      type: 'chat',
      payload: { message: 'et maintenant ?', sessionId: session.id, stream: false, assistant: 'agent' },
    }));
    await waitUntil(() => frames.slice(from).some((f) => f.type === 'chat_response'));
    expect(agentMock.streamCalls.at(-1)!.options).not.toHaveProperty('locationContext');
  });
});
