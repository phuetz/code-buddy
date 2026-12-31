import { defineConfig } from 'vitest/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const configDir = path.dirname(fileURLToPath(import.meta.url));

function resolveTestSourceSpecifier(importerId: string, specifier: string): string | null {
  if (!specifier.startsWith('.') || !specifier.includes('/src/')) {
    return null;
  }

  const importerDir = path.dirname(importerId);
  const resolved = path.resolve(importerDir, specifier);
  const ext = path.extname(resolved);
  const candidates: string[] = [];

  if (ext) {
    candidates.push(resolved);
    if (ext === '.js') {
      candidates.push(resolved.slice(0, -3) + '.ts', resolved.slice(0, -3) + '.tsx');
    }
  } else {
    candidates.push(
      resolved + '.js',
      resolved + '.ts',
      resolved + '.tsx',
      path.join(resolved, 'index.js'),
      path.join(resolved, 'index.ts'),
      path.join(resolved, 'index.tsx')
    );
  }

  const match = candidates.find((candidate) => fs.existsSync(candidate));
  return match ? match.replace(/\\/g, '/') : null;
}

function jestCompatTransform() {
  const testFilePattern = /[\\/](tests|src)[\\/].+\.(test|spec)\.[tj]sx?$/;

  return {
    name: 'jest-compat-transform',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (!testFilePattern.test(id)) {
        return null;
      }

      let next = code;
      next = next.replace(/\bjest\.mock\(/g, 'vi.mock(');
      next = next.replace(/\bjest\.unmock\(/g, 'vi.unmock(');
      next = next.replace(/\bjest\.doMock\(/g, 'vi.doMock(');
      next = next.replace(
        /(vi\.mock\(\s*['"][^'"]+['"]\s*,\s*)\(\)\s*=>/g,
        '$1async () =>'
      );
      next = next.replace(
        /(\b(?:vi\.(?:mock|doMock)|require)\(\s*)(['"])([^'"]+)\2/g,
        (match, prefix, quote, specifier) => {
          const resolved = resolveTestSourceSpecifier(id, specifier);
          return resolved ? `${prefix}${quote}${resolved}${quote}` : match;
        }
      );

      if (next === code) {
        return null;
      }

      return {
        code: next,
        map: null,
      };
    },
  };
}

// Real, no-mock integration tests (`*.real.test.ts`, `*-real*.test.ts`, and
// `real-*.test.ts`) hit live services
// (Ollama, Hermes, a browser, …) — they are slow and environment-dependent, so
// the default `npm test` skips them. Opt in with RUN_REAL_TESTS=1 to run them
// (e.g. locally with the services up, or on a real-environment runner).
const RUN_REAL_TESTS = process.env.RUN_REAL_TESTS === '1' || process.env.RUN_REAL_TESTS === 'true';

// These in-process tests use real implementations but no live services.
// Keep the default opt-in for other integrations, including new ones.
const hermeticRealTests = new Set([
  'tests/desktop/goal-judge-failure-footer.real.test.ts',
  'tests/prompts/variation-injector.real.test.ts',
  'tests/agent/middleware/verification-enforcement-wiring.real.test.ts',
]);
const liveTests = RUN_REAL_TESTS ? [] : fs.globSync(
  ['tests/**/*real*.test.ts', 'src/**/*real*.test.ts', 'packages/*/tests/**/*real*.test.ts'],
  { cwd: configDir },
).map(file => file.split(path.sep).join('/')).filter(file => !hermeticRealTests.has(file));

export default defineConfig({
  plugins: [jestCompatTransform()],
  test: {
    globals: true,
    environment: 'node',
    // home-isolation d'abord : HOME/USERPROFILE/XDG jetables par fichier AVANT tout import
    // (incident du 24/09/2026 : `/logout` testé a effacé le vrai ~/.codebuddy/codex-auth.json).
    setupFiles: ['./tests/setup/home-isolation.ts', './vitest.setup.ts'],
    // TESTWRITE1 (2026-09-04): fingerprints .codebuddy/settings.json and
    // .codebuddy/CODEBUDDY_MEMORY.md before any test file runs and fails the
    // whole run if either changed by the time every worker is done — see the
    // guard file for the two real incidents this catches.
    // home-isolation-global : HOME appelant mémorisé et parent des HOME jetables, supprimé à la fin.
    // no-qa-leftovers : la suite ne laisse aucune nouvelle entrée dans les _qa/ et tmp/ du dépôt (C3).
    globalSetup: [
      './tests/setup/home-isolation-global.ts',
      './tests/hygiene/no-repo-writes-global-setup.ts',
      './tests/hygiene/no-qa-leftovers-global-setup.ts',
    ],
    // windows-latest runners show I/O stall bursts: on 2026-08-22 three
    // different real-I/O suites (migration-e2e, execute-code RPC, ocr-tool)
    // each crossed 20 s once on a Windows job while finishing in < 5 s on
    // every other run. Give Windows hosts a 120 s budget
    // (a test under this default took 46 s on 2026-12-31); Linux/macOS keep the
    // historical 20 s / 30 s (a real hang still fails, just later).
    testTimeout: process.platform === 'win32' ? 120000 : 20000,
    // Match the generous test timeout for setup/teardown hooks. Several suites do
    // heavy dynamic `import()` inside `beforeEach`; under the CPU/RAM pressure of a
    // full parallel run on constrained CI runners those imports occasionally cross
    // the Vitest default 10s hook timeout and fail spuriously (the same test passes
    // in ~3s in isolation). 30s removes the false timeout without masking a real
    // hang. See CI flakiness on macos-latest (3 vCPU / 7 GB).
    hookTimeout: process.platform === 'win32' ? 60000 : 30000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      exclude: [
        'node_modules/',
        'dist/',
        '**/*.config.{ts,js}',
        '**/*.test.{ts,tsx}',
        '**/*.spec.{ts,tsx}',
        'src/types/',
      ],
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 70,
        statements: 70,
      },
    },
    include: [
      'tests/**/*.{test,spec}.{ts,tsx}',
      'src/**/*.{test,spec}.{ts,tsx}',
      // Workspace packages (packages/*) keep their tests next to their own source.
      'packages/*/tests/**/*.{test,spec}.{ts,tsx}',
    ],
    exclude: [
      'node_modules',
      'dist',
      '.idea',
      '.git',
      '.cache',
      'tests/_archived/**',
      'tests/e2e/**', // Playwright has its own runner.
      // Skip the slow, env-dependent real-integration tests unless opted in.
      ...liveTests,
    ],
    pool: 'forks',
    // Vitest 4 uses test.execArgv (formerly poolOptions.forks.execArgv).
    // Keep this explicit: NODE_OPTIONS in CI also covers spawned CLI processes.
    // macOS/Windows CI runners have limited RAM: cap each fork at 4 GiB.
    // Six sequential shards in ci.yml also bound accumulated off-heap growth;
    // the heap ceiling alone is not a bound on total worker RSS.
    execArgv: [`--max-old-space-size=${['win32', 'darwin'].includes(process.platform) ? 4096 : 8192}`],
    // Bound worker concurrency on CI only. The default is one worker per CPU, and
    // each fork carries a substantial heap ceiling — on GitHub's constrained runners
    // (esp. macos-latest: 3 vCPU / 7 GB) that over-subscribes RAM, causing swap
    // thrash that slows module imports enough to trip hook timeouts. This is the
    // honest root-cause fix for the historically-red macOS "Run tests" job: no
    // test is skipped and no coverage is dropped — the full suite still runs, just
    // with a steadier scheduler on CI. Local/dev runs keep full parallelism.
    // (Vitest 4 moved the old `poolOptions.forks` knobs to top-level maxWorkers/
    // minWorkers.)
    ...(process.env.CI ? { maxWorkers: 2, minWorkers: 1 } : {}),
    // VITEST_MAX_WORKERS borne le pool hors CI : une lane de la flotte qui lance la suite avec
    // 24 forks (8 Go de tas chacun) a fait couper deux tâches de fond par le moniteur mémoire
    // du pilote (04/09/2026). `scripts/deleguer.sh` la fixe à 6 pour toutes les lanes.
    ...(!process.env.CI && Number(process.env.VITEST_MAX_WORKERS) > 0
      ? { maxWorkers: Number(process.env.VITEST_MAX_WORKERS) }
      : {}),
  },
  resolve: {
    alias: {
      '@': path.resolve(configDir, './src'),
      '@jest/globals': path.resolve(configDir, './tests/support/jest-globals.ts'),
    },
  },
});
