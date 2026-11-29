/**
 * `ws` re-emits the HTTP server's 'error' on the WebSocketServer. The `/ws`
 * server had no 'error' listener, so a listen failure (EADDRINUSE on a busy
 * port, EACCES on port 80) THREW from the first listener: startServer's own
 * `server.on('error', reject)` never ran, the promise never settled, and the
 * error surfaced as an uncaught exception — crash context saved, "resume
 * your session" advice, "Previous Session Crash Detected" on the next run —
 * instead of the clean "Failed to start server" path.
 */
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocketServer } from 'ws';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { closeAllConnections, setupWebSocket } from '../../src/server/websocket/handler.js';

describe('WebSocket server and listen errors', () => {
  let blocker: HttpServer | undefined;
  let server: HttpServer | undefined;
  let wss: WebSocketServer | undefined;

  afterEach(async () => {
    closeAllConnections();
    if (wss) await new Promise<void>((resolve) => wss!.close(() => resolve()));
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (blocker) await new Promise<void>((resolve) => blocker!.close(() => resolve()));
    blocker = server = wss = undefined;
  });

  it('lets the start promise reject with EADDRINUSE on a busy port', async () => {
    blocker = createServer();
    await new Promise<void>((resolve) => blocker!.listen(0, '127.0.0.1', resolve));
    const busyPort = (blocker.address() as AddressInfo).port;

    server = createServer();
    wss = await setupWebSocket(server, {
      ...DEFAULT_SERVER_CONFIG,
      port: busyPort,
      host: '127.0.0.1',
      authEnabled: false,
      websocketEnabled: true,
      cors: false,
      corsOrigins: '*',
      logging: false,
    });

    // Same order as startServer(): the WebSocketServer exists, then listen.
    const started = new Promise<void>((resolve, reject) => {
      server!.listen(busyPort, '127.0.0.1', () => resolve());
      server!.on('error', reject);
    });
    await expect(started).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});
