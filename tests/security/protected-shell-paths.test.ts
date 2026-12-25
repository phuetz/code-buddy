import { makeTmpDir } from '../helpers/tmp.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { BLOCKED_PATHS } from '../../src/tools/bash/security-patterns.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { buildBubblewrapArgs, type OSSandboxConfig } from '../../src/sandbox/os-sandbox.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
describe('protected shell paths', () => {
  it('blocks normalized path spellings in both validators', () => {
    const dir = makeTmpDir('cb-path-', process.platform === 'linux' ? '/dev/shm' : os.tmpdir()); dirs.push(dir);
    const blocked = path.join(dir, 'protected'); BLOCKED_PATHS.push(blocked);
    try {
      const manager = new SandboxManager({ blockedPaths: [blocked] });
      for (const spelling of [`${dir}/./protected`, `${dir}//protected`, `${dir}/sub/../protected`]) {
        expect(validateCommand(`cat ${spelling}`).valid, `static rejects ${spelling}`).toBe(false);
        expect(manager.validateCommand(`cat ${spelling}`).valid, `sandbox rejects ${spelling}`).toBe(false);
      }
    } finally { BLOCKED_PATHS.pop(); }
  });
  it('masks a protected file beneath a mounted root after the parent bind', () => {
    const dir = makeTmpDir('cb-path-', process.platform === 'linux' ? '/dev/shm' : os.tmpdir()); dirs.push(dir);
    const blocked = path.join(dir, 'protected'); fs.writeFileSync(blocked, 'FAKE DATA'); BLOCKED_PATHS.push(blocked);
    try {
      const config: OSSandboxConfig = { mode: 'workspace-write', workDir: dir, readOnlyPaths: ['/usr', '/bin', '/lib', '/lib64'], readWritePaths: [dir], allowNetwork: false, allowSubprocess: true, env: {}, timeout: 5000, limits: {}, allowedDomains: [], excludedCommands: [], allowUnsandboxed: false };
      const args = buildBubblewrapArgs('/bin/sh', ['-c', `a='${dir}'; b=protected; cat "$a/$b"`], config);
      const mask = args.findIndex((arg, i) => arg === '--ro-bind' && args[i + 1] === '/dev/null' && args[i + 2] === blocked);
      const parent = args.findIndex((arg, i) => arg === '--bind' && args[i + 1] === dir && args[i + 2] === dir);
      expect(mask, 'protected file must be masked after its containing mount').toBeGreaterThan(parent);
      expect(parent).toBeGreaterThan(-1);
      if (process.platform === 'linux' && spawnSync('bwrap', ['--unshare-user', '--die-with-parent', '--ro-bind', '/', '/', '/bin/true']).status === 0) {
        BLOCKED_PATHS.pop();
        const baselineArgs = buildBubblewrapArgs('/bin/sh', ['-c', `a='${dir}'; b=protected; cat "$a/$b"`], config);
        BLOCKED_PATHS.push(blocked);
        const baseline = spawnSync('bwrap', baselineArgs, { encoding: 'utf8', timeout: 10000 });
        expect(baseline.status, baseline.stderr).toBe(0);
        expect(baseline.stdout).toBe('FAKE DATA');
        const run = spawnSync('bwrap', args, { encoding: 'utf8', timeout: 10000 });
        expect(run.error, 'bubblewrap must start').toBeUndefined();
        expect(run.stdout, 'runtime expansion must not read fake protected data').toBe('');
      }
    } finally { BLOCKED_PATHS.pop(); }
  });
});
