import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { expect, it } from 'vitest';

it('reports a missing custom agent on stderr in headless mode', () => {
  const result = spawnSync(process.execPath, [
    path.resolve('node_modules/tsx/dist/cli.mjs'), 'src/index.ts',
    '--api-key', 'test-key', '--base-url', 'http://127.0.0.1:9/v1',
    '--model', 'test-model', '--agent', 'nexistepas', '-p', 'bonjour',
  ], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' }, timeout: 30000 });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Agent not found: nexistepas');
});
