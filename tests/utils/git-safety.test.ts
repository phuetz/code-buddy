import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeGitCommand, withGitSafety, GIT_SAFETY_ARGS } from '../../src/utils/git-safety.js';

describe('Git invocation guards', () => {
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });
  it('adds process-local configuration before every array invocation', () => {
    vi.spyOn(childProcess, 'execFileSync').mockReturnValue('filter.fixture.clean\0filter.fixture.smudge\0');
    syncBuiltinESMExports();
    expect(withGitSafety(['status', '--porcelain'])).toEqual([
      ...GIT_SAFETY_ARGS,
      '-c', 'filter.fixture.clean=', '-c', 'filter.fixture.smudge=',
      '-c', 'filter.fixture.process=', '-c', 'filter.fixture.required=false',
      'status', '--porcelain',
    ]);
  });
  it('blocks diff drivers after global path/config options, preserving argument boundaries', () => {
    vi.spyOn(childProcess, 'execFileSync').mockReturnValue('');
    syncBuiltinESMExports();
    expect(withGitSafety(['-C', '/a path', '-c', 'color.ui=false', 'diff', '--', 'a b'])).toEqual([
      '-C', '/a path', '-c', 'color.ui=false', ...GIT_SAFETY_ARGS, 'diff', '--no-ext-diff', '--no-textconv', '--', 'a b',
    ]);
    expect(safeGitCommand('git -C "a path" diff -- "a b"')).toBe(`git ${GIT_SAFETY_ARGS.join(' ')} -C "a path" diff --no-ext-diff --no-textconv -- "a b"`);
  });
  it('refuses to rewrite another executable', () => {
    expect(() => safeGitCommand('echo git diff')).toThrow('Expected an internal git command');
  });

  it.each([
    'git add -A && git commit -m test', 'git status; git status',
    'git status || git status', 'git status | cat', 'git status & git status',
    'git status\ngit status', 'git status $(echo injected)',
    'git log --format="$(echo injected)"', 'git log --format="`echo injected`"',
    'git diff <(echo injected)', 'git status "unterminated',
  ])('rejects shell execution outside a single git command: %s', command => {
    expect(() => safeGitCommand(command)).toThrow(/single.*Git command/i);
  });

  it('preserves quoted and escaped literal operators', () => {
    expect(safeGitCommand('git log --grep="A && B" --grep=\'$(literal)\' -- a\\;b'))
      .toContain('log --no-ext-diff --no-textconv --grep="A && B" --grep=\'$(literal)\' -- a\\;b');
  });
});
