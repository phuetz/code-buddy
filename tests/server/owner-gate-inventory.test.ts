/**
 * Once an owner is configured, the server is closed to other users by default.
 * This reads the routes and the `/ws` message types that a real server mounts,
 * then asks for each one as another user: it is refused by the gate, or it is
 * listed below. A new entry that is neither fails here.
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { generateToken } from '../../src/server/auth/jwt.js';
import { CATALOGUE_JWT_SECRET, startCatalogueServer, type CatalogueServer } from './catalogue-routes-http-harness.js';

/** Own token, own secret or public by design: mounted before the authentication, so before the gate. */
const BEFORE_AUTHENTICATION = [
  /^(GET|POST) \/api\/health(\/|$)/, /^GET \/(health|healthz|ready|readyz|live|livez)$/, // health
  /^(GET|POST) (\/api)?\/metrics(\/|$)/, // counters; changes ask for an administrator
  /^\w+ \/api\/mobile(\/|$)/, // supervision: pairing token, approval on the machine
  /^POST \/api\/auth\/device\/(register|challenge|verify)$/, // pairing of the owner's phone
  /^(GET|POST) \/__codebuddy__\/dashboard-login$/, // one-time ticket, loopback
  /^POST \/api\/alexa\/questions\/reponse$/, // signed, loopback
  /^GET \/\.well-known\/agent(-card)?\.json$/, /^POST \/a2a\/v1$/, // token of each peer
];

/** Open to another user holding the ordinary scopes. */
const OPEN = [
  'GET /', 'GET /api/docs', 'GET /api/csrf-token', 'GET /api/a2a/.well-known/agent.json',
  'GET /api/memory', 'POST /api/memory', 'GET /api/memory/search', 'GET /api/memory/stats', 'POST /api/memory/clear',
  'POST /api/memory/import', 'GET /api/memory/export', 'GET /api/memory/:id', 'PUT /api/memory/:id', 'DELETE /api/memory/:id',
  'GET /api/lessons', 'POST /api/lessons', 'GET /api/lessons/:id', 'PUT /api/lessons/:id', 'DELETE /api/lessons/:id',
  'GET /api/sessions', 'GET /api/sessions/latest', 'GET /api/sessions/:id', 'POST /api/sessions', 'PUT /api/sessions/:id',
  'DELETE /api/sessions/:id', 'GET /api/sessions/:id/messages', 'POST /api/sessions/:id/messages', 'POST /api/sessions/:id/fork',
  'POST /api/sessions/:id/export',
  ...[
    'GET /', 'GET /manifest.webmanifest', 'GET /sw.js', 'USE /assets', 'GET /assets/index.html', 'GET /lisa-3d/:file', 'GET /health',
    'GET /pairing-qr', 'GET /status', 'GET /history', 'GET /link-preview', 'GET /push/vapid', 'POST /push/subscribe',
    'DELETE /push/subscribe', 'GET /sessions', 'GET /sessions/:id', 'GET /sessions/:id/presence', 'POST /sessions/:id/grant',
  ].map((route) => route.replace(' /', ' /__codebuddy__/mobile/').replace(/(.)\/$/, '$1')),
];
/** Open to a machine holding the scope. */
const BY_SCOPE: Record<string, string> = {
  'GET /api/fleet/status': 'fleet:listen', 'GET /api/fleet/describe': 'peer:invoke', 'GET /api/cognition/snapshot': 'cognition:read',
};
const OPEN_TYPES = [
  'authenticate', 'ping', 'status', 'stop', 'chat', 'session.attach', 'session.detach', 'bmp.location.update', 'bmp.location.stop', 'peer:request',
];
const TYPES_BY_SCOPE: Array<[RegExp, string]> = [[/^avatar\./, 'avatar:read'], [/^cognition\./, 'cognition:read'], [/^fleet\.rooms\./, 'fleet:listen']];
const OPTIONS = {
  CODEBUDDY_MOBILE_PWA: 'true', CODEBUDDY_MOBILE_LISA_3D: 'true', CODEBUDDY_ALEXA_QUESTIONS: 'true', CODEBUDDY_LOCATION_SHARING: 'true',
  CODEBUDDY_DASHBOARD_LOGIN: 'true', CODEBUDDY_FLEET_ROOMS: 'true', CODEBUDDY_A2A_PEERS: '{}',
};
const REFUSED = /reserved for its owner/;
const SCOPES = ['chat', 'chat:stream', 'read', 'tools', 'tools:execute', 'memory', 'memory:write', 'sessions', 'sessions:write', 'approvals'];
const token = (sub: string, scopes: string[] = SCOPES) =>
  generateToken({ sub, type: 'user', scopes } as Parameters<typeof generateToken>[0], CATALOGUE_JWT_SECRET, '1h');
const [alice, bob] = [token('alice'), token('bob')];

// The gate is a router too: its own entries are not routes of the server.
const gates = vi.hoisted(() => new Set<unknown>());
vi.mock('../../src/server/middleware/owner-gate.js', async (original) => {
  const actual = await original<typeof import('../../src/server/middleware/owner-gate.js')>();
  return { ...actual, ownerGate: (...args: Parameters<typeof actual.ownerGate>) => {
    const gate = actual.ownerGate(...args);
    gates.add(gate);
    return gate;
  } };
});
const SERVER = path.resolve('src/server');

interface Layer { handle: Router; route?: { path: string | string[]; methods: Record<string, boolean>; stack: Array<{ method?: string }> } }
type Router = { stack?: Layer[] };
type Use = (this: Router, ...args: unknown[]) => unknown;

describe('what is open to another user than the owner', () => {
  const paths = new WeakMap<Layer, string[]>();
  const prototype = express.Router.prototype as unknown as { use: Use };
  const use = prototype.use;
  let ctx: CatalogueServer;
  let routes: string[];

  /** Every route of a router, and every plain function mounted on a path, as `METHOD /full/path`. */
  const read = (router: Router, prefix = ''): string[] => (router.stack ?? []).flatMap((layer) => {
    if (gates.has(layer.handle)) return [];
    const join = (path: string) => `${prefix}${path}`.replace(/(.)\/$/, '$1');
    if (layer.route) {
      const methods = Object.keys(layer.route.methods).map((method) => (method === '_all' ? 'USE' : method.toUpperCase()));
      return [layer.route.path].flat().flatMap((path) => methods.map((method) => `${method} ${join(path)}`));
    }
    return (paths.get(layer) ?? ['/']).flatMap((path) => {
      const at = path === '/' ? prefix : `${prefix}${path}`;
      if (layer.handle.stack) return read(layer.handle, at);
      return path === '/' ? [] : [`USE ${at}`];
    });
  });

  beforeAll(async () => {
    // Express 5 keeps no trace of the path of a mounted router: note it when it is mounted.
    prototype.use = function (this: Router, ...args) {
      const before = new Set(this.stack);
      const result = use.apply(this, args);
      const path = typeof args[0] === 'function' ? ['/'] : [args[0]].flat(3).map(String);
      for (const layer of this.stack ?? []) if (!before.has(layer)) paths.set(layer, path);
      return result;
    };
    ctx = await startCatalogueServer({
      start: async (config) => {
        Object.assign(process.env, OPTIONS);
        const started = await (await import('../../src/server/index.js')).startServer(config);
        routes = [...new Set(read((started.app as unknown as { router: Router }).router))];
        return started;
      },
    });
  }, 90_000);
  afterAll(async () => {
    prototype.use = use;
    await ctx?.restore();
    for (const name of Object.keys(OPTIONS)) delete process.env[name];
  });
  beforeEach(() => { vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'alice'); });
  afterEach(() => vi.unstubAllEnvs());

  /** Refused by the gate, for this caller. */
  const refused = async (route: string, who: string | undefined, headers: Record<string, string> = {}): Promise<boolean> => {
    const [method = '', path = ''] = route.split(' ');
    const response = await fetch(`${ctx.baseUrl}${path.replace(/\{\*\w+\}/g, 'x').replace(/:\w+/g, 'none')}`, {
      method: method === 'USE' ? 'GET' : method,
      headers: { ...(who ? { Authorization: `Bearer ${who}` } : {}), ...headers },
      signal: AbortSignal.timeout(20_000),
    });
    const text = response.status === 403 || response.status === 401 ? await response.text() : (await response.body?.cancel(), '');
    return who ? response.status === 403 && REFUSED.test(text) : response.status === 401;
  };
  const gated = () => routes.filter((route) => !BEFORE_AUTHENTICATION.some((known) => known.test(route)));

  it('reads the routes of the server', () => {
    expect(routes.length).toBeGreaterThan(150);
    for (const known of BEFORE_AUTHENTICATION) expect(routes.some((route) => known.test(route)), String(known)).toBe(true);
    for (const route of ['GET /api/identity', 'GET /api/runs/:id/trajectory', 'POST /__codebuddy__/canvas/push', 'USE /__codebuddy__/canvas']) {
      expect(routes).toContain(route);
    }
  });

  it('lists no entry that the server does not have', async () => {
    const { OPEN_ROUTES, OPEN_MOBILE_ROUTES, OPEN_MESSAGES } = await import('../../src/server/middleware/owner-gate.js');
    expect(gates.size).toBe(2);
    const mobile = OPEN_MOBILE_ROUTES.map((entry) => ({ ...entry, path: `/__codebuddy__/mobile${entry.path}`.replace(/(.)\/$/, '$1') }));
    for (const { method, path: listed } of [...OPEN_ROUTES, ...mobile]) {
      expect(routes.some((route) => (method === 'all'
        ? `${route.split(' ')[1]}/`.startsWith(`${listed}/`)
        : route === `${method.toUpperCase()} ${listed}`)), `${method} ${listed}`).toBe(true);
    }
    const { registeredMessageTypes } = await import('../../src/server/websocket/handler.js');
    expect(registeredMessageTypes()).toEqual(expect.arrayContaining(Object.keys(OPEN_MESSAGES)));
  });

  it('refuses another user on every route that is not listed', async () => {
    const open: string[] = [];
    for (const route of gated()) if (!await refused(route, bob)) open.push(route);
    expect(open.sort()).toEqual([...OPEN].sort());
  }, 120_000);

  it('opens the routes of a machine to its scope alone', async () => {
    for (const [route, scope] of Object.entries(BY_SCOPE)) {
      expect(gated()).toContain(route);
      expect(await refused(route, token('machine', [scope])), route).toBe(false);
      expect(await refused(route, token('machine', ['avatar:read'])), route).toBe(true);
    }
  });

  it('leaves everything to the owner, and to everyone without an owner', async () => {
    // The search asks a server on the Internet.
    const closed = gated().filter((route) => !OPEN.includes(route) && route.startsWith('GET ') && route !== 'GET /api/hub/search');
    for (const route of closed) expect(await refused(route, alice), route).toBe(false);
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', undefined);
    for (const route of closed) expect(await refused(route, bob), route).toBe(false);
  }, 120_000);

  it('asks for a token on the closed routes of the mobile application, which has its own authentication', async () => {
    const mobile = gated().filter((route) => route.includes('/__codebuddy__/mobile') && !OPEN.includes(route));
    expect(mobile.length).toBeGreaterThan(4);
    for (const route of mobile) expect(await refused(route, undefined, { 'x-forwarded-for': '203.0.113.7' }), route).toBe(true);
  });

  it('refuses another user every message type that is not listed', async () => {
    const connect = async (who: string) => {
      const ws = new WebSocket(`${ctx.baseUrl.replace('http', 'ws')}/ws`);
      const frames: string[] = [];
      ws.on('message', (data) => frames.push(String(data)));
      await new Promise((done, fail) => { ws.once('open', done); ws.once('error', fail); });
      ws.send(JSON.stringify({ type: 'authenticate', payload: { token: who } }));
      await vi.waitFor(() => expect(frames.join()).toContain('"authenticated"'));
      return {
        /** Refused by the gate. The status that follows tells that the message was handled. */
        refused: async (type: string) => {
          const from = frames.length;
          ws.send(JSON.stringify({ type, id: 'asked' }));
          ws.send(JSON.stringify({ type: 'stop' }));
          ws.send(JSON.stringify({ type: 'nothing-more' }));
          await vi.waitFor(() => expect(frames.slice(from).join()).toContain('UNKNOWN_TYPE'), { timeout: 10_000 });
          await new Promise((done) => setTimeout(done, 20));
          return REFUSED.test(frames.slice(from).filter((frame) => frame.includes('"asked"')).join());
        },
        close: () => ws.close(),
      };
    };
    const { registeredMessageTypes } = await import('../../src/server/websocket/handler.js');
    const types = registeredMessageTypes();
    for (const type of ['confirmation_response', 'questions_pending', 'fleet.rooms.hello', 'cognition.publish', 'bmp.location.update']) {
      expect(types).toContain(type);
    }
    const machine = await connect(token('machine', TYPES_BY_SCOPE.map(([, scope]) => scope)));
    const other = await connect(bob);
    const owner = await connect(alice);
    try {
      const open: string[] = [];
      for (const type of types) {
        const byScope = TYPES_BY_SCOPE.some(([known]) => known.test(type));
        expect(await machine.refused(type), type).toBe(!byScope && !OPEN_TYPES.includes(type));
        if (type !== 'authenticate') expect(await owner.refused(type), type).toBe(false);
        if (!await other.refused(type)) open.push(type);
      }
      expect(open.sort()).toEqual([...OPEN_TYPES].sort());
    } finally {
      for (const socket of [machine, other, owner]) socket.close();
    }
  }, 60_000);

  it('has no other WebSocket entry on this port', () => {
    // `/ws` is read above; `/desktop` is refused at the upgrade (agent-owner-only.test.ts).
    const found = (fs.readdirSync(SERVER, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts')
      && /on\('upgrade'|handleUpgrade\(|new WebSocketServer\(/.test(fs.readFileSync(path.join(SERVER, file), 'utf8')));
    expect(found.map((file) => file.replaceAll('\\', '/')).sort()).toEqual([
      'index.ts', 'loopback-listener.ts', 'websocket/desktop-handler.ts', 'websocket/handler.ts',
    ]); // index.ts: a comment
  });
});
