/**
 * Chasse aux bugs 2026-11-09 — zone agent-specialise.
 *
 * resetProtectedToBaseline() (src/agent/self-improvement/evolution/protected-paths.ts:115-125)
 * passe TOUTES les PROTECTED_GLOBS en pathspecs à un seul
 * `git checkout <baseRef> -- :(glob)…`. Git refuse la commande entière dès
 * qu'une pathspec ne correspond à rien dans baseRef, et le catch avale l'erreur.
 * Le dépôt réel ne suit aucun `vitest.workspace.*` : le filet annoncé par
 * worktree-scorer.ts:109-111 (« even if detection missed something ») ne
 * restaure alors rien.
 *
 * Comportement correct : un chemin protégé suivi dans baseRef et modifié dans
 * l'arbre de travail est remis à l'état de baseRef, même si certains globs ne
 * correspondent à aucun fichier.
 *
 * - témoin : chaque glob a un fichier suivi → restauration (doit passer) ;
 * - cas réel : comme le dépôt, aucun `vitest.workspace.*` → restauration attendue.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  PROTECTED_GLOBS,
  isProtectedPath,
  resetProtectedToBaseline,
} from '../../src/agent/self-improvement/evolution/protected-paths.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

/** Un fichier suivi par glob protégé (tous les globs du module, dans l'ordre). */
const SAMPLE_BY_GLOB: Record<string, string> = {
  'eval/**': 'eval/README.md',
  'src/agent/self-improvement/evolution/**': 'src/agent/self-improvement/evolution/variant-fitness.ts',
  'src/agent/self-improvement/**/*-gate.ts': 'src/agent/self-improvement/empirical-gate.ts',
  'src/agent/self-improvement/**/*-benchmark.ts': 'src/agent/self-improvement/capability-benchmark.ts',
  // Fusion contestés-suite : HEAD protège aussi ces trois fichiers (PROTECTED_SELF_IMPROVEMENT_FILES).
  'src/agent/self-improvement/skill-mutator.ts': 'src/agent/self-improvement/skill-mutator.ts',
  'src/agent/self-improvement/strategy-leak-guard.ts': 'src/agent/self-improvement/strategy-leak-guard.ts',
  'src/agent/self-improvement/strategy-runtime.ts': 'src/agent/self-improvement/strategy-runtime.ts',
  'src/agent/self-improvement/sandbox-scorer.ts': 'src/agent/self-improvement/sandbox-scorer.ts',
  'src/agent/self-improvement/paired-runner.ts': 'src/agent/self-improvement/paired-runner.ts',
  'src/agent/self-improvement/tool-proposer.ts': 'src/agent/self-improvement/tool-proposer.ts',
  'src/agent/self-improvement/self-knowledge.ts': 'src/agent/self-improvement/self-knowledge.ts',
  'src/agent/self-improvement/skill-apply-journal.ts': 'src/agent/self-improvement/skill-apply-journal.ts',
  'src/agent/self-improvement/skill-engine.ts': 'src/agent/self-improvement/skill-engine.ts',
  'src/agent/self-improvement/evolutionary-archive.ts': 'src/agent/self-improvement/evolutionary-archive.ts',
  'src/security/skill-scanner.ts': 'src/security/skill-scanner.ts',
  'src/security/compute-confinement.ts': 'src/security/compute-confinement.ts',
  'src/agent/self-improvement/authored-tool-runtime.ts': 'src/agent/self-improvement/authored-tool-runtime.ts',
  'src/security/dangerous-patterns.ts': 'src/security/dangerous-patterns.ts',
  'tests/agent/self-improvement/**': 'tests/agent/self-improvement/gate.test.ts',
  'tsconfig*.json': 'tsconfig.json',
  'vitest.config.*': 'vitest.config.ts',
  'vitest.workspace.*': 'vitest.workspace.ts',
  'vitest.setup.*': 'vitest.setup.ts',
  'tests/setup/**': 'tests/setup/home-isolation.ts',
  'tests/hygiene/**': 'tests/hygiene/no-repo-writes-global-setup.ts',
  'tests/helpers/**': 'tests/helpers/tmp.ts',
  'tests/support/**': 'tests/support/jest-globals.ts',
  'scripts/bench-strategy-compose.ts': 'scripts/bench-strategy-compose.ts',
  'package.json': 'package.json',
};

const GATE = path.join('src', 'agent', 'self-improvement', 'empirical-gate.ts');
const ORIGINAL = 'export const gate = "original";\n';
const WEAKENED = 'export const gate = "weakened";\n';

function git(cwd: string, args: string[]): void {
  execFileSync(
    'git',
    ['-c', 'user.name=chasse', '-c', 'user.email=chasse@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: ['ignore', 'ignore', 'ignore'] },
  );
}

/** Dépôt `main` avec un fichier par glob, sauf ceux de `omit` ; puis le gate est affaibli sans commit. */
function makeRepo(omit: readonly string[]): string {
  const dir = makeTmpDir('cb-reset-protected-');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', '--local', 'core.autocrlf', 'false']);
  const tracked: string[] = [];
  for (const [glob, rel] of Object.entries(SAMPLE_BY_GLOB)) {
    if (omit.includes(glob)) continue;
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, rel === 'src/agent/self-improvement/empirical-gate.ts' ? ORIGINAL : `// ${rel}\n`);
    tracked.push(rel);
  }
  git(dir, ['add', '--', ...tracked]);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  fs.writeFileSync(path.join(dir, GATE), WEAKENED);
  return dir;
}

describe('resetProtectedToBaseline — un glob sans correspondance', () => {
  let dir: string | undefined;

  afterEach(() => {
    removeTestDir(dir);
    dir = undefined;
  });

  it('le jeu de fichiers couvre exactement PROTECTED_GLOBS (garde du banc)', () => {
    // HEAD répète skill-mutator et strategy-leak-guard dans la liste : on compare les globs distincts.
    expect(Object.keys(SAMPLE_BY_GLOB)).toEqual([...new Set(PROTECTED_GLOBS)]);
    for (const rel of Object.values(SAMPLE_BY_GLOB)) expect(isProtectedPath(rel), rel).toBe(true);
  });

  it('témoin : chaque glob correspond à un fichier suivi → le gate affaibli est restauré', () => {
    dir = makeRepo([]);
    resetProtectedToBaseline(dir, 'main');
    expect(fs.readFileSync(path.join(dir, GATE), 'utf8')).toBe(ORIGINAL);
  });

  it('comme le dépôt réel (aucun vitest.workspace.*) → le gate affaibli est quand même restauré', () => {
    dir = makeRepo(['vitest.workspace.*']);
    resetProtectedToBaseline(dir, 'main');
    expect(fs.readFileSync(path.join(dir, GATE), 'utf8')).toBe(ORIGINAL);
  });
});
