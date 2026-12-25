import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

function help(perf: boolean) {
  const child = spawnSync(process.execPath, [
    resolve('node_modules/tsx/dist/cli.mjs'), resolve('src/index.ts'), '--help',
  ], {
    env: { ...process.env, PERF_TIMING: String(perf), DEBUG: 'false', CODEBUDDY_DISABLE_MCP: 'true' },
    encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  expect(child.status, child.error?.message ?? child.stderr).toBe(0);
  return child;
}

it('prints the startup phases once on stderr only when requested', () => {
  const normal = help(false);
  const timed = help(true);
  expect(normal.stdout).toContain('Usage: buddy');
  expect(normal.stderr).not.toContain('Startup Performance');
  expect(timed.stdout).toBe(normal.stdout);
  expect(timed.stderr.match(/Startup Performance/g)).toHaveLength(1);
  expect(timed.stderr).toContain('Phase breakdown:');
}, 65_000);
