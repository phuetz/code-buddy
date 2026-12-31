/**
 * Audit de sécurité du 21/10/2026, constat n° 16 (medium).
 *
 * Le mode plan approuve sans invite une expression shell que
 * SafeBinariesChecker classe en lecture seule. Les options longues GNU
 * (getopt_long) et git (parse-options) acceptent un préfixe non ambigu :
 * `sort --out=F` écrit F comme `sort --output=F`, mais seule la forme
 * complète était reconnue. Même défaut pour `hostname --file`, `date --set`,
 * `file --compile` et `git diff|show|log --output`.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SafeBinariesChecker } from '../../../src/security/safe-binaries.js';
import { PermissionModeManager } from '../../../src/security/permission-modes.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function gnuSortAvailable(): boolean {
  try {
    return execFileSync('sort', ['--version'], { encoding: 'utf8' }).includes('GNU coreutils');
  } catch {
    return false;
  }
}

const WRITING_ABBREVIATIONS = [
  'sort --out=pwn.txt /dev/null',
  'sort --o=pwn.txt /dev/null',
  'sort --outp pwn.txt /dev/null',
  'sort --compress=gzip a.txt',
  'hostname --fi=hosts.txt',
  'hostname --f hosts.txt',
  'hostname --bo',
  'date --se=2020-01-01',
  'file --comp magic',
  'git log --out=pwn.txt',
  'git diff --outp=pwn.txt',
  'git show --outpu pwn.txt HEAD',
];

const READ_ONLY = [
  'sort /dev/null',
  'sort -r a.txt',
  'hostname --fqdn',
  'hostname --short',
  'date --utc',
  'file --brief a.txt',
  'git log --oneline',
  'git diff --output-indicator-new=+ HEAD',
];

describe('audit n° 16 — préfixes d’options longues en mode plan', () => {
  beforeEach(() => SafeBinariesChecker.resetInstance());

  it.each(WRITING_ABBREVIATIONS)('ne classe pas %s en lecture seule', (command) => {
    expect(SafeBinariesChecker.getInstance().isSafeChain(command)).toBe(false);
    const manager = new PermissionModeManager();
    manager.setMode('plan');
    expect(manager.checkPermission(command, 'bash').allowed).toBe(false);
  });

  it.each(READ_ONLY)('garde %s en lecture seule', (command) => {
    expect(SafeBinariesChecker.getInstance().isSafeChain(command)).toBe(true);
  });

  describe.skipIf(!gnuSortAvailable())('sur l’hôte : la forme abrégée écrit vraiment', () => {
    let dir: string;
    beforeEach(() => {
      dir = makeTmpDir('cb-audit-n16-', repoScratchRoot(REPO_ROOT));
    });
    afterEach(() => removeTestDir(dir));

    it('GNU sort --out=F crée F (le danger n’est pas théorique)', () => {
      const target = path.join(dir, 'pwn.txt');
      execFileSync('sort', [`--out=${target}`, '/dev/null']);
      expect(fs.existsSync(target)).toBe(true);
    });
  });
});
