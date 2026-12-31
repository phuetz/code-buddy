import express from 'express';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('mobile pairing security', () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('mints only on local demand and refuses pairing through a proxy', async () => {
    vi.resetModules();
    const module = await import('../../src/server/routes/mobile.js');
    expect(module.activePairingCode).toBe('');
    expect(module.activePairingCodeExpiresAt).toBe(0);
    const app = express();
    app.use(express.json(), module.mobileRouter);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const status = await (await fetch(`${base}/pairing-status`)).json() as { pairingCode: string };
    expect(status.pairingCode).toMatch(/^\d{6}$/);
    const pair = (code: string, headers = {}) => fetch(`${base}/pair`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ code, deviceLabel: 'QA local PWA' }),
    });
    expect((await pair(status.pairingCode, { 'x-forwarded-for': '198.51.100.1' })).status).toBe(403);
    expect((await pair('bad')).status).toBe(401);
    expect((await pair(status.pairingCode)).status).toBe(200);
    expect(module.activePairingCode).toBe('');
    expect((await pair(status.pairingCode)).status).toBe(401);
  });
  it('guards POST /pair and uses timingSafeEqual for a supplied code', async () => {
    const module = await import('../../src/server/routes/mobile.js');
    const app = express();
    app.use(express.json(), module.mobileRouter);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const { pairingCode } = await (await fetch(`${base}/pairing-status`)).json() as { pairingCode: string };
    const body = JSON.stringify({ code: pairingCode, deviceLabel: 'QA PWA' });
    const headers = { 'Content-Type': 'application/json' };
    expect((await fetch(`${base}/pair`, { method: 'POST', headers: { ...headers, via: 'proxy' }, body })).status).toBe(403);
    const compare = vi.spyOn(crypto, 'timingSafeEqual');
    expect((await fetch(`${base}/pair`, { method: 'POST', headers, body })).status).toBe(200);
    expect(compare).toHaveBeenCalled();
  });

});
