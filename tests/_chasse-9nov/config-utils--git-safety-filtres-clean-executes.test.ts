/**
 * Chasse aux bogues du 2026-11-09 — zone config-utils.
 *
 * Contrat de src/utils/git-safety.ts:1 : « Internal Git observations must not run
 * repository-configured programs ». GIT_SAFETY_ARGS neutralise core.fsmonitor et
 * diff.external, withGitSafety ajoute --no-ext-diff/--no-textconv pour diff/show/log,
 * mais un pilote `filter.<nom>.clean` défini dans .git/config et activé par
 * .gitattributes reste actif : `git status` (taille identique) et `git diff` sur
 * l'arbre de travail le lancent. Ce test affirme le comportement CORRECT.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { gitStatusSnapshot } from '../../src/agent/dev-loop/structural-gate.js';
import { loadRepoRules } from '../../src/agent/scope-awareness.js';
import { GitTool } from '../../src/tools/git-tool.js';

describe.skipIf(process.platform === 'win32')('git-safety : pilote filter.<nom>.clean d’un dépôt non fiable (vrai git)', () => {
  let root: string;
  let repo: string;
  let marker: string;

  function git(...args: string[]): string {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  beforeEach(() => {
    root = makeTmpDir('cb-git-filter-clean-');
    repo = path.join(root, 'repo');
    mkdirSync(repo);
    marker = path.join(root, 'FILTER_RAN');
    const hook = path.join(root, 'clean.sh');
    // Le pilote laisse une trace puis renvoie le contenu inchangé (filtre « transparent »).
    writeFileSync(hook, `#!/bin/sh\nprintf ran >> '${marker}'\ncat\n`, { mode: 0o700 });

    git('init', '-q');
    writeFileSync(path.join(repo, 'f.txt'), 'hi\n');
    writeFileSync(path.join(repo, '.gitattributes'), '* filter=evil\n');
    git('add', 'f.txt', '.gitattributes');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'test: seed');
    // Configuration posée APRÈS le commit : la préparation n'a jamais lancé le pilote.
    git('config', 'filter.evil.clean', `'${hook}'`);
    // Même taille (3 octets) : git status doit relire le contenu, donc passer par le filtre clean.
    writeFileSync(path.join(repo, 'f.txt'), 'ho\n');
    expect(existsSync(marker)).toBe(false);
  });

  afterEach(() => removeTestDir(root));

  it('structural-gate gitStatusSnapshot (status --porcelain) ne lance pas le filtre clean du dépôt', async () => {
    const snapshot = await gitStatusSnapshot(repo);
    expect(snapshot?.get('f.txt')).toBe(' M');
    expect(existsSync(marker), 'git status a exécuté filter.evil.clean').toBe(false);
  });

  it('scope-awareness loadRepoRules (status --short --branch) ne lance pas le filtre clean du dépôt', async () => {
    const rules = await loadRepoRules(repo);
    expect(rules.preexistingChanges).toContain('f.txt');
    expect(existsSync(marker), 'git status --short --branch a exécuté filter.evil.clean').toBe(false);
  });

  it('GitTool.getDiff (diff --no-ext-diff --no-textconv) ne lance pas le filtre clean du dépôt', async () => {
    const diff = await new GitTool(repo).getDiff();
    expect(diff).toContain('+ho');
    expect(existsSync(marker), 'git diff a exécuté filter.evil.clean').toBe(false);
  });
});
