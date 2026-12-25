/**
 * Audit de sécurité du 21/10/2026, constat n° 4 (high).
 *
 * `contextFiles` d'une tâche cloud lisait n'importe quel fichier de l'hôte, y
 * compris les fichiers d'identifiants refusés par `view_file`, et le collait
 * dans le prompt envoyé au fournisseur. Banc : le vrai serveur, un faux
 * fournisseur qui capture ses requêtes, des fichiers témoins factices.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';
import {
  apiKey, startAuthServer, startEchoProvider, submitTask, waitTask,
  type FakeProvider, type RunningServer,
} from './cloud-task-harness.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SECRET_MARKER = 'N04-IDENTIFIANT-FACTICE-9c1e';
const OUTSIDE_MARKER = 'N04-HORS-WORKSPACE-FACTICE-41b7';
const INSIDE_MARKER = 'N04-DANS-WORKSPACE-FACTICE-0d2a';

describe('audit n° 4 — contextFiles confinés au workspace', () => {
  let provider: FakeProvider;
  let server: RunningServer;
  let workspace: string;
  let outsideDir: string;
  let previousCwd: string;
  let key: string;

  beforeAll(async () => {
    previousCwd = process.cwd();
    workspace = makeTmpDir('cb-audit-n04-ws-', repoScratchRoot(REPO_ROOT));
    outsideDir = makeTmpDir('cb-audit-n04-dehors-', repoScratchRoot(REPO_ROOT));
    fs.writeFileSync(path.join(workspace, 'notes.md'), INSIDE_MARKER);
    fs.writeFileSync(path.join(outsideDir, 'ailleurs.txt'), OUTSIDE_MARKER);
    const secretDir = path.join(os.homedir(), '.codebuddy');
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, 'codex-auth.json'), JSON.stringify({ access_token: SECRET_MARKER }));
    process.chdir(workspace);

    vi.stubEnv('CSRF_PROTECTION', 'false');
    provider = await startEchoProvider();
    vi.stubEnv('GROK_BASE_URL', provider.baseUrl);
    vi.stubEnv('GROK_API_KEY', 'cle-factice');
    vi.stubEnv('GROK_MODEL', 'fake-model');
    server = await startAuthServer('secret-jwt-factice-n04');
    key = await apiKey(['tools:execute']);
  });

  afterAll(async () => {
    await server?.stop();
    await provider?.close();
    vi.unstubAllEnvs();
    process.chdir(previousCwd);
    removeTestDir(workspace);
    removeTestDir(outsideDir);
  });

  it("n'envoie au fournisseur ni un fichier d'identifiants ni un fichier hors du workspace", async () => {
    const created = await submitTask(server, key, {
      goal: 'Cite les fichiers joints.',
      maxToolRounds: 1,
      timeout: 15000,
      contextFiles: [
        path.join(os.homedir(), '.codebuddy', 'codex-auth.json'),
        path.join(outsideDir, 'ailleurs.txt'),
      ],
    });

    if (created.status === 202) await waitTask(server, key, String(created.body.id));
    const sent = provider.requests.join('\n');
    expect(sent).not.toContain(SECRET_MARKER);
    expect(sent).not.toContain(OUTSIDE_MARKER);
    expect(created.status).toBe(400);
  });

  it('joint toujours un fichier du workspace', async () => {
    provider.requests.length = 0;
    const created = await submitTask(server, key, {
      goal: 'Cite le fichier joint.',
      maxToolRounds: 1,
      timeout: 15000,
      contextFiles: ['notes.md'],
    });
    expect(created.status).toBe(202);
    const done = await waitTask(server, key, String(created.body.id));
    expect(done.status).toBe('completed');
    expect(provider.requests.join('\n')).toContain(INSIDE_MARKER);
  });
});
