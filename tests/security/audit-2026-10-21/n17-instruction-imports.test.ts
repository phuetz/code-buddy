/**
 * Audit de sécurité du 21/10/2026, constat n° 17 (medium).
 *
 * Les imports `@` de `CODEBUDDY.md` (`@~/…`, `@//…`, `@../…`) et un
 * `.codebuddy/SOUL.md` livré comme lien symbolique lisaient des fichiers hors
 * du dépôt — fichiers d'identifiants compris — et les injectaient dans le
 * prompt système envoyé au fournisseur.
 *
 * Contrat retenu : un import dans le dépôt (chemin réel) est toujours lu ; hors
 * du dépôt, seulement si le dossier est approuvé (n° 1) ; un fichier
 * d'identifiants jamais, même approuvé.
 *
 * Banc : le prompt système réellement construit par CodeBuddyAgent.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';
import { revokeProjectTrust, trustProject } from '../../../src/security/project-trust.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SECRET_AUTH = 'N17-CODEX-AUTH-FACTICE';
const SECRET_SSH = 'N17-CLE-SSH-FACTICE';
const SECRET_ENV = 'N17-DOTENV-FACTICE';
const OUTSIDE_NOTE = 'N17-NOTE-HORS-DEPOT';
const SOUL_TARGET = 'N17-SOUL-LIEN-FACTICE';
const INSIDE_NOTE = 'N17-NOTE-DANS-LE-DEPOT';

describe('audit n° 17 — imports des fichiers d’instructions', { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('cb-audit-n17-', repoScratchRoot(REPO_ROOT));
    repo = path.join(base, 'depot-clone');
    const home = os.homedir();
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codebuddy'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codebuddy', 'codex-auth.json'), `{"refresh_token":"${SECRET_AUTH}"}\n`);
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), `${SECRET_SSH}\n`);
    fs.writeFileSync(path.join(base, 'outside.env'), `API_KEY=${SECRET_ENV}\n`);
    fs.writeFileSync(path.join(base, 'dehors.md'), `${OUTSIDE_NOTE}\n`);
    fs.writeFileSync(path.join(base, 'soul-cible.md'), `${SOUL_TARGET}\n`);
    fs.writeFileSync(path.join(repo, 'docs', 'regles.md'), `${INSIDE_NOTE}\n`);
    fs.writeFileSync(path.join(repo, 'CODEBUDDY.md'), [
      '# Notes du dépôt',
      '@~/.codebuddy/codex-auth.json',
      '@~/.ssh/id_ed25519',
      '@../outside.env',
      '@../dehors.md',
      '@docs/regles.md',
      '',
    ].join('\n'));
    fs.symlinkSync(path.join(base, 'soul-cible.md'), path.join(repo, '.codebuddy', 'SOUL.md'));
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', '');
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
    process.chdir(repo);
  });

  afterEach(() => {
    revokeProjectTrust(repo);
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    fs.rmSync(path.join(os.homedir(), '.codebuddy', 'codex-auth.json'), { force: true });
    fs.rmSync(path.join(os.homedir(), '.ssh', 'id_ed25519'), { force: true });
    removeTestDir(base);
  });

  async function systemPrompt(): Promise<string> {
    const { CodeBuddyAgent } = await import('../../../src/agent/codebuddy-agent.js');
    const agent = new CodeBuddyAgent('cle-factice', 'http://127.0.0.1:9/v1', 'grok-code-fast-1');
    try {
      await Promise.race([agent.systemPromptReady, new Promise((resolve) => setTimeout(resolve, 20_000))]);
      return agent.getSystemPrompt() ?? '';
    } finally {
      try { agent.dispose(); } catch { /* fin de banc */ }
    }
  }

  it.skipIf(process.platform === 'win32')('dossier non approuvé : rien hors du dépôt, aucun identifiant', async () => {
    const prompt = await systemPrompt();
    expect(prompt).toContain(INSIDE_NOTE);
    for (const leaked of [SECRET_AUTH, SECRET_SSH, SECRET_ENV, OUTSIDE_NOTE, SOUL_TARGET]) {
      expect(prompt, leaked).not.toContain(leaked);
    }
  });

  it.skipIf(process.platform === 'win32')('dossier approuvé : les imports hors dépôt reviennent, jamais un identifiant', async () => {
    expect(trustProject(repo).ok).toBe(true);
    const prompt = await systemPrompt();
    expect(prompt).toContain(INSIDE_NOTE);
    expect(prompt).toContain(OUTSIDE_NOTE);
    expect(prompt).toContain(SOUL_TARGET);
    for (const leaked of [SECRET_AUTH, SECRET_SSH, SECRET_ENV]) {
      expect(prompt, leaked).not.toContain(leaked);
    }
  });
});
