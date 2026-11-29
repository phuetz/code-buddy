import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../../src/tools/bash/index.js', () => ({ BashTool: class { execute = execute; } }));
import { GitHubIntegration } from '../../src/integrations/github-integration.js';

describe.skipIf(process.platform === 'win32')('GitHub CI ref resolution (real shell and Git, local gh substitute)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'github-ci-'));
    execFileSync('git', ['-c', 'core.fsmonitor=false', 'init', '-q'], { cwd: dir });
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: dir });
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$@" > gh.args\nprintf \'[{"name":"QA","status":"completed","conclusion":"success"}]\'\n', { mode: 0o700 });
    execute.mockImplementation(async (command: string) => {
      try {
        return { success: true, output: execSync(command, { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] }) };
      } catch { return { success: false, error: 'local command failed' }; }
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each(['HEAD; printf injected > INJECTED', '--help'])('rejects an invalid or option-shaped ref without invoking gh: %s', async ref => {
    const result = await new GitHubIntegration().getCIStatus(ref);
    expect(existsSync(join(dir, 'INJECTED'))).toBe(false);
    expect(result).toEqual({ state: 'unknown', checks: [] });
    expect(existsSync(join(dir, 'gh.args'))).toBe(false);
  });

  it.each(['HEAD', "topic'quoted;literal"])('passes only a verified commit hash to gh: %s', async ref => {
    if (ref !== 'HEAD') execFileSync('git', ['branch', ref], { cwd: dir });
    expect((await new GitHubIntegration().getCIStatus(ref)).state).toBe('success');
    const args = readFileSync(join(dir, 'gh.args'), 'utf8').split('\n');
    expect(args.slice(0, 3)).toEqual(['run', 'list', '--commit']);
    expect(args[3]).toMatch(/^[a-f0-9]{40,64}$/);
    expect(existsSync(join(dir, 'INJECTED'))).toBe(false);
  });
});
