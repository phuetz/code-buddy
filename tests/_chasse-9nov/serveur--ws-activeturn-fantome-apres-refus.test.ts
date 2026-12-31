/**
 * Chasse aux bugs 2026-11-09 — zone serveur.
 *
 * Le handler `chat` de /ws pose `state.activeTurn` AVANT plusieurs refus de
 * validation (pièces jointes, durée de note vocale, message blanc, userText
 * vide) qui retournent hors du try/finally, seul endroit qui remet le tour à
 * undefined. Ce test affirme le comportement CORRECT : après un chat refusé,
 * il n'y a aucun tour actif — `stop` ne répond rien et le balayage
 * d'inactivité coupe la socket muette.
 */
import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';

import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import {
  closeAllConnections,
  getConnectionCount,
  setupWebSocket,
} from '../../src/server/websocket/handler.js';

type ReceivedEvent = {
  type: string;
  error?: { code?: string; message?: string };
};

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for WebSocket condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function connect(url: string, options?: WebSocket.ClientOptions): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function collectEvents(ws: WebSocket): ReceivedEvent[] {
  const events: ReceivedEvent[] = [];
  ws.on('message', (data) => {
    events.push(JSON.parse(data.toString()) as ReceivedEvent);
  });
  return events;
}

function countOf(events: ReceivedEvent[], type: string): number {
  return events.filter((event) => event.type === type).length;
}

describe('/ws : un chat refusé à la validation ne laisse aucun tour actif', () => {
  let server: HttpServer | null = null;
  let wss: WebSocketServer | null = null;
  const clients: WebSocket[] = [];

  async function startServer(): Promise<string> {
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
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    return `ws://127.0.0.1:${address.port}/ws`;
  }

  afterEach(async () => {
    for (const client of clients) client.terminate();
    clients.length = 0;
    if (wss) {
      for (const socket of wss.clients) socket.terminate();
    }
    closeAllConnections();
    if (wss) await new Promise<void>((resolve) => wss?.close(() => resolve()));
    if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
    wss = null;
    server = null;
    vi.unstubAllEnvs();
  });

  it("'stop' après un message blanc refusé n'émet pas stream_stopped", async () => {
    const url = await startServer();
    const ws = await connect(url);
    clients.push(ws);
    const events = collectEvents(ws);

    // Témoin : sans chat préalable, stop ne répond rien. Le ping passe par la
    // file de la connexion ; stop la contourne et répond de façon synchrone,
    // donc un stream_stopped éventuel arrive avant le pong.
    ws.send(JSON.stringify({ type: 'stop' }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await waitUntil(() => countOf(events, 'pong') === 1);
    expect(countOf(events, 'stream_stopped')).toBe(0);

    ws.send(JSON.stringify({ type: 'chat', payload: { message: '   ' } }));
    await waitUntil(() => events.some(
      (event) => event.type === 'error' && event.error?.code === 'INVALID_REQUEST',
    ));

    ws.send(JSON.stringify({ type: 'stop' }));
    ws.send(JSON.stringify({ type: 'ping' }));
    await waitUntil(() => countOf(events, 'pong') === 2);

    expect(countOf(events, 'stream_stopped')).toBe(0);
  });

  it("le balayage d'inactivité coupe une socket muette après un message blanc refusé", async () => {
    vi.stubEnv('CODEBUDDY_WS_HEARTBEAT_INTERVAL_MS', '25');
    vi.stubEnv('CODEBUDDY_WS_IDLE_TIMEOUT_MS', '150');
    const url = await startServer();

    // autoPong:false : le client ne répond pas aux pings protocolaires, comme
    // un pair disparu ; seul le délai d'inactivité peut alors le couper.
    const refused = await connect(url, { autoPong: false });
    clients.push(refused);
    const refusedEvents = collectEvents(refused);
    refused.send(JSON.stringify({ type: 'chat', payload: { message: '   ' } }));
    await waitUntil(() => refusedEvents.some(
      (event) => event.type === 'error' && event.error?.code === 'INVALID_REQUEST',
    ));

    // Témoin ouvert APRÈS le refus : sa dernière activité est plus récente.
    // Quand le balayage le coupe, la socket refusée (inactive depuis plus
    // longtemps) remplit la même condition dans la même passe.
    const witness = await connect(url, { autoPong: false });
    clients.push(witness);
    let witnessClosed = false;
    witness.once('close', () => {
      witnessClosed = true;
    });
    await waitUntil(() => witnessClosed);

    expect(getConnectionCount()).toBe(0);
  });
});
