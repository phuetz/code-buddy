import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'linux')('le vrai CLI refuse un home ouvert avec EX_CONFIG', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'private-home-exit-'));
  try {
    fs.mkdirSync(path.join(home, '.codebuddy'), { mode: 0o755 });
    fs.chmodSync(path.join(home, '.codebuddy'), 0o755);
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts', '--help'], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, CODEBUDDY_SECRET_BOUNDARY: 'true' }, encoding: 'utf8', timeout: 30000,
    });
    expect(run.status).toBe(78);
    expect(run.stderr).toContain('Secret boundary private storage refused output');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
