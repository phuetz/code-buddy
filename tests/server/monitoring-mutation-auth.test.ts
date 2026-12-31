/**
 * When auth is on, loopback POST /api/metrics/reset and /api/health/gc
 * still need an admin token. Auth off stays covered by
 * monitoring-mutations-security.test.ts.
 */
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiKey, revokeApiKey } from '../../src/server/auth/api-keys.js';
import { createUserToken } from '../../src/server/auth/jwt.js';
import { MONITORING_MUTATION_SCOPE } from '../../src/server/middleware/monitoring-auth.js';
import health from '../../src/server/routes/health.js';
import metrics from '../../src/server/routes/metrics.js';

const SECRET = 'monitoring-mutation-auth-test-secret-32';

describe('monitoring mutations require admin when auth is on', () => {
  let server: Server;
  let base: string;
  let adminKey = '';
  let chatKey = '';
  const keyIds: string[] = [];

  beforeAll(async () => {
    const admin = createApiKey({ name: 'monitor-admin', userId: 'monitor-admin', scopes: ['admin'] });
    const chat = createApiKey({ name: 'monitor-chat', userId: 'monitor-chat', scopes: ['chat'] });
    adminKey = admin.key;
    chatKey = chat.key;
    keyIds.push(admin.apiKey.id, chat.apiKey.id);

    const app = express();
    app.set('authEnabled', true);
    app.set('jwtSecret', SECRET);
    app.use('/api/health', health);
    app.use('/api/metrics', metrics);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const id of keyIds) revokeApiKey(id);
  });

  const routes = ['/api/health/gc', '/api/metrics/reset'] as const;

  it('requires the admin scope', () => {
    expect(MONITORING_MUTATION_SCOPE).toBe('admin');
  });

  it.each(routes)('rejects %s without a token', async (route) => {
    const response = await fetch(`${base}${route}`, { method: 'POST' });
    expect(response.status).toBe(401);
  });

  it.each(routes)('rejects a chat JWT on %s', async (route) => {
    const token = createUserToken('monitor-chat-user', ['chat'], SECRET, '1h');
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(403);
  });

  it.each(routes)('rejects a chat API key on %s', async (route) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'x-api-key': chatKey },
    });
    expect(response.status).toBe(403);
  });

  it.each(routes)('accepts an admin JWT on %s', async (route) => {
    const token = createUserToken('monitor-admin-user', ['admin'], SECRET, '1h');
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
  });

  it.each(routes)('accepts an admin API key on %s', async (route) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminKey}` },
    });
    expect(response.status).toBe(200);
  });

  it.each(routes)('still refuses a forwarded address on %s', async (route) => {
    const token = createUserToken('monitor-admin-user', ['admin'], SECRET, '1h');
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-forwarded-for': '198.51.100.2',
      },
    });
    expect(response.status).toBe(403);
  });
});
