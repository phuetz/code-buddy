/**
 * Being on the machine stands for the operator only where there is no token to
 * show, and a page of another program (another local port) is not the operator.
 */
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { generateToken } from '../../src/server/auth/jwt.js';
import { CATALOGUE_JWT_SECRET, startCatalogueServer, type CatalogueServer } from './catalogue-routes-http-harness.js';

const OTHER_PORT = 'http://localhost:5173';
const MOBILE = '/__codebuddy__/mobile';
const alice = generateToken({ sub: 'alice', type: 'user', scopes: ['chat', 'sessions'] }, CATALOGUE_JWT_SECRET, '1h');

describe('local access without a token', () => {
  let ctx: CatalogueServer | undefined;
  afterEach(async () => {
    await ctx?.restore();
    ctx = undefined;
    vi.unstubAllEnvs();
  });
  const start = async (options: { authEnabled: boolean; corsOrigins?: string[] }) => {
    vi.stubEnv('CODEBUDDY_MOBILE_PWA', 'true');
    ctx = await startCatalogueServer({
      start: async (config) => {
        process.env.CODEBUDDY_MOBILE_PWA = 'true';
        process.env.CODEBUDDY_OWNER_USER_ID = 'alice';
        return (await import('../../src/server/index.js')).startServer({ ...config, cors: true, ...options });
      },
    });
  };
  const status = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<number>((resolve, reject) => {
    http.request(`${ctx!.baseUrl}${path}`, { method, headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    }).on('error', reject).end();
  });
  /** What `/ws` answers to one message, without authenticating. */
  const ws = (message: object, origin?: string) => new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(`${ctx!.baseUrl.replace('http', 'ws')}/ws`, origin ? { origin } : {});
    socket.on('error', reject);
    socket.on('unexpected-response', (_request, response) => { response.resume(); resolve(`refused ${response.statusCode}`); });
    socket.on('open', () => socket.send(JSON.stringify(message)));
    socket.on('message', (data) => {
      if (String(data).includes('"connected"')) return;
      resolve(String(data));
      socket.close();
    });
  });
  const desktop = (origin?: string) => new Promise<string>((resolve) => {
    const socket = new WebSocket(`${ctx!.baseUrl.replace('http', 'ws')}/desktop`, origin ? { origin } : {});
    socket.on('error', () => undefined);
    socket.on('unexpected-response', (_request, response) => { response.resume(); resolve(`refused ${response.statusCode}`); });
    socket.on('open', () => { socket.close(); resolve('open'); });
  });

  it('with authentication: the pairing is for programs of the machine and its own pages, the album asks for a token', async () => {
    await start({ authEnabled: true, corsOrigins: [OTHER_PORT] });
    const own = { origin: ctx!.baseUrl };
    // Cowork (main process), the command line and scripts send no Origin.
    for (const headers of [{}, own]) expect(await status('/api/mobile/pairing-status', headers)).toBe(200);
    expect(await status('/api/mobile/followup-drafts')).toBe(200);
    for (const origin of [OTHER_PORT, 'http://127.0.0.1:8080', 'null']) {
      expect(await status('/api/mobile/pairing-status', { origin }), origin).toBe(403);
      expect(await status('/api/mobile/pair', { origin }, 'POST'), origin).toBe(403);
    }
    for (const [method, path] of [['GET', '/album'], ['GET', '/status'], ['GET', '/history'], ['POST', '/forward']] as const) {
      for (const headers of [{}, own, { origin: OTHER_PORT }]) expect(await status(`${MOBILE}${path}`, headers, method), path).toBe(401);
    }
    // With a token, any allowed page works as before; the page and the health check stay public.
    const authorization = `Bearer ${alice}`;
    for (const headers of [{ authorization }, { authorization, origin: OTHER_PORT }]) {
      expect(await status(`${MOBILE}/album`, headers)).toBe(200);
      expect(await status('/api/identity', headers)).toBe(200);
    }
    expect(await status(`${MOBILE}/`)).toBe(200);
    expect(await status('/api/health', { origin: OTHER_PORT })).not.toBe(403);
  }, 90_000);

  it('without authentication: programs and own pages only, everywhere', async () => {
    await start({ authEnabled: false, corsOrigins: ['http://localhost:*', 'http://127.0.0.1:*'] });
    const paths = ['/api/identity', '/api/a2a/agents', '/api/mobile/pairing-status', `${MOBILE}/album`, '/api/tools'];
    const own = ctx!.baseUrl;
    for (const path of paths) {
      for (const headers of [{}, { origin: own, 'sec-fetch-site': 'same-origin' }]) expect(await status(path, headers), path).toBe(200);
      for (const origin of [OTHER_PORT, own.replace('127.0.0.1', 'localhost'), 'null']) expect(await status(path, { origin }), path).toBe(403);
      expect(await status(path, { 'sec-fetch-site': 'same-site' }), path).toBe(403);
    }
    const chat = { type: 'chat', payload: { message: '' } };
    for (const origin of [undefined, own]) {
      expect(await ws(chat, origin)).toContain('INVALID_REQUEST');
      expect(await desktop(origin)).toBe('open');
    }
    // Refused at the door: not even the greeting and its list of methods.
    expect(await ws(chat, OTHER_PORT)).toBe('refused 403');
    expect(await desktop(OTHER_PORT)).toBe('refused 403');
  }, 90_000);

  it('without authentication: a page that the operator named, port included', async () => {
    await start({ authEnabled: false, corsOrigins: [OTHER_PORT] });
    for (const path of ['/api/identity', '/api/mobile/pairing-status', `${MOBILE}/album`]) {
      expect(await status(path, { origin: OTHER_PORT }), path).toBe(200);
      expect(await status(path, { origin: 'http://localhost:5174' }), path).toBe(403);
    }
    // Naming one page does not shut out the pages of the server itself.
    for (const origin of [OTHER_PORT, ctx!.baseUrl]) {
      expect(await ws({ type: 'chat', payload: { message: '' } }, origin)).toContain('INVALID_REQUEST');
      expect(await desktop(origin)).toBe('open');
    }
    expect(await desktop('http://localhost:5174')).toBe('refused 403');
  }, 90_000);

  it('without authentication: a list with spaces counts, `*` names nobody', async () => {
    await start({ authEnabled: false, corsOrigins: ['http://localhost:9999, http://localhost:5173'] });
    const allowed = await fetch(`${ctx!.baseUrl}/api/identity`, { headers: { origin: OTHER_PORT } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(OTHER_PORT);
    expect(await desktop(OTHER_PORT)).toBe('open');
    await ctx!.restore();
    await start({ authEnabled: false, corsOrigins: ['*'] });
    // A client from elsewhere is told what it may do, not what the server can do.
    const greeting = (headers: Record<string, string>) => new Promise<{ payload: { authRequired: boolean; capabilities: { methods: string[] } } }>((resolve, reject) => {
      const socket = new WebSocket(`${ctx!.baseUrl.replace('http', 'ws')}/ws`, { headers });
      socket.on('error', reject);
      socket.on('message', (data) => { socket.close(); resolve(JSON.parse(String(data))); });
    });
    expect((await greeting({ 'x-forwarded-for': '203.0.113.5' })).payload).toMatchObject({ authRequired: true, capabilities: { methods: ['authenticate', 'ping'] } });
    expect((await greeting({})).payload.capabilities.methods).toContain('chat');
    for (const path of ['/api/a2a/agents', '/api/identity']) expect(await status(path, { origin: 'http://localhost:8080' }), path).toBe(403);
    const refused = await fetch(`${ctx!.baseUrl}/api/a2a/agents`, { headers: { origin: 'http://localhost:8080' } });
    expect(await refused.text()).toContain('CORS_ORIGINS');
  }, 90_000);
});
