/**
 * Audit de sécurité du 21/10/2026, constat n° 6 (high).
 *
 * `buddy daemon` et `buddy server --no-auth` donnent à toute requête du
 * bouclage une identité admin anonyme. Aucune route HTTP ne vérifiait `Host`
 * ni `Origin`, et le CSRF n'est installé qu'avec l'authentification : une
 * page web ouverte dans le navigateur de l'opérateur (client du bouclage)
 * exécutait `view_file` par un simple formulaire inter-sites, et lisait la
 * réponse après rebinding DNS (Host étranger). Le WebSocket refusait déjà ces
 * origines. Banc : le vrai serveur sans authentification, des requêtes HTTP
 * forgées comme celles d'un navigateur.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MARKER = 'N06-CONTENU-FACTICE-5e2b';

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

describe('audit n° 6 — serveur sans authentification et navigateurs', { timeout: 60_000 }, () => {
  let workspace: string;
  let previousCwd: string;
  let port: number;
  let stop: () => Promise<void>;
  const form = (file: string) => `confirmed=true&parameters%5Bpath%5D=${encodeURIComponent(file)}`;

  beforeAll(async () => {
    previousCwd = process.cwd();
    workspace = makeTmpDir('cb-audit-n06-', repoScratchRoot(REPO_ROOT));
    fs.writeFileSync(path.join(workspace, 'note.txt'), MARKER);
    process.chdir(workspace);
    // Agent serveur réel ; aucun appel au fournisseur (view_file est exécuté directement).
    vi.stubEnv('GROK_API_KEY', 'cle-factice');
    vi.stubEnv('GROK_BASE_URL', 'http://127.0.0.1:9/v1');
    const { startServer, stopServer } = await import('../../../src/server/index.js');
    const started = await startServer({
      port: 0, host: '127.0.0.1', authEnabled: false,
      websocketEnabled: false, logging: false, rateLimit: false,
    } as never);
    port = (started.server.address() as AddressInfo).port;
    stop = () => stopServer(started.server);
  });

  afterAll(async () => {
    await stop?.();
    vi.unstubAllEnvs();
    process.chdir(previousCwd);
    removeTestDir(workspace);
  });

  it('refuse un formulaire inter-sites (Origin étranger) vers un outil', async () => {
    const reply = await request(port, {
      method: 'POST',
      path: '/api/tools/view_file/execute',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: form(path.join(workspace, 'note.txt')),
    });
    expect(reply.body).not.toContain(MARKER);
    expect(reply.status).toBe(403);
  });

  it('refuse un Host étranger (rebinding DNS), même en même origine', async () => {
    const reply = await request(port, {
      method: 'POST',
      path: '/api/tools/view_file/execute',
      headers: {
        host: `rebind.evil.example:${port}`,
        origin: `http://rebind.evil.example:${port}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ confirmed: true, parameters: { path: path.join(workspace, 'note.txt') } }),
    });
    expect(reply.body).not.toContain(MARKER);
    expect(reply.status).toBe(403);
  });

  it('refuse une requête inter-sites sans Origin (Sec-Fetch-Site)', async () => {
    const reply = await request(port, {
      method: 'GET',
      path: '/api/tools',
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(reply.status).toBe(403);
  });

  it('accepte un client local sans Origin (curl, scripts)', async () => {
    const reply = await request(port, {
      method: 'POST',
      path: '/api/tools/view_file/execute',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmed: true, parameters: { path: path.join(workspace, 'note.txt') } }),
    });
    expect(reply.body).toContain(MARKER);
    expect(reply.status).toBe(200);
  });

  it('accepte une page servie par le serveur lui-même (même origine)', async () => {
    const reply = await request(port, {
      method: 'GET',
      path: '/api/tools',
      headers: { host: `localhost:${port}`, origin: `http://localhost:${port}`, 'sec-fetch-site': 'same-origin' },
    });
    expect(reply.status).toBe(200);
  });
});
