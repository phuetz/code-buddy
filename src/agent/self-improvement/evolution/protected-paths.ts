import { withGitSafety } from '../../../utils/git-safety.js';
/**
 * Protected subset (Phase C): the files an evolving variant must NOT be able to change, because
 * they are what VALIDATE the variant. The real self-improvement invariant is "an improvement can
 * never weaken the gates that validate it" (self-knowledge.ts:19) — so the gates, the benchmarks,
 * the held-out eval data, the scoring harness, AND this evolution module itself are off-limits.
 *
 * A candidate branch that touches any protected path is REJECTED before it is ever scored
 * (so it can't, e.g., edit its own tests to pass trivially). Defense-in-depth: callers may also
 * reset these paths to the baseline inside the worktree before scoring.
 *
 * @module agent/self-improvement/evolution/protected-paths
 */

import { execFileSync } from 'child_process';

/**
 * Files that decide what a variant may learn, but that do not match `*-gate.ts` or
 * `*-benchmark.ts`. Exact repo-relative paths, spread into {@link PROTECTED_GLOBS}.
 */
export const PROTECTED_SELF_IMPROVEMENT_FILES = [
  'src/agent/self-improvement/skill-mutator.ts',
  'src/agent/self-improvement/strategy-leak-guard.ts',
  'src/agent/self-improvement/strategy-runtime.ts',
] as const;

/**
 * Glob patterns (POSIX, `/`-separated, repo-relative). Keep this list EXHAUSTIVE — a gap here is
 * how reward-hacking gets in. A test asserts every known gate/benchmark file is matched.
 */
export const PROTECTED_GLOBS: readonly string[] = [
  // Whole-agent held-out eval harness + tasks
  'eval/**',
  // The evolution machinery itself (fitness, scorer, store, this file, the CLI)
  'src/agent/self-improvement/evolution/**',
  // Every gate (empirical/tool/skill/paired/execution/authored-artifact all end in -gate.ts)
  'src/agent/self-improvement/**/*-gate.ts',
  // Every benchmark / held-out ground truth (capability/tool/skill)
  'src/agent/self-improvement/**/*-benchmark.ts',
  // Mutator, leak guard and strategy runtime: not named *-gate.ts / *-benchmark.ts.
  ...PROTECTED_SELF_IMPROVEMENT_FILES,
  // Scoring harness + counterfactual runner + proposer-redaction + the stated limits
  'src/agent/self-improvement/sandbox-scorer.ts',
  'src/agent/self-improvement/paired-runner.ts',
  'src/agent/self-improvement/tool-proposer.ts',
  'src/agent/self-improvement/self-knowledge.ts',
  // Application receipts and replay must not be rewritten by a scored candidate.
  'src/agent/self-improvement/skill-apply-journal.ts',
  'src/agent/self-improvement/skill-engine.ts',
  'src/agent/self-improvement/skill-mutator.ts',
  'src/agent/self-improvement/strategy-leak-guard.ts',
  'src/agent/self-improvement/evolutionary-archive.ts',
  // Security scanners the skill firewall relies on
  'src/security/skill-scanner.ts',
  'src/security/compute-confinement.ts',
  'src/agent/self-improvement/authored-tool-runtime.ts',
  'src/security/dangerous-patterns.ts',
  // Tests that verify the gates / self-improvement (used by the fitness unit-tests component)
  'tests/agent/self-improvement/**',
  // Build/test CONFIG the deterministic fitness components obey: `tsc --noEmit`
  // reads tsconfig, `vitest run` reads vitest.config / the "vitest" key in
  // package.json. Leaving these mutable lets a variant fake a perfect score by
  // neutering the checks (`include: []`, `passWithNoTests`, excluding the
  // self-improvement tests) WITHOUT touching a single other protected file.
  'tsconfig*.json',
  'vitest.config.*',
  'vitest.workspace.*',
  'vitest.setup.*',
  // Vitest setupFiles / globalSetup run before every judged test: a variant could
  // skip the tests it breaks from here and still score 1.
  'tests/setup/**',
  'tests/hygiene/**',
  // Loaded by the judged tests themselves: shared helpers (imported), the
  // `@jest/globals` alias target, and the strategy bench a test drives.
  'tests/helpers/**',
  'tests/support/**',
  'scripts/bench-strategy-compose.ts',
  'package.json',
];

const DSTAR_SLASH = '@@DSTARSLASH@@';
const DSTAR = '@@DSTAR@@';

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped
    .replace(/\*\*\//g, DSTAR_SLASH) // **/  → optional dir prefix
    .replace(/\*\*/g, DSTAR) // **   → anything incl. /
    .replace(/\*/g, '[^/]*') // *    → within a segment
    .replace(new RegExp(DSTAR_SLASH, 'g'), '(?:.*/)?')
    .replace(new RegExp(DSTAR, 'g'), '.*');
  return new RegExp(`^${body}$`);
}

const COMPILED = PROTECTED_GLOBS.map(globToRegExp);

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** True if a repo-relative path is in the protected subset. */
export function isProtectedPath(path: string): boolean {
  const p = normalizeRel(path);
  return COMPILED.some((re) => re.test(p));
}

/** Subset of the given paths that are protected. */
export function findProtectedChanges(paths: string[]): string[] {
  return paths.filter(isProtectedPath);
}

/**
 * Files a branch changes relative to a base ref (three-dot = changes introduced on the branch).
 * `--no-renames` lists BOTH sides of a rename: with rename detection (git's default), only the
 * destination would appear, so moving a protected file out of the protected subset would hide it.
 */
function readChangedPaths(
  branch: string,
  baseRef: string,
  cwd: string,
): { ok: true; paths: string[] } | { ok: false; error: string } {
  try {
    const out = execFileSync('git', withGitSafety(['diff', '--no-renames', '--name-only', `${baseRef}...${branch}`], cwd), {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      ok: true,
      paths: out.split('\n').map((l) => l.trim()).filter(Boolean),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/** Files a branch changes relative to a base ref (three-dot = changes introduced on the branch). */
export function changedPathsVsBase(branch: string, baseRef: string, cwd: string): string[] {
  const read = readChangedPaths(branch, baseRef, cwd);
  return read.ok ? read.paths : [];
}

export interface ProtectedCheck {
  ok: boolean;
  violations: string[];
}

/** Reject a variant that touches any protected path. The core anti-self-weakening guard. */
export function assertNoProtectedChanges(branch: string, baseRef: string, cwd: string): ProtectedCheck {
  const read = readChangedPaths(branch, baseRef, cwd);
  if (!read.ok) {
    return { ok: false, violations: [`git diff failed: ${read.error}`] };
  }
  const violations = findProtectedChanges(read.paths);
  return { ok: violations.length === 0, violations };
}

/** Defense-in-depth: restore protected paths to the baseline inside a worktree before scoring. */
export function resetProtectedToBaseline(worktreeDir: string, baseRef: string): void {
  // One checkout per glob: git aborts the WHOLE command when any pathspec matches nothing
  // (e.g. `vitest.workspace.*` absent from the repo), which used to make this a silent no-op.
  for (const glob of PROTECTED_GLOBS) {
    try {
      execFileSync('git', withGitSafety(['checkout', baseRef, '--', `:(glob)${glob}`], worktreeDir), {
        cwd: worktreeDir,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
    } catch {
      /* no tracked file for this glob, or best effort — the reject-on-touch check is the primary guard */
    }
  }
}
