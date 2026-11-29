import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// A Vitest worker already has active handles. A fresh Node process exposes a
// retry timer that accidentally lets the CLI exit before its promise settles.
describe('durée de vie du processus pendant un réessai fournisseur', () => {
  for (const kind of ['llm', 'stream'] as const) {
    for (const succeeds of [true, false]) {
      it(`${kind} attend le réessai puis rend ${succeeds ? 'le succès' : 'l’erreur'}`, () => {
        const module = kind === 'llm' ? 'llm-retry' : 'stream-retry';
        const call = kind === 'llm'
          ? 'retry.withLlmRetry(attempt, { maxRetries: 1, baseDelayMs: 40 })'
          : `(async () => {
              for await (const value of retry.withStreamRetry(async function* () { yield attempt(); },
                { maxAttempts: 2, initialDelayMs: 40 })) return value;
            })()`;
        const script = `
          import * as retry from './src/codebuddy/${module}.ts';
          let calls = 0;
          function attempt() {
            if (++calls === 2 && ${succeeds}) return 'OK';
            throw Object.assign(new Error('network error'), { status: 500 });
          }
          ${call}.then(value => console.log(value, calls), () => {
            console.log('ERROR', calls); process.exitCode = 1;
          });
        `;
        const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
          encoding: 'utf8', timeout: 10_000,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(succeeds ? 0 : 1);
        expect(result.stdout.trim()).toBe(succeeds ? 'OK 2' : 'ERROR 2');
      });
    }
  }
});
