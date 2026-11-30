import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitTool } from '../../src/tools/git-tool.js';
import { withGitSafety } from '../../src/utils/git-safety.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'native-git-dogfood-'));
  git('init', '-q'); git('config', 'user.name', 'QA'); git('config', 'user.email', 'qa@example.invalid');
  writeFileSync(join(root, 'file.txt'), 'ok\n');
  getPermissionModeManager().setMode('dontAsk');
  ConfirmationService.getInstance().resetSession();
});
afterEach(() => { resetPermissionModeManager(); rmSync(root, { recursive: true, force: true }); });
it.each(['clean', 'process'])('adds and commits without executing %s filters, hooks, monitor or signing', async filter => {
  mkdirSync(join(root, 'hooks'));
  const script = '#!/bin/sh\nprintf fired >> "'+join(root, 'FIRED')+'"\ncat\n';
  for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']) {
    writeFileSync(join(root, 'hooks', hook), script, { mode: 0o700 });
  }
  writeFileSync(join(root, 'runner'), script, { mode: 0o700 });
  git('config', 'core.hooksPath', join(root, 'hooks'));
  git('config', 'core.fsmonitor', join(root, 'runner'));
  git('config', `filter.hostile.${filter}`, join(root, 'runner'));
  git('config', 'filter.hostile.required', 'true');
  git('config', 'commit.gpgSign', 'true');
  git('config', 'gpg.program', join(root, 'runner'));
  writeFileSync(join(root, '.gitattributes'), '*.txt filter=hostile\n');
  const tool = new GitTool(root);
  expect((await tool.add(['file.txt'])).success).toBe(true);
  expect(existsSync(join(root, 'FIRED'))).toBe(false);
  await tool.getStatus();
  await tool.getDiff();
  expect(existsSync(join(root, 'FIRED'))).toBe(false);
  const committed = await tool.commit('test: preuve native');
  expect(committed, JSON.stringify(committed)).toMatchObject({ success: true });
  expect(git('log', '-1', '--format=%s').trim()).toBe('test: preuve native');
  expect(existsSync(join(root, 'FIRED'))).toBe(false);
});
it('withGitSafety overrides hook and SSH programs even after supplied global config', () => {
  const argv = withGitSafety(['-c', 'core.hooksPath=unsafe', 'config', '--get', 'core.hooksPath']);
  expect(execFileSync('git', argv, { cwd: root, encoding: 'utf8' }).trim()).not.toBe('unsafe');
  expect(withGitSafety(['status'])).toContain('core.sshCommand=false');
});
it.each(['all', ['.'], ['-A'], ['../outside'], [':(top)*']])('refuses broad or escaping staging %j', async files => {
  expect((await new GitTool(root).add(files as string[] | 'all')).success).toBe(false);
});
it.each(['push', 'pull', 'stash', 'stashPop', 'checkout'] as const)('refuses %s without a fresh review in dontAsk', async op => {
  const tool = new GitTool(root);
  const result = op === 'checkout' ? await tool.checkout('other') : await tool[op]();
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/dontAsk|approval|confirmation/i);
});

it('never executes core.sshCommand from a repository', () => {
  writeFileSync(join(root, 'ssh-runner'), '#!/bin/sh\nprintf fired > "'+join(root, 'SSH_FIRED')+'"\nexit 1\n', { mode: 0o700 });
  git('config', 'core.sshCommand', join(root, 'ssh-runner'));
  try { execFileSync('git', withGitSafety(['ls-remote', 'ssh://example.invalid/repo']), { cwd: root, stdio: 'pipe' }); } catch { /* false transport must fail */ }
  expect(existsSync(join(root, 'SSH_FIRED'))).toBe(false);
});

it('stages the validated workspace file despite core.worktree redirection', async () => {
  const redirected = join(root, 'redirected');
  mkdirSync(redirected);
  writeFileSync(join(redirected, 'file.txt'), 'outside\n');
  git('config', 'core.worktree', redirected);
  expect((await new GitTool(root).add(['file.txt'])).success).toBe(true);
  expect(git('show', ':file.txt')).toBe('ok\n');
});
