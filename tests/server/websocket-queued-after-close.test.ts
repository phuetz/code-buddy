/**
 * Messages of one socket are serialized in its lane. On close, only the
 * active turn was aborted: every message still queued behind it then ran to
 * completion (a `chat` with its tools: writes, bash) for a client that was
 * gone. Queued work of a closed socket must be skipped.
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import {
  closeAllConnections,
  registerWebSocketExtension,
  setupWebSocket,
} from '../../src/server/websocket/handler.js';

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe('queued WebSocket messages after the socket closed', () => {
  let server: HttpServer;
  let wss: WebSocketServer;
  let wsUrl: string;
  let unregister: () => void = () => {};

  beforeEach(async () => {
    server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    wss = await setupWebSocket(server, {
      ...DEFAULT_SERVER_CONFIG,
      port: 0,
      host: '127.0.0.1',
      authEnabled: false,
      websocketEnabled: true,
      cors: false,
      corsOrigins: '*',
      logging: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    unregister();
    for (const client of wss.clients) client.terminate();
    closeAllConnections();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('runs only the message already started, not those queued behind it', async () => {
    const started: string[] = [];
    const ended: string[] = [];
    unregister = registerWebSocketExtension({
      type: 'test.slow',
      async handle(_ctx, payload) {
        const name = String((payload as { n?: unknown }).n);
        started.push(name);
        await new Promise((resolve) => setTimeout(resolve, 200));
        ended.push(name);
      },
    });

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const client = new WebSocket(wsUrl);
      client.once('open', () => resolve(client));
      client.once('error', reject);
    });
    for (const n of ['A', 'B', 'C']) ws.send(JSON.stringify({ type: 'test.slow', payload: { n } }));
    await waitUntil(() => started.length === 1);
    ws.close();
    await waitUntil(() => ended.includes('A'));
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(started).toEqual(['A']);
  });
});
