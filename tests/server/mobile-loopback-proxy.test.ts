/**
 * The local-operator guard of /api/mobile (pairing code, follow-up drafts)
 * only looked at the socket address. Behind a reverse proxy on the same host
 * (`buddy tunnel` → ngrok, nginx, Caddy, `tailscale serve`), every Internet
 * request arrives from 127.0.0.1: the pairing code — a bearer-equivalent
 * secret — was readable from outside. The server already has
 * `isDirectLoopbackRequest` (loopback socket AND no forwarding headers) for
 * the same purpose elsewhere.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import { mobileRouter, loopbackOnlyMiddleware } from '../../src/server/routes/mobile.js';

function mockReq(remoteAddress: string, headers: Record<string, string> = {}) {
  return { path: '/pairing-status', headers, socket: { remoteAddress } } as unknown as Parameters<typeof loopbackOnlyMiddleware>[0];
}

function mockRes() {
  const res = { statusCode: 200, body: undefined as unknown } as {
    statusCode: number; body: unknown; status: (code: number) => unknown; json: (payload: unknown) => unknown;
  };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (payload: unknown) => { res.body = payload; return res; };
  return res as unknown as Parameters<typeof loopbackOnlyMiddleware>[1] & { statusCode: number };
}

describe('mobile local-operator guard behind a local reverse proxy', () => {
  it.each([
    { 'x-forwarded-for': '203.0.113.9' },
    { forwarded: 'for=203.0.113.9' },
    { 'x-real-ip': '203.0.113.9' },
    { via: '1.1 ngrok' },
  ])('refuses a loopback socket carrying %o', (headers) => {
    const next = vi.fn();
    const res = mockRes();
    loopbackOnlyMiddleware(mockReq('127.0.0.1', headers), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it('still lets the local operator through', () => {
    const next = vi.fn();
    loopbackOnlyMiddleware(mockReq('127.0.0.1'), mockRes(), next);
    expect(next).toHaveBeenCalledOnce();
  });

  describe('over HTTP', () => {
    let server: Server;
    let baseUrl = '';

    beforeAll(async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/mobile', mobileRouter);
      await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
      const address = server.address();
      if (address && typeof address !== 'string') baseUrl = `http://127.0.0.1:${address.port}/api/mobile`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('does not reveal the pairing code to a proxied request', async () => {
      const res = await fetch(`${baseUrl}/pairing-status`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
      expect(res.status).toBe(403);
      expect(JSON.stringify(await res.json())).not.toMatch(/pairingCode/);
    });
  });
});
