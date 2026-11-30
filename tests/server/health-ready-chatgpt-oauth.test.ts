import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/database/database-manager.js', () => ({
  getDatabaseManager: () => ({
    isInitialized: () => true,
    getDatabase: () => ({ prepare: () => ({ get: () => ({ ok: 1 }) }) }),
  }),
}));

// ChatGPT OAuth (Codex Responses backend): the access token is not an OpenAI API key, so a
// GET /models answers 401 even while chat works. Observed on the brain on 2026-11-05.
vi.mock('../../src/utils/provider-detector.js', () => ({
  detectProviderFromEnv: () => ({
    provider: 'chatgpt',
    apiKey: 'oauth-access-token',
    baseURL: 'https://chatgpt.invalid/backend-api/codex',
    defaultModel: 'gpt-test',
    apiMode: 'chatgpt-responses',
    authMode: 'oauth',
    source: 'oauth',
  }),
}));

import healthRoutes from '../../src/server/routes/health.js';

function getJson(port: number, pathname: string): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('health readiness with ChatGPT OAuth', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    app.use('/api/health', healthRoutes);
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it('does not probe /models with the OAuth token and stays ready', async () => {
    vi.stubEnv('GROK_API_KEY', '');
    vi.stubEnv('GROK_BASE_URL', '');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 401 }));

    const response = await getJson(port, '/api/health/ready');
    const checks = response.body.checks as Record<string, unknown>;

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(checks.providerApi).toBeUndefined();
    expect(response.status).toBe(200);
    expect(response.body.ready).toBe(true);
  });
});
