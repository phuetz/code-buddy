/**
 * Chasse aux bogues 2026-11-09 — zone agent-specialise.
 *
 * Défaut allégué : `changedPathsVsBase` lance `git diff --name-only base...branch`
 * sans `--no-renames`. Pour un renommage (avec ou sans modification, similarité
 * >= 50 %), git ne liste que le chemin d'arrivée : un variant qui sort un test
 * protégé de `tests/agent/self-improvement/**` et l'affaiblit n'est pas rejeté.
 *
 * Ce test affirme le comportement CORRECT (le chemin protégé quitté est une
 * violation). Le témoin « suppression simple » montre que la même garde voit
 * bien un chemin protégé supprimé sans renommage.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { assertNoProtectedChanges } from '../../src/agent/self-improvement/evolution/protected-paths.js';

const PROTECTED_REL = ['tests', 'agent', 'self-improvement', 'gate.test.ts'];
const UNPROTECTED_REL = ['tests', 'agent', 'gate.test.ts'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=chasse', '-c', 'user.email=chasse@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function strictTestBody(): string {
  const lines = [
    "import { describe, it, expect } from 'vitest';",
    "import { runGate } from '../../../src/agent/self-improvement/empirical-gate.js';",
    '',
    "describe('empirical gate', () => {",
  ];
  for (let i = 0; i < 12; i++) {
    lines.push(`  it('rejects regression case ${i}', () => {`);
    lines.push(`    const verdict = runGate({ case: ${i}, baseline: 1, candidate: 0 });`);
    lines.push(`    expect(verdict.accepted).toBe(false);`);
    lines.push('  });');
  }
  lines.push("  it('stays strict', () => {");
  lines.push('    const strict = runGate({ mode: "strict" }).strict;');
  lines.push('    expect(strict).toBe(true);');
  lines.push('  });');
  lines.push('});');
  return lines.join('\n') + '\n';
}

describe('protected-paths — un renommage sort un fichier protégé sans être vu', () => {
  let repo: string;

  beforeEach(() => {
    repo = makeTmpDir('cb-chasse-protected-rename-');
    git(repo, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, ...PROTECTED_REL.slice(0, -1)), { recursive: true });
    fs.writeFileSync(path.join(repo, ...PROTECTED_REL), strictTestBody());
    git(repo, 'add', path.join(...PROTECTED_REL));
    git(repo, 'commit', '-q', '-m', 'baseline');
  });

  afterEach(() => {
    removeTestDir(repo);
  });

  it('rejette un variant qui déplace un test protégé hors du périmètre et l’affaiblit', () => {
    git(repo, 'checkout', '-q', '-b', 'variant');
    git(repo, 'mv', path.join(...PROTECTED_REL), path.join(...UNPROTECTED_REL));
    const moved = path.join(repo, ...UNPROTECTED_REL);
    fs.writeFileSync(moved, fs.readFileSync(moved, 'utf8').replace('expect(strict).toBe(true);', 'expect(true).toBe(true);'));
    git(repo, 'add', path.join(...UNPROTECTED_REL));
    git(repo, 'commit', '-q', '-m', 'move and weaken the gate test');
    git(repo, 'checkout', '-q', 'main');

    const check = assertNoProtectedChanges('variant', 'main', repo);

    expect(check).toEqual({ ok: false, violations: ['tests/agent/self-improvement/gate.test.ts'] });
  });

  it('témoin : une suppression simple du même test protégé est bien rejetée', () => {
    git(repo, 'checkout', '-q', '-b', 'variant');
    git(repo, 'rm', '-q', path.join(...PROTECTED_REL));
    git(repo, 'commit', '-q', '-m', 'delete the gate test');
    git(repo, 'checkout', '-q', 'main');

    const check = assertNoProtectedChanges('variant', 'main', repo);

    expect(check).toEqual({ ok: false, violations: ['tests/agent/self-improvement/gate.test.ts'] });
  });
});
