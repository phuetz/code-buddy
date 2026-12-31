import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { type WebSocketServer } from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setupWebSocket } from '../../src/server/websocket/handler.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { createUserToken } from '../../src/server/auth/jwt.js';

const secret = 'synthetic-websocket-security-secret-32';
type Frame = { type: string; error?: { code: string } };
let server: Server;
let wss: WebSocketServer;
let url: string;
beforeEach(async () => {
  vi.stubEnv('JWT_SECRET', secret);
  vi.stubEnv('CODEBUDDY_MOBILE_PWA', 'false');
  server = createServer();
  wss = await setupWebSocket(server, {
    ...DEFAULT_SERVER_CONFIG,
    jwtSecret: secret,
    authEnabled: true,
    maxConnections: 2,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
});
afterEach(async () => {
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
});
async function connect(authenticate = false) {
  const ws = new WebSocket(url);
  const frames: Frame[] = [];
  ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  await vi.waitFor(() => expect(frames.some((f) => f.type === 'connected')).toBe(true), {
    timeout: 5000,
  });
  if (authenticate) {
    ws.send(
      JSON.stringify({
        type: 'authenticate',
        payload: { token: createUserToken('test', ['chat'], secret) },
      })
    );
    await vi.waitFor(() => expect(frames.some((f) => f.type === 'authenticated')).toBe(true), {
      timeout: 5000,
    });
  }
  return { ws, frames };
}
it('rejects the third handshake with HTTP 503 and frees capacity on close', async () => {
  const first = await connect();
  await connect();
  const third = new WebSocket(url);
  const outcome = await new Promise<number>((resolve, reject) => {
    third.once('unexpected-response', (_req, response) => {
      response.resume();
      third.terminate();
      resolve(response.statusCode!);
    });
    third.once('open', () => resolve(101));
    third.on('error', () => {});
    setTimeout(() => reject(new Error('handshake timeout')), 3000).unref();
  });
  expect(outcome).toBe(503);
  first.ws.close();
  await vi.waitFor(() => expect(wss.clients.size).toBe(1));
  const replacement = await connect();
  expect(replacement.ws.readyState).toBe(WebSocket.OPEN);
});
it.each(['ping', 'stop', 'session.detach'])('requires authentication for %s', async (type) => {
  const { ws, frames } = await connect();
  ws.send(JSON.stringify({ type }));
  await vi.waitFor(() => expect(frames.some((f) => f.error?.code === 'UNAUTHORIZED')).toBe(true), {
    timeout: 5000,
  });
  expect(frames.some((f) => ['pong', 'session_detached', 'stream_stopped'].includes(f.type))).toBe(
    false
  );
});
it('limits authenticated application pings independently of chat traffic', async () => {
  const { ws, frames } = await connect(true);
  for (let i = 0; i < 80; i++) ws.send(JSON.stringify({ type: 'ping' }));
  await vi.waitFor(() =>
    expect(
      frames.filter((f) => f.type === 'pong' || f.error?.code === 'RATE_LIMITED')
    ).toHaveLength(80)
  );
  expect(frames.filter((f) => f.type === 'pong')).toHaveLength(60);
  expect(frames.filter((f) => f.error?.code === 'RATE_LIMITED')).toHaveLength(20);
});
