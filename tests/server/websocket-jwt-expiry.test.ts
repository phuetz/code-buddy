/**
 * A WebSocket authenticated with a JWT kept its scopes after the token
 * expired: only Android device tokens had their expiry remembered, so an
 * ordinary JWT (`buddy token`, the PWA) granted chat, tools and approvals for
 * as long as the connection stayed open.
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { closeAllConnections, setupWebSocket } from '../../src/server/websocket/handler.js';
import { generateToken } from '../../src/server/auth/jwt.js';

const SECRET = 'a-test-secret-of-sufficient-length-0123456789';

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe('WebSocket JWT expiry', () => {
  let server: HttpServer;
  let wss: WebSocketServer;
  let wsUrl: string;

  beforeEach(async () => {
    vi.stubEnv('JWT_SECRET', SECRET);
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
      corsOrigins: [],
      logging: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const client of wss.clients) client.terminate();
    closeAllConnections();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('stops honouring the socket once its JWT has expired', async () => {
    const token = generateToken({ sub: 'u1', userId: 'u1', scopes: ['chat', 'tools'] } as never, SECRET, '1h');
    const frames: Array<{ type: string; payload?: { authenticated?: boolean }; error?: { code?: string } }> = [];
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const client = new WebSocket(wsUrl);
      client.on('message', (data) => frames.push(JSON.parse(data.toString())));
      client.once('open', () => resolve(client));
      client.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'authenticate', payload: { token } }));
    await waitUntil(() => frames.some((f) => f.type === 'authenticated'));

    frames.length = 0;
    ws.send(JSON.stringify({ type: 'status', payload: {} }));
    await waitUntil(() => frames.length > 0);
    expect(frames[0]?.type).toBe('status'); // witness: honoured before expiry
    expect(frames[0]?.payload?.authenticated).toBe(true);

    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 2 * 3_600_000);
    frames.length = 0;
    ws.send(JSON.stringify({ type: 'status', payload: {} }));
    await waitUntil(() => frames.length > 0);
    ws.send(JSON.stringify({ type: 'status', payload: {} }));
    await waitUntil(() => frames.length > 1);

    // Every later message is refused, like an expired device token.
    expect(frames.map((f) => f.error?.code)).toEqual(['AUTH_FAILED', 'AUTH_FAILED']);
  });
});
