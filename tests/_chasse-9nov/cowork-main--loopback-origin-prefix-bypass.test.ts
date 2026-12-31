/**
 * Chasse aux bogues du 09/11/2026 — zone cowork-main.
 *
 * `isLoopbackHostname` (cowork/src/main/remote/gateway.ts) et
 * `isTrustedBrowserRequest` (cowork/src/main/nav-server.ts) jugent un nom
 * d'hôte « loopback » dès qu'il commence par `127.`. Le parseur WHATWG garde
 * `127.0.0.1.evil.example` comme nom de domaine (dernier label non numérique) :
 * une page servie depuis ce domaine, contrôlé par un attaquant, passe donc pour
 * locale.
 *
 * Attendu : seuls localhost, ::1 et une vraie adresse IPv4 127.x.y.z sont
 * loopback ; une origine ou un Host « 127.<domaine> » est refusé.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  handler: undefined as
    | ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void)
    | undefined,
}));

vi.mock('../../cowork/src/main/utils/logger', () => ({
  log: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock('../../cowork/src/main/remote/remote-config-store', () => ({
  remoteConfigStore: {},
}));
vi.mock('../../cowork/src/main/remote/message-router', () => ({
  MessageRouter: class {},
}));
vi.mock('../../cowork/src/main/nav-server-bind', () => ({
  NAV_PORT: 19888,
  listenOnFreePort: vi.fn(() => new Promise<number>(() => undefined)),
}));
vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  const createServer = vi.fn((handler: typeof captured.handler) => {
    captured.handler = handler;
    return { unref: vi.fn(), close: vi.fn() };
  });
  return { ...actual, default: { ...actual, createServer }, createServer };
});

import { RemoteGateway } from '../../cowork/src/main/remote/gateway.js';
import { startNavServer, stopNavServer } from '../../cowork/src/main/nav-server.js';

interface FakeWs {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
}

function connectWithOrigin(origin: string): FakeWs {
  const router = { onResponse: vi.fn() };
  const gateway = new RemoteGateway(
    { port: 0, bind: '127.0.0.1', auth: { mode: 'token', token: 't' } } as never,
    router as never,
  );
  const ws: FakeWs = { readyState: 1, send: vi.fn(), close: vi.fn(), on: vi.fn() };
  const req = { headers: { origin }, socket: { remoteAddress: '127.0.0.1' } };
  (gateway as unknown as {
    handleWSConnection: (ws: unknown, req: unknown) => void;
  }).handleWSConnection(ws, req);
  return ws;
}

function wasAccepted(ws: FakeWs): boolean {
  return ws.send.mock.calls.some(([raw]) => JSON.parse(String(raw)).type === 'connected');
}

describe('cowork gateway: origine loopback', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_DEV_SERVER_URL', '');
    vi.stubEnv('CODEBUDDY_GATEWAY_TRUSTED_ORIGINS', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('témoins : une vraie origine loopback passe, une origine étrangère est refusée', () => {
    expect(wasAccepted(connectWithOrigin('http://127.0.0.1:5173'))).toBe(true);
    const foreign = connectWithOrigin('https://evil.example');
    expect(foreign.close).toHaveBeenCalledWith(1008, 'Untrusted origin');
    expect(wasAccepted(foreign)).toBe(false);
  });

  it.each(['http://127.0.0.1.evil.example', 'http://127.attacker.example:8080'])(
    'refuse le WebSocket de l’origine %s (domaine en « 127. »)',
    (origin) => {
      const ws = connectWithOrigin(origin);
      expect({ origin, accepted: wasAccepted(ws), closeCalls: ws.close.mock.calls }).toEqual({
        origin,
        accepted: false,
        closeCalls: [[1008, 'Untrusted origin']],
      });
    },
  );
});

describe('cowork nav-server: Host loopback', () => {
  afterEach(() => {
    stopNavServer();
    captured.handler = undefined;
  });

  async function getStatus(host: string): Promise<{ status: number; body: unknown }> {
    const win = {
      isDestroyed: () => false,
      webContents: {
        executeJavaScript: vi.fn(async () =>
          JSON.stringify({ activeSessionId: 'session-secrete', sessionCount: 1 }),
        ),
      },
    };
    startNavServer(() => win as never, process.cwd());
    expect(captured.handler).toBeTypeOf('function');
    let status = 0;
    let body = '';
    const res = {
      headersSent: false,
      writeHead: vi.fn((code: number) => {
        status = code;
      }),
      end: vi.fn((payload: string) => {
        body = payload;
      }),
    };
    const req = { url: '/status', method: 'GET', rawHeaders: ['Host', host], headers: { host } };
    await captured.handler!(req as never, res as never);
    return { status, body: JSON.parse(body) };
  }

  it('témoin : Host 127.0.0.1 exige un jeton', async () => {
    const reply = await getStatus('127.0.0.1:19888');
    expect(reply.status).toBe(401);
  });

  it('refuse /status quand le Host est un domaine en « 127. » (rebinding DNS)', async () => {
    const reply = await getStatus('127.0.0.1.evil.example:19888');
    expect(reply).toEqual({
      status: 403,
      body: { ok: false, error: 'Untrusted browser origin' },
    });
  });
});

it('ne signe aucun défi après arrêt du serveur', async () => {
  startNavServer(() => null, process.cwd());
  const handler = captured.handler!;
  stopNavServer();
  const setHeader = vi.fn();
  const req = {
    url: '/status', method: 'GET', rawHeaders: [],
    headers: { host: '127.0.0.1', 'x-nav-challenge': 'a'.repeat(64) },
  };
  await handler(req as never, { setHeader, writeHead: vi.fn(), end: vi.fn() } as never);
  expect(setHeader.mock.calls.length).toBe(0);
});
