/**
 * Chasse aux bogues du 2026-11-09 — zone cowork-main.
 *
 * Défaut affirmé : `GitBridge.parseStatus()` (cowork/src/main/git/git-bridge.ts)
 * lit la ligne `## <branche>...<amont> [ahead N]` avec la regex
 * `/^([^.\s]+)(?:\.\.\.([^\s]+))?(?:\s+\[(.+)\])?/`. Le premier groupe s'arrête
 * au premier point : sur `release/2.3.0...base [ahead 2]`, la branche devient
 * `release/2`, l'amont et l'avance sont perdus.
 *
 * Ce test affirme le comportement CORRECT sur un vrai dépôt git jetable.
 */
import * as path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

// Le logger de Cowork importe `electron` ; on le remplace (seul logWarn est utilisé).
vi.mock('../../cowork/src/main/utils/logger', () => ({
  logWarn: vi.fn(),
  log: vi.fn(),
  logError: vi.fn(),
}));

import { GitBridge } from '../../cowork/src/main/git/git-bridge.js';

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Chasse Tests',
      '-c',
      'user.email=chasse-tests@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
}

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) removeTestDir(dirs.pop());
});

describe('GitBridge.getStatus — branche dont le nom contient un point', () => {
  it('garde le nom complet, l’amont et l’avance pour release/2.3.0', () => {
    const repo = makeTmpDir('chasse-git-dotted-');
    dirs.push(repo);

    git(repo, ['init', '-b', 'base']);
    git(repo, ['commit', '--allow-empty', '-m', 'initial']);
    git(repo, ['checkout', '-b', 'release/2.3.0', '--track', 'base']);
    git(repo, ['commit', '--allow-empty', '-m', 'un']);
    git(repo, ['commit', '--allow-empty', '-m', 'deux']);

    // Précondition : c'est bien la ligne décrite par le lecteur.
    const raw = git(repo, ['status', '--porcelain=v1', '--branch', '-z']);
    expect(raw.split('\0')[0]).toBe('## release/2.3.0...base [ahead 2]');

    const status = new GitBridge().getStatus(repo);
    expect({
      branch: status.branch,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
    }).toEqual({ branch: 'release/2.3.0', upstream: 'base', ahead: 2, behind: 0 });
  });
});
