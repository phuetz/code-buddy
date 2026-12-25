/**
 * Banc partagé des constats n° 2, 3 et 4 de l'audit du 21/10/2026 : le vrai
 * serveur HTTP sur le bouclage, un faux fournisseur compatible OpenAI qui
 * renvoie le message utilisateur, des clés d'API factices.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ApiScope } from '../../../src/server/types.js';

export interface FakeProvider {
  baseUrl: string;
  requests: string[];
  close(): Promise<void>;
}

/** Faux fournisseur : chaque requête est capturée ; la réponse renvoie le message utilisateur. */
export async function startEchoProvider(): Promise<FakeProvider> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push(body);
      let userText = '';
      try {
        const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: unknown }> };
        const user = parsed.messages?.find((m) => m.role === 'user');
        userText = typeof user?.content === 'string' ? user.content : '';
      } catch {
        /* corps non JSON */
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'x', object: 'chat.completion', created: 0, model: 'fake-model',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: `ECHO:${userText}` } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface RunningServer {
  baseUrl: string;
  port: number;
  stop(): Promise<void>;
}

export async function startAuthServer(jwtSecret: string, websocketEnabled = false): Promise<RunningServer> {
  const { startServer, stopServer } = await import('../../../src/server/index.js');
  const started = await startServer({
    port: 0,
    host: '127.0.0.1',
    authEnabled: true,
    jwtSecret,
    websocketEnabled,
    logging: false,
    rateLimit: false,
    cors: false,
  } as never);
  const port = (started.server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    stop: () => stopServer(started.server),
  };
}

export async function apiKey(scopes: ApiScope[]): Promise<string> {
  const { createApiKey } = await import('../../../src/server/auth/api-keys.js');
  return createApiKey({ name: `audit-${scopes.join('-')}`, userId: `audit-${scopes.join('-')}`, scopes }).key;
}

export async function submitTask(
  server: RunningServer,
  key: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${server.baseUrl}/api/cloud/tasks`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Attend la fin d'une tâche (statut terminal) et renvoie son dernier état. */
export async function waitTask(server: RunningServer, key: string, id: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 20_000;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const response = await fetch(`${server.baseUrl}/api/cloud/tasks/${id}`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    last = (await response.json()) as Record<string, unknown>;
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(String(last.status))) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last;
}
