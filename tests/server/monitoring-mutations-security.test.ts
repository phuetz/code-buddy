import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import health from '../../src/server/routes/health.js';
import metrics from '../../src/server/routes/metrics.js';

describe('monitoring mutation routes', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.use('/api/health', health);
    app.use('/api/metrics', metrics);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  it.each(['/api/health/gc', '/api/metrics/reset'])('only permits direct loopback on %s', async route => {
    expect((await fetch(`${base}${route}`, { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.2' } })).status).toBe(403);
    expect((await fetch(`${base}${route}`, { method: 'POST' })).status).toBe(200);
  });
});
