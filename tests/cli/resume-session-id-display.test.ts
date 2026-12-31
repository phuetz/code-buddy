import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { SessionStore } from '../../src/persistence/session-store.js';

function run(...args: string[]) {
  // No prompt and closed stdin. The CLI reports the selection before requiring a terminal.
  const child = spawnSync(process.execPath, [
    resolve('node_modules/tsx/dist/cli.mjs'), resolve('src/index.ts'), ...args, '--model', 'fixture',
  ], {
    env: { ...process.env, CODEBUDDY_PROVIDER: 'ollama', OLLAMA_HOST: 'http://127.0.0.1:1',
      CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_QUIET: 'false' },
    encoding: 'utf8', timeout: 30_000, windowsHide: true, input: '',
  });
  expect(child.error).toBeUndefined();
  return child.stderr;
}

it('prints reusable session IDs in suggestions, --resume and --continue', async () => {
  const store = new SessionStore({ useSQLite: false });
  const first = await store.createSession('first', 'fixture');
  const second = await store.createSession('second', 'fixture');
  expect(first.id).not.toBe(second.id);
  const recent = run('--resume', 'missing-fixture');
  expect(recent).toContain('Recent sessions');
  expect(recent).toContain(first.id + ' - first');
  expect(recent).toContain(second.id + ' - second');
  const id = recent.match(/(session_\S+) - first/)?.[1];
  expect(run('--resume', id!)).toContain('Resuming session: first (' + first.id + ')');
  expect(run('--continue')).toMatch(new RegExp('Resuming session: .*\\((' + first.id + '|' + second.id + ')\\)'));
}, 95_000);
