import express from 'express';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as stores from '../../src/server/auth/device-store.js';
import { generateToken } from '../../src/server/auth/jwt.js';
import mobileRouter from '../../src/server/mobile/index.js';
import { requireResumeAccess } from '../../src/server/mobile/resume-sessions.js';
import { setupDesktopWebSocket, closeDesktopWebSocket } from '../../src/server/websocket/desktop-handler.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { removeTmpDirStrict } from '../helpers/tmp.js';

vi.mock('../../src/server/agent-adapter.js', () => ({ createServerAgent: vi.fn() }));
const SECRET = 'revocation-surfaces-disposable-test-secret';

describe('device revocation on mobile and desktop surfaces', () => {
  let server: Server;
  let root: string;
  let base: string;
  let store: stores.DeviceAuthStore;
  let deviceId: string;
  let token: string;
  const clients: WebSocket[] = [];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'revocation-surfaces-'));
    store = new stores.DeviceAuthStore(join(root, 'devices.json'), Date.now, () => {});
    vi.spyOn(stores, 'getDeviceAuthStore').mockReturnValue(store);
    const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    ({ deviceId } = await store.register(store.createPairing().pairingCode, 'QA device', await webcrypto.subtle.exportKey('jwk', keys.publicKey)));
    token = generateToken({ sub: deviceId, scopes: ['chat', 'sessions'], type: 'user', amr: ['device'] }, SECRET, '1h');
    const app = express();
    app.set('jwtSecret', SECRET);
    app.use('/mobile', mobileRouter);
    app.get('/resume', requireResumeAccess, (_req, res) => res.json({ ok: true }));
    server = createServer(app);
    await setupDesktopWebSocket(server, { ...DEFAULT_SERVER_CONFIG, authEnabled: true, jwtSecret: SECRET });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    for (const ws of clients.splice(0)) ws.terminate();
    closeDesktopWebSocket();
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeTmpDirStrict(root);
  });

  it.each(['/mobile/album', '/resume'])('accepts an active device then returns 401 after revocation on %s', async route => {
    vi.stubEnv('JWT_SECRET', SECRET);
    const request = () => fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await request()).status).toBe(200);
    store.revoke(deviceId);
    expect((await request()).status).toBe(401);
  });

  it('uses the effective server secret for the mobile user identity', async () => {
    vi.stubEnv('JWT_SECRET', 'different-environment-secret');
    const response = await fetch(`${base}/resume`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
  });

  it('refuses resume access to an active device with chat scope only', async () => {
    const chatToken = generateToken({ sub: deviceId, scopes: ['chat'], type: 'user', amr: ['device'] }, SECRET, '1h');
    const response = await fetch(`${base}/resume`, { headers: { Authorization: `Bearer ${chatToken}` } });
    expect(response.status).toBe(403);
  });

  it('rejects a revoked device during the desktop upgrade', async () => {
    store.revoke(deviceId);
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/desktop`, { headers: { Authorization: `Bearer ${token}` } });
    clients.push(ws);
    ws.on('error', () => {});
    const status = await new Promise<number>((resolve, reject) => {
      ws.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode!); });
      ws.once('open', () => reject(new Error('revoked device upgraded')));
    });
    expect(status).toBe(401);
  });

  it('accepts an active desktop device and closes on its first message after revocation', async () => {
    const ws = new WebSocket(`${base.replace('http:', 'ws:')}/desktop`, { headers: { Authorization: `Bearer ${token}` } });
    clients.push(ws);
    await once(ws, 'open');
    const response = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'session.list' }));
    expect(JSON.parse(String((await response)[0])).type).toBe('session.list');
    store.revoke(deviceId);
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ type: 'session.list' }));
    expect((await closed)[0]).toBe(1008);
  });
});
