/**
 * Chasse aux bugs 2026-11-09 — reproduction.
 *
 * `app.use('/api/webhooks', createWebhookRoutes())` (src/server/index.ts) est monté
 * sans `requireScope`, avant les routes inline du même préfixe qui exigent `admin`.
 * Ce test affirme le comportement CORRECT : une clé de portée `read` ne doit ni créer
 * de déclencheur, ni lire leurs secrets, ni lancer un tour d'agent.
 */
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiKey } from '../../src/server/auth/api-keys.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';

const { enqueueWebhookAgentRun } = vi.hoisted(() => ({
  enqueueWebhookAgentRun: vi.fn(() => ({
    runId: 'webhook_chasse-9nov',
    acceptedAt: '2026-11-09T00:00:00.000Z',
  })),
}));

// Aucun vrai tour d'agent : on observe seulement la mise en file.
vi.mock('../../src/server/webhook-agent-queue.js', () => ({ enqueueWebhookAgentRun }));

describe('routeur /api/webhooks : portée exigée', () => {
  const jwtSecret = 'chasse-9nov-webhooks-scope-secret-40-chars!';
  const home = createIsolatedHome('chasse-webhooks-scope-home-');
  let baseUrl: string;
  let server: Awaited<ReturnType<typeof import('../../src/server/index.js')['startServer']>>['server'];
  let readKey: string;
  let adminKey: string;

  beforeAll(async () => {
    home.enter();
    readKey = createApiKey({ name: 'chasse-read', userId: 'chasse-read-user', scopes: ['read'] }).key;
    adminKey = createApiKey({ name: 'chasse-admin', userId: 'chasse-admin-user', scopes: ['admin'] }).key;

    const { startServer } = await import('../../src/server/index.js');
    const started = await startServer({
      port: 0,
      host: '127.0.0.1',
      authEnabled: true,
      jwtSecret,
      websocketEnabled: false,
      logging: false,
      rateLimit: false,
      cors: false,
    });
    server = started.server;
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (server) {
      const { stopServer } = await import('../../src/server/index.js');
      await stopServer(server);
    }
    const { resetWebhookTriggerManager } = await import('../../src/triggers/webhook-trigger.js');
    resetWebhookTriggerManager();
    home.leave();
  });

  function call(method: string, path: string, key: string, body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  it('témoin : la route inline POST /api/webhooks refuse déjà une clé read', async () => {
    const res = await call('POST', '/api/webhooks', readKey, { name: 'n', agentMessage: 'm' });
    expect(res.status).toBe(403);
  });

  it('refuse à une clé read la création d’un déclencheur persistant', async () => {
    const res = await call('POST', '/api/webhooks/triggers', readKey, {
      name: 'chasse-create',
      source: 'generic',
      events: ['chasse-create'],
      action: 'prompt choisi par l’appelant',
    });
    expect(res.status).toBe(403);
  });

  it('ne divulgue pas les secrets des déclencheurs à une clé read', async () => {
    const seeded = await call('POST', '/api/webhooks/triggers', adminKey, {
      name: 'chasse-secret',
      source: 'generic',
      events: ['chasse-secret'],
      action: 'action admin',
      secret: 'x'.repeat(32),
    });
    expect(seeded.status).toBe(201); // témoin : la route est joignable (CSRF, routage)

    const res = await call('GET', '/api/webhooks/triggers', readKey);
    const text = await res.text();
    expect(text).not.toContain('x'.repeat(32));
    expect(res.status).toBe(403);
  });

  it('ne met pas de tour d’agent en file pour une clé read', async () => {
    const seeded = await call('POST', '/api/webhooks/triggers', adminKey, {
      name: 'chasse-fire',
      source: 'generic',
      events: ['chasse-fire'],
      action: 'tour d’agent outillé',
    });
    expect(seeded.status).toBe(201);
    enqueueWebhookAgentRun.mockClear();

    const res = await call('POST', '/api/webhooks/generic', readKey, { event: 'chasse-fire' });
    expect(enqueueWebhookAgentRun).not.toHaveBeenCalled();
    expect(res.status).toBe(403);
  });
});
