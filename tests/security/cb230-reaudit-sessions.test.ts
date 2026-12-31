import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createUserToken } from '../../src/server/auth/jwt.js';
import { createAuthMiddleware } from '../../src/server/middleware/auth.js';
import { errorHandler } from '../../src/server/middleware/error-handler.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { SessionStore } from '../../src/persistence/session-store.js';

vi.mock('../../src/persistence/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/persistence/session-store.js')>();
  return { ...actual, SessionStore: class extends actual.SessionStore {
    constructor() { super({ useSQLite: false }); }
  } };
});
const secret = 'fake-reaudit-jwt-secret';
let server: Server;
let base: string;
let root: string;
let id: string;
let sharedId: string;
async function request(route: string, user = 'intrus', method = 'GET', scopes = ['sessions']): Promise<{ status: number; body: string }> {
  const response = await fetch(base + '/api/sessions' + route, {
    method, headers: { Authorization: 'Bearer ' + createUserToken(user, scopes as never, secret), 'Content-Type': 'application/json' },
    ...(method !== 'GET' ? { body: '{}' } : {}),
  });
  const result = { status: response.status, body: await response.text() };
  const trace = process.env.CODEBUDDY_REAUDIT_HTTP_TRACE;
  if (trace) fs.appendFileSync(trace, JSON.stringify({ route, user, method, scopes, ...result }) + '\n');
  return result;
}
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-reaudit-sessions-'));
  vi.stubEnv('CODEBUDDY_SESSIONS_DIR', root);
  vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'patrice');
  const store = new SessionStore();
  const session = await store.createSession('CLI private', 'fixture');
  id = session.id; session.messages = [{ type: 'user', content: 'FAKE-PRIVATE-TRANSCRIPT' }];
  await store.saveSession(session);
  const shared = await store.createSession('shared', 'fixture');
  sharedId = shared.id; shared.metadata = { ownerUserId: 'alice', authorizedUserIds: ['bob'] };
  await store.saveSession(shared);
  const { default: routes } = await import('../../src/server/routes/sessions.js');
  const app = express(); app.use(express.json());
  app.use(createAuthMiddleware({ ...DEFAULT_SERVER_CONFIG, authEnabled: true, jwtSecret: secret }));
  app.use('/api/sessions', routes); app.use(errorHandler);
  server = createServer(app);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
afterAll(async () => {
  if (server?.listening) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  vi.unstubAllEnvs(); if (root) fs.rmSync(root, { recursive: true, force: true });
});
describe('N2 real HTTP JWT authorization', () => {
  it.each(['detail', 'messages', 'export'])('refuses foreign transcript via %s', async (route) => {
    const suffix = route === 'detail' ? '' : '/' + route;
    const result = await request('/' + id + suffix, 'intrus', route === 'export' ? 'POST' : 'GET');
    expect(result.status).toBe(404); expect(result.body).not.toContain('FAKE-PRIVATE-TRANSCRIPT');
  });
  it('filters list, content search and latest before pagination', async () => {
    for (const route of ['', '?search=FAKE-PRIVATE', '/latest']) {
      const result = await request(route);
      expect(result.body).not.toContain(id);
      expect(result.status).toBe(route === '/latest' ? 404 : 200);
    }
  });
  it('allows the configured owner and refuses absent owner even for admin', async () => {
    expect((await request('/' + id, 'patrice')).body).toContain('FAKE-PRIVATE-TRANSCRIPT');
    vi.stubEnv('CODEBUDDY_OWNER_USER_ID', '');
    try { expect((await request('/' + id, 'patrice', 'GET', ['admin'])).status).toBe(404); }
    finally { vi.stubEnv('CODEBUDDY_OWNER_USER_ID', 'patrice'); }
  });
  it('uses tagged owners and explicit sharing consistently', async () => {
    expect((await request('/' + sharedId, 'alice')).status).toBe(200);
    expect((await request('/' + sharedId, 'bob')).status).toBe(200);
    expect((await request('/' + sharedId, 'intrus')).status).toBe(404);
  });
  it.each(['PUT', 'messages', 'fork', 'DELETE'])('refuses foreign mutation/copy via %s', async (operation) => {
    const route = '/' + id + (operation === 'messages' || operation === 'fork' ? '/' + operation : '');
    const method = operation === 'PUT' || operation === 'DELETE' ? operation : 'POST';
    expect((await request(route, 'intrus', method, ['sessions:write'])).status).toBe(404);
  });
  it('keeps scope checks independent of ownership', async () => {
    expect((await request('/' + id, 'patrice', 'GET', ['avatar:read'])).status).toBe(403);
  });
});
