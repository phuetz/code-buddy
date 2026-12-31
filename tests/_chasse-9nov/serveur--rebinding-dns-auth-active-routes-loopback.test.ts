/**
 * Chasse aux bogues du 09/11/2026 — zone serveur.
 *
 * Avec l'authentification ACTIVE, le garde anti-navigateur (contrôle du Host
 * contre le rebinding DNS, `anonymous-browser-guard.ts`) n'est pas monté
 * (`src/server/index.ts`, `if (!config.authEnabled)`). Or des routes montées
 * avant l'authentification accordent l'accès au seul critère « socket loopback
 * directe sans en-tête de proxy » : l'album photo (`requireAlbumAccess`) et le
 * code d'appairage mobile (`loopbackOnlyMiddleware`). Une page dont le domaine
 * a été rebasculé vers 127.0.0.1 est en même origine : elle envoie un Host
 * étranger et lit la réponse.
 *
 * Attendu : un Host qui ne nomme pas le bouclage est refusé sur toute route
 * accordée au bouclage sans jeton, quel que soit `authEnabled`.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateToken } from '../../src/server/auth/jwt.js';

interface Reply { status: number; body: string }

function request(port: number, options: {
  method?: string; path: string; headers?: Record<string, string>; body?: string;
}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('serveur authentifié — rebinding DNS sur les routes accordées au bouclage', { timeout: 60_000 }, () => {
  let port: number;
  let stop: () => Promise<void>;

  const rebound = () => ({
    host: `rebind.evil.example:${port}`,
    origin: `http://rebind.evil.example:${port}`,
  });

  beforeAll(async () => {
    vi.stubEnv('CODEBUDDY_MOBILE_PWA', 'true');
    vi.stubEnv('GROK_API_KEY', 'cle-factice');
    vi.stubEnv('GROK_BASE_URL', 'http://127.0.0.1:9/v1');
    const { startServer, stopServer } = await import('../../src/server/index.js');
    const started = await startServer({
      port: 0, host: '127.0.0.1', authEnabled: true, jwtSecret: 'f'.repeat(40),
      websocketEnabled: false, logging: false, rateLimit: false,
    } as never);
    port = (started.server.address() as AddressInfo).port;
    stop = () => stopServer(started.server);
  });

  afterAll(async () => {
    await stop?.();
    vi.unstubAllEnvs();
  });

  it('témoin : le client local (Host de bouclage) garde l’accès à l’album avec un jeton, et seulement ainsi', async () => {
    const host = `127.0.0.1:${port}`;
    const album = { path: '/__codebuddy__/mobile/album' };
    expect((await request(port, { ...album, headers: { host } })).status).toBe(401);
    const token = generateToken({ sub: 'local', scopes: ['chat'], type: 'user' }, 'f'.repeat(40), '1h');
    const reply = await request(port, { ...album, headers: { host, authorization: `Bearer ${token}` } });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('entries');
  });

  it('refuse l’album à une page rebasculée (Host étranger, sans jeton)', async () => {
    const reply = await request(port, {
      path: '/__codebuddy__/mobile/album',
      headers: rebound(),
    });
    expect([401, 403], `réponse ${reply.status} ${reply.body}`).toContain(reply.status);
    expect(reply.body).not.toContain('entries');
  });

  it('refuse le code d’appairage à une page rebasculée (Host étranger, sans jeton)', async () => {
    const reply = await request(port, {
      method: 'POST',
      path: '/api/mobile/pairing-code',
      headers: { ...rebound(), 'content-type': 'application/json' },
      body: '{}',
    });
    expect([401, 403], `réponse ${reply.status} ${reply.body}`).toContain(reply.status);
    expect(reply.body).not.toContain('pairingCode');
  });

  it('témoin : l’opérateur local (Host de bouclage) obtient toujours un code', async () => {
    const reply = await request(port, {
      method: 'POST',
      path: '/api/mobile/pairing-code',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('pairingCode');
  });
});
