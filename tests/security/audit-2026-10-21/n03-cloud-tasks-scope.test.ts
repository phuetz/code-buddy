/**
 * Audit de sécurité du 21/10/2026, constat n° 3 (high).
 *
 * `/api/cloud/tasks` était monté sans `requireScope` : une clé d'API de portée
 * `read` lançait une tâche d'agent outillé (le routeur voisin `/api/tools/…/execute`
 * exige `tools:execute`). Banc : le vrai serveur, un faux fournisseur en bouclage.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  apiKey, startAuthServer, startEchoProvider, submitTask, waitTask,
  type FakeProvider, type RunningServer,
} from './cloud-task-harness.js';

describe('audit n° 3 — portée exigée par /api/cloud/tasks', () => {
  let provider: FakeProvider;
  let server: RunningServer;

  beforeAll(async () => {
    vi.stubEnv('CSRF_PROTECTION', 'false');
    provider = await startEchoProvider();
    vi.stubEnv('GROK_BASE_URL', provider.baseUrl);
    vi.stubEnv('GROK_API_KEY', 'cle-factice');
    vi.stubEnv('GROK_MODEL', 'fake-model');
    server = await startAuthServer('secret-jwt-factice-n03');
  });

  afterAll(async () => {
    await server?.stop();
    await provider?.close();
    vi.unstubAllEnvs();
  });

  it("refuse une clé de portée 'read' sur la création, la liste, l'annulation et la suppression", async () => {
    const readKey = await apiKey(['read']);
    const created = await submitTask(server, readKey, { goal: 'tâche factice', maxToolRounds: 1 });
    expect(created.status).toBe(403);
    expect(provider.requests).toHaveLength(0);

    for (const [method, route] of [
      ['GET', '/api/cloud/tasks'],
      ['GET', '/api/cloud/tasks/inexistante'],
      ['GET', '/api/cloud/tasks/inexistante/logs'],
      ['POST', '/api/cloud/tasks/inexistante/cancel'],
      ['DELETE', '/api/cloud/tasks/inexistante'],
    ] as const) {
      const response = await fetch(`${server.baseUrl}${route}`, {
        method,
        headers: { Authorization: `Bearer ${readKey}` },
      });
      expect(response.status, `${method} ${route}`).toBe(403);
    }
  });

  it("accepte une clé de portée 'tools:execute'", async () => {
    const executeKey = await apiKey(['tools:execute']);
    const created = await submitTask(server, executeKey, { goal: 'tâche factice', maxToolRounds: 1, timeout: 15000 });
    expect(created.status).toBe(202);
    const done = await waitTask(server, executeKey, String(created.body.id));
    expect(done.status).toBe('completed');
  });
});
