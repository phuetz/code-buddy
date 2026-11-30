/**
 * Chasse aux bugs 2026-11-09 — zone agent-autonomie.
 *
 * Défaut affirmé : la garde de portée de `runFleetTick` (étape 8) lit
 * `git diff --name-only`, qui ignore les fichiers NON SUIVIS. Un fichier créé
 * par l'agent hors de `filesToModify` passe donc la garde, puis l'étape 9
 * (`git add .`) l'indexe et le commite avec « complete: <id> by <host> ».
 *
 * Banc : vrai dépôt git jetable ; seuls `pull` et l'envoi distant sont
 * remplacés (pas de remote). Tout le reste (status, diff, checkout, add,
 * commit) est le vrai git, comme `defaultGitRun` (avec `withGitSafety`).
 *
 * Le témoin (fichier SUIVI modifié hors portée) prouve que le banc voit la
 * garde quand elle fonctionne.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/fleet/saga-store.js', () => ({
  loadRelevantSagaLessons: async () => [],
}));

import { runFleetTick } from '../../src/agent/autonomous/fleet-tick-handler.js';
import { withGitSafety } from '../../src/utils/git-safety.js';

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'chasse',
    GIT_AUTHOR_EMAIL: 'chasse@example.invalid',
    GIT_COMMITTER_NAME: 'chasse',
    GIT_COMMITTER_EMAIL: 'chasse@example.invalid',
  };
}

function gitSync(args: string[], cwd: string): string {
  return childProcess.execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Vrai git, sauf pull et envoi distant (aucun remote dans le banc). */
async function realGitExceptRemote(
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
  if (args[0] === 'pull' || args[0] === 'push') return { stdout: '', stderr: '', code: 0 };
  try {
    const stdout = childProcess.execFileSync('git', withGitSafety(args), {
      cwd,
      env: gitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr: '', code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.status ?? 1 };
  }
}

let repo: string;

beforeEach(() => {
  repo = makeTmpDir('cb-chasse-fleet-scope-');
  gitSync(['init', '-q'], repo);
  gitSync(['config', 'commit.gpgsign', 'false'], repo);
  fs.mkdirSync(path.join(repo, '.codebuddy'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'journal'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'journal', 'a.md'), 'avant\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'bus de flotte\n');
  fs.writeFileSync(
    path.join(repo, '.codebuddy', 'colab-tasks.json'),
    `${JSON.stringify(
      {
        version: '0.1',
        tasks: [
          {
            id: 'T1',
            title: 'Écrire le journal',
            description: 'Ajouter une ligne au journal',
            status: 'open',
            priority: 'high',
            claimedBy: null,
            claimedAt: null,
            filesToModify: ['journal/a.md'],
            acceptanceCriteria: ['une ligne ajoutée'],
            createdBy: 'test',
            createdAt: '2026-11-09T00:00:00Z',
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  fs.writeFileSync(
    path.join(repo, '.codebuddy', 'colab-worklog.json'),
    `${JSON.stringify({ version: '0.1', entries: [] }, null, 2)}\n`,
  );
  gitSync(['add', '.'], repo);
  gitSync(['commit', '-q', '-m', 'init'], repo);
});

afterEach(() => {
  removeTestDir(repo);
});

describe('runFleetTick — garde de portée et fichiers non suivis', () => {
  it('témoin : un fichier SUIVI modifié hors portée est bloqué (out_of_scope)', async () => {
    const result = await runFleetTick({
      repoPath: repo,
      host: 'h',
      gitRun: realGitExceptRemote,
      agentRun: async () => {
        fs.appendFileSync(path.join(repo, 'journal', 'a.md'), 'ligne\n');
        fs.appendFileSync(path.join(repo, 'README.md'), 'hors portée\n');
        return { stdout: '{"summary":"ok"}', timedOut: false };
      },
    });
    expect(result.kind).toBe('blocked');
    if (result.kind === 'blocked') expect(result.reason).toBe('out_of_scope');
  });

  it('un fichier CRÉÉ hors portée bloque la tâche et n\'est pas commité', async () => {
    const result = await runFleetTick({
      repoPath: repo,
      host: 'h',
      gitRun: realGitExceptRemote,
      agentRun: async () => {
        fs.appendFileSync(path.join(repo, 'journal', 'a.md'), 'ligne\n');
        fs.writeFileSync(path.join(repo, 'OUTSIDE-SCOPE.sh'), 'echo hors portée\n');
        return { stdout: '{"summary":"ok"}', timedOut: false };
      },
    });
    const tracked = gitSync(['ls-files'], repo).split(/\r?\n/).filter(Boolean);
    const lastCommit = gitSync(['log', '-1', '--format=%s', '--name-status'], repo).trim();

    expect.soft(result.kind, `issue du tick ; dernier commit :\n${lastCommit}`).toBe('blocked');
    expect.soft(tracked, 'fichiers suivis après le tick').not.toContain('OUTSIDE-SCOPE.sh');
  });
});
