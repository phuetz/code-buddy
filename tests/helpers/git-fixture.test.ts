import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { isolateGitFixtureConfig } from './git-fixture.js';

afterEach(() => { vi.unstubAllEnvs(); });

it('isolates counted remotes, refuses network transport and restores the caller', () => {
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'remote.origin.pushurl');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'blocked-transport::fixture');
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'https');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'git-config-fixture-'));
  const restore = isolateGitFixtureConfig();
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: directory, stdio: 'pipe' });
    expect(execFileSync('git', ['remote'], { cwd: directory, encoding: 'utf8' })).toBe('');
    const refused = spawnSync('git', ['ls-remote', 'https://127.0.0.1:1/fixture'], {
      cwd: directory, encoding: 'utf8', timeout: 5_000,
    });
    expect(refused.status).toBe(128);
    expect(refused.stderr).toContain("transport 'https' not allowed");
  } finally {
    restore();
    rmSync(directory, { recursive: true, force: true });
  }
  expect(process.env.GIT_CONFIG_COUNT).toBe('1');
  expect(process.env.GIT_CONFIG_KEY_0).toBe('remote.origin.pushurl');
  expect(process.env.GIT_CONFIG_VALUE_0).toBe('blocked-transport::fixture');
  expect(process.env.GIT_ALLOW_PROTOCOL).toBe('https');
});
