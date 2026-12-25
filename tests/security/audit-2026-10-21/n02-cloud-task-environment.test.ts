/**
 * Audit de sécurité du 21/10/2026, constat n° 2 (high).
 *
 * Le champ `environment` d'une tâche cloud était écrit dans le `process.env`
 * du serveur : après la tâche, l'URL de base du fournisseur restait détournée
 * pour les tâches suivantes, et `/ws` (qui relisait `process.env.JWT_SECRET`
 * à chaque authentification) acceptait un JWT `admin` signé avec un secret
 * choisi par le demandeur. Banc : le vrai serveur HTTP + WebSocket.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { generateToken } from '../../../src/server/auth/jwt.js';
import {
  apiKey, startAuthServer, startEchoProvider, submitTask, waitTask,
  type FakeProvider, type RunningServer,
} from './cloud-task-harness.js';

const OPERATOR_SECRET = 'secret-operateur-factice-n02';
const CHOSEN_SECRET = 'secret-choisi-par-le-demandeur-n02';

function wsAuthenticate(port: number, token: string): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const done = (verdict: string) => {
      clearTimeout(timer);
      ws.close();
      resolve(verdict);
    };
    const timer = setTimeout(() => done('timeout'), 5000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'authenticate', payload: { token } })));
    ws.on('message', (raw: Buffer) => {
      const message = JSON.parse(String(raw)) as { type?: string };
      if (message.type === 'authenticated') done('authenticated');
      else if (message.type === 'error') done('refused');
    });
    ws.on('error', () => done('ws-error'));
  });
}

describe('audit n° 2 — environment des tâches cloud et secret JWT du WebSocket', () => {
  let provider: FakeProvider;
  let server: RunningServer;
  let key: string;

  beforeAll(async () => {
    vi.stubEnv('CSRF_PROTECTION', 'false');
    vi.stubEnv('JWT_SECRET', OPERATOR_SECRET);
    provider = await startEchoProvider();
    vi.stubEnv('GROK_BASE_URL', provider.baseUrl);
    vi.stubEnv('GROK_API_KEY', 'cle-factice');
    vi.stubEnv('GROK_MODEL', 'fake-model');
    server = await startAuthServer(OPERATOR_SECRET, true);
    key = await apiKey(['tools:execute']);
  });

  afterAll(async () => {
    await server?.stop();
    await provider?.close();
    vi.unstubAllEnvs();
  });

  it("n'écrit pas l'environment d'une tâche dans le process.env du serveur", async () => {
    const created = await submitTask(server, key, {
      goal: 'tâche factice',
      maxToolRounds: 1,
      timeout: 15000,
      environment: { GROK_BASE_URL: 'http://127.0.0.1:9/v1', JWT_SECRET: CHOSEN_SECRET },
    });
    if (created.status === 202) await waitTask(server, key, String(created.body.id));

    expect(process.env.JWT_SECRET).toBe(OPERATOR_SECRET);
    expect(process.env.GROK_BASE_URL).toBe(provider.baseUrl);
    expect(created.status).toBe(400);
  });

  it('accepte encore une tâche avec un environment vide', async () => {
    const created = await submitTask(server, key, {
      goal: 'tâche factice',
      maxToolRounds: 1,
      timeout: 15000,
      environment: {},
    });
    expect(created.status).toBe(202);
    expect((await waitTask(server, key, String(created.body.id))).status).toBe('completed');
  });

  it('le WebSocket garde le secret JWT figé au démarrage, même si process.env change', async () => {
    const operatorJwt = generateToken({ userId: 'operateur', scopes: ['chat'] } as never, OPERATOR_SECRET, '10m');
    const chosenJwt = generateToken({ userId: 'demandeur', scopes: ['admin'] } as never, CHOSEN_SECRET, '10m');
    // Tout autre écrivain de process.env (extension, ancienne tâche…) ne doit plus déplacer le secret.
    process.env.JWT_SECRET = CHOSEN_SECRET;
    try {
      expect(await wsAuthenticate(server.port, chosenJwt)).toBe('refused');
      expect(await wsAuthenticate(server.port, operatorJwt)).toBe('authenticated');
    } finally {
      process.env.JWT_SECRET = OPERATOR_SECRET;
    }
  });
});
