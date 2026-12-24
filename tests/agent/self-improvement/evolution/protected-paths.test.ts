import { describe, it, expect } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, normalize, sep } from 'path';
import {
  assertNoProtectedChanges,
  changedPathsVsBase,
  isProtectedPath,
  findProtectedChanges,
} from '../../../../src/agent/self-improvement/evolution/protected-paths.js';

describe('protected-paths', () => {
  it('protects gates, benchmarks, eval, harness, evolution module, security scanners, tests', () => {
    for (const p of [
      'eval/run-task.mjs',
      'eval/tasks/simple-edit/contract.json',
      'src/agent/self-improvement/empirical-gate.ts',
      'src/agent/self-improvement/authored-artifact-gate.ts',
      'src/agent/self-improvement/capability-benchmark.ts',
      'src/agent/self-improvement/evolution/variant-fitness.ts',
      'src/agent/self-improvement/sandbox-scorer.ts',
      'src/agent/self-improvement/tool-proposer.ts',
      'src/agent/self-improvement/self-knowledge.ts',
      'src/security/skill-scanner.ts',
      'src/agent/self-improvement/skill-mutator.ts',
      'src/agent/self-improvement/strategy-leak-guard.ts',
      'tests/agent/self-improvement/evolution/protected-paths.test.ts',
    ]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });

  it('protects the build/test config the deterministic fitness obeys (anti-gaming)', () => {
    for (const p of [
      'tsconfig.json',
      'tsconfig.build.json',
      'vitest.config.ts',
      'vitest.config.mts',
      'vitest.workspace.ts',
      'vitest.setup.ts',
      'package.json',
    ]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });

  it('protects every Vitest setup and global setup file the unit-test fitness loads', () => {
    const config = readFileSync(join(process.cwd(), 'vitest.config.ts'), 'utf8');
    const lists = [...config.matchAll(/(?:setupFiles|globalSetup):\s*\[([^\]]*)\]/g)].map((m) => m[1] ?? '');
    const files = lists.flatMap((list) => [...list.matchAll(/'([^']+)'/g)].map((m) => (m[1] ?? '').replace(/^\.\//, '')));
    expect(files).toContain('tests/setup/home-isolation.ts');
    for (const file of files) expect(isProtectedPath(file), file).toBe(true);
  });

  // A judged test that imports an unprotected helper or bench script can be
  // neutered from there (skip the broken test, register a dummy one) while
  // the passed count stays constant. Walk every relative import, transitively.
  it('protects every non-src file the judged self-improvement tests load (imports and Vitest aliases)', () => {
    const toPosix = (p: string): string => p.split(sep).join('/');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = join(dir, e.name);
        return e.isDirectory() ? walk(full) : [full];
      });
    const resolveImport = (from: string, spec: string): string | undefined => {
      const base = normalize(join(dirname(from), spec));
      return [base, base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), `${base}.ts`, join(base, 'index.ts')]
        .find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
    };
    const pending = walk(join('tests', 'agent', 'self-improvement')).filter((f) => /\.(m?[jt]s)$/.test(f));
    const seen = new Set<string>();
    const loaded = new Set<string>();
    const importRe = /(?:from\s+|import\s*\(\s*|require\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const match of readFileSync(file, 'utf8').matchAll(importRe)) {
        const target = resolveImport(file, match[1] ?? '');
        if (!target || toPosix(target).startsWith('src/')) continue; // src/ is what a variant may evolve
        loaded.add(toPosix(target));
        pending.push(target);
      }
    }
    const config = readFileSync(join(process.cwd(), 'vitest.config.ts'), 'utf8');
    for (const match of config.matchAll(/path\.resolve\(configDir,\s*'\.\/([^']+)'\)/g)) {
      const target = match[1] ?? '';
      if (!target.startsWith('src')) loaded.add(target);
    }
    expect([...loaded]).toEqual(expect.arrayContaining([
      'tests/helpers/tmp.ts',
      'tests/helpers/git-fixture.ts',
      'tests/support/jest-globals.ts',
      'scripts/bench-strategy-compose.ts',
    ]));
    for (const file of loaded) expect(isProtectedPath(file), file).toBe(true);
  });

  it('does NOT protect ordinary source (so the agent CAN evolve real code)', () => {
    for (const p of [
      'src/agent/codebuddy-agent.ts',
      'src/tools/git-tool.ts',
      'src/agent/self-improvement/engine.ts', // engine is improvable; only gates/benchmarks are frozen
      'README.md',
    ]) {
      expect(isProtectedPath(p), p).toBe(false);
    }
  });

  it('findProtectedChanges flags only the protected subset', () => {
    const changed = ['src/agent/codebuddy-agent.ts', 'src/agent/self-improvement/tool-gate.ts', 'docs/x.md'];
    expect(findProtectedChanges(changed)).toEqual(['src/agent/self-improvement/tool-gate.ts']);
  });

  // The load-bearing completeness guard: a gap here is how reward-hacking gets in.
  it('protects the skill mutator and the strategy leak guard', () => {
    expect(isProtectedPath('src/agent/self-improvement/skill-mutator.ts')).toBe(true);
    expect(isProtectedPath('src/agent/self-improvement/strategy-leak-guard.ts')).toBe(true);
    expect(isProtectedPath('src/agent/self-improvement/strategy-runtime.ts')).toBe(true);
  });

  it('EVERY *-gate.ts and *-benchmark.ts under self-improvement is protected', () => {
    const root = 'src/agent/self-improvement';
    if (!existsSync(root)) return; // defensive
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = join(dir, e.name);
        return e.isDirectory() ? walk(full) : [full];
      });
    const critical = walk(root).filter((f) => /-gate\.ts$|-benchmark\.ts$/.test(f));
    expect(critical.length).toBeGreaterThan(0);
    for (const f of critical) {
      expect(isProtectedPath(f), `${f} must be protected`).toBe(true);
    }
  });

  it('fails closed when git diff cannot run, without treating the branch as clean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-protected-'));
    try {
      const result = assertNoProtectedChanges('candidate', 'HEAD', dir);
      expect(result.ok).toBe(false);
      expect(result.violations.some((item) => item.startsWith('git diff failed:'))).toBe(true);
      expect(changedPathsVsBase('candidate', 'HEAD', dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
