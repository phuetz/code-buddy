import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A synthetic repository is never registered as an owned worktree.
// Closing must retain its data and HEAD without running repository programs.
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execSync: vi.fn((command: string, options?: Parameters<typeof actual.execSync>[1]) => {
    if (/worktree remove|branch -D/.test(command)) return Buffer.from('');
    return actual.execSync(command, options);
  }) };
});
import { closeAgent, resetAgentThreads, spawnAgent } from '../../src/agent/multi-agent/agent-tools.js';

describe.skipIf(process.platform === 'win32')('agent closing ownership (real Git, no worktree)', () => {
  let dir: string;
  function git(...args: string[]): string {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  }
  beforeEach(() => {
    resetAgentThreads();
    dir = mkdtempSync(join(tmpdir(), 'agent-git-'));
    git('init', '-q');
    git('config', 'user.name', 'QA');
    git('config', 'user.email', 'qa@example.invalid');
    writeFileSync(join(dir, 'file'), 'before\n');
    git('add', 'file');
    git('commit', '-qm', 'initial');
    writeFileSync(join(dir, 'file'), 'after\n');
    writeFileSync(join(dir, 'monitor.sh'), '#!/bin/sh\nprintf FIRED >> MONITOR_RAN\n', { mode: 0o700 });
    git('config', 'core.fsmonitor', join(dir, 'monitor.sh'));
  });
  afterEach(() => { resetAgentThreads(); rmSync(dir, { recursive: true, force: true }); });

  it.each(['QA', 'QA $(printf injected > INJECTED)'])('retains unowned data without commits, repository programs or shell expansion: %s', nickname => {
    const thread = spawnAgent({ prompt: 'QA commit' });
    if ('error' in thread) throw new Error(thread.error);
    thread.nickname = nickname;
    thread.worktreePath = dir;
    thread.worktreeBranch = 'unused-cleanup-is-mocked';
    thread.worktreeRepoRoot = dir;
    expect(closeAgent(thread.id)).toBe(false);
    expect(git('log', '-1', '--format=%s')).toBe('initial');
    expect(git('show', 'HEAD:file')).toBe('before');
    expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('after\n');
    expect(existsSync(join(dir, 'MONITOR_RAN'))).toBe(false);
    expect(existsSync(join(dir, 'INJECTED'))).toBe(false);
  });
});
