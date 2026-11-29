import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const run = promisify(execFile);

it.each([['config'], ['evolve', 'list']])('%j succeeds and prints its result on stdout', async (...args) => {
  const home = await mkdtemp(join(tmpdir(), 'buddy-output-'));
  try {
    const { stdout, stderr } = await run(process.execPath, [
      resolve('node_modules/tsx/dist/cli.mjs'), resolve('src/index.ts'), ...args,
    ], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: '1', CODEBUDDY_DISABLE_MCP: 'true' },
      timeout: 20_000,
    });
    expect(stdout).toContain(args[0] === 'config' ? 'Usage: buddy config' : 'No evaluated variants yet.');
    expect(stderr).toBe('');
    expect(stdout).not.toMatch(/INFO|\d{4}-\d{2}-\d{2}T/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
