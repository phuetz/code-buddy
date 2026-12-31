import { afterAll, describe, expect, it, vi } from 'vitest';
import { startServer, stopServer } from '../../src/server/index.js';

vi.mock('../../src/persistence/session-store.js', () => ({
  SessionStore: class {
    async listSessions() {
      return [
        { id: 'owned', name: 'Owned', createdAt: new Date(), metadata: { ownerUserId: 'qa-dashboard-owner' } },
        { id: 'foreign', name: 'Foreign', createdAt: new Date(), metadata: { ownerUserId: 'another-user' } },
        { id: 'local', name: 'Local', createdAt: new Date() },
      ];
    }
  },
}));

describe('local dashboard login', () => {
  let server: Awaited<ReturnType<typeof startServer>>['server'] | undefined;
  afterAll(async () => { if (server) await stopServer(server); delete process.env.CODEBUDDY_DASHBOARD_LOGIN; vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  it('requires authentication and exchanges a one-time link for a cookie', async () => {
    process.env.CODEBUDDY_DASHBOARD_LOGIN = 'true';
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', '');
    const log = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const started = await startServer({ host: '127.0.0.1', port: 0, authEnabled: true, jwtSecret: 'test-secret-only', websocketEnabled: false, logging: false, rateLimit: false, cors: false });
    server = started.server;
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/__codebuddy__/dashboard/`)).status).toBe(401);
    expect((await fetch(`${base}/dashboard`)).status).toBe(401);
    const line = log.mock.calls.map(call => String(call[0])).find(value => value.includes('#token='));
    expect(line).toBeDefined();
    const token = line!.split('#token=')[1]?.trim();
    expect((await fetch(`${base}/__codebuddy__/dashboard-login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.invalid' }, body: JSON.stringify({ token }) })).status).toBe(403);
    expect((await fetch(`${base}/__codebuddy__/dashboard/?token=${token}`)).status).toBe(401);
    const login = await fetch(`${base}/__codebuddy__/dashboard-login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ token }) });
    expect(login.status).toBe(204);
    const cookie = login.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect((await fetch(`${base}/__codebuddy__/dashboard/`, { headers: { cookie } })).status).toBe(200);
    // A valid local cookie does not invent a subject or bypass ownership.
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie } })).status).toBe(401);
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'qa-dashboard-owner');
    const sessions = await fetch(`${base}/api/sessions`, { headers: { cookie } });
    expect(sessions.status).toBe(200);
    expect((await sessions.json()).sessions.map((session: { id: string }) => session.id).sort()).toEqual(['local', 'owned']);
    expect((await fetch(`${base}/dashboard`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie, authorization: 'Bearer invalid' } })).status).toBe(401);
    expect((await fetch(`${base}/api/sessions`, { headers: { cookie, origin: 'http://127.0.0.1:9999' } })).status).toBe(401);
    expect((await fetch(`${base}/__codebuddy__/dashboard/react.js`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/__codebuddy__/dashboard/react-dom.js`, { headers: { cookie } })).status).toBe(200);
    const csrf = await (await fetch(`${base}/api/csrf-token`, { headers: { cookie } })).json() as { token: string };
    expect((await fetch(`${base}/api/nonexistent`, { method: 'POST', headers: { cookie, origin: base, 'x-csrf-token': csrf.token } })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions`, { method: 'POST', headers: { cookie, origin: 'http://evil.invalid', 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await fetch(`${base}/__codebuddy__/dashboard-login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ token }) })).status).toBe(401);
    log.mockRestore();
  }, 60000);

  it('keeps the login endpoint disabled without the opt-in', async () => {
    if (server) { await stopServer(server); server = undefined; }
    delete process.env.CODEBUDDY_DASHBOARD_LOGIN;
    const started = await startServer({ host: '127.0.0.1', port: 0, authEnabled: true, jwtSecret: 'test-secret-only', websocketEnabled: false, logging: false, rateLimit: false, cors: false });
    server = started.server;
    const port = (server.address() as { port: number }).port;
    expect((await fetch(`http://127.0.0.1:${port}/__codebuddy__/dashboard-login`)).status).toBe(401);
  }, 60000);
});
