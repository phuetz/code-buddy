/**
 * The shell parser strips leading `NAME=value` assignments before the
 * read-only check, so `PATH=./bin ls` was judged as plain `ls`. An
 * assignment can change WHAT runs (`PATH`, `LD_PRELOAD`), make a "read-only"
 * binary run a program (`GIT_CONFIG_*` → `core.fsmonitor`, `GIT_EXTERNAL_DIFF`,
 * `RIPGREP_CONFIG_PATH` → `--pre`). Plan mode must only accept prefixes that
 * cannot do that (locale, timezone, colour, terminal size).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { SafeBinariesChecker } from '../../src/security/safe-binaries.js';
import { PermissionModeManager } from '../../src/security/permission-modes.js';

describe('read-only classification and environment prefixes', () => {
  let checker: SafeBinariesChecker;

  beforeEach(() => {
    SafeBinariesChecker.resetInstance();
    checker = SafeBinariesChecker.getInstance();
  });

  it.each([
    'PATH=./bin ls',
    'LD_PRELOAD=./x.so ls',
    'LD_LIBRARY_PATH=. cat a.txt',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=./hook.sh git status',
    'GIT_EXTERNAL_DIFF=./x git diff',
    'RIPGREP_CONFIG_PATH=./rgrc rg foo',
    'LC_ALL=C PATH=./bin ls',
    'ls && PATH=./bin ls',
    // A pager IS a command: only `cat` or an empty value is harmless.
    "GIT_PAGER='sh -c x' git log",
    'PAGER=./evil git diff',
  ])('rejects %s', (command) => {
    expect(checker.isSafeChain(command)).toBe(false);
  });

  it.each([
    'LC_ALL=C sort a.txt',
    'LANG=C.UTF-8 grep x a.txt',
    'TZ=UTC date',
    'NO_COLOR=1 ls -la',
    "TZ='Europe/Paris' date",
    'env FOO=bar',
    // Pager overrides that keep git non-interactive are the common idiom.
    'GIT_PAGER=cat git log --oneline',
    'PAGER=cat git diff',
    'GIT_PAGER= git log',
    "GIT_PAGER='' git show HEAD",
    'GIT_TERMINAL_PROMPT=0 git status',
  ])('keeps %s read-only', (command) => {
    expect(checker.isSafeChain(command)).toBe(true);
  });

  it('plan mode refuses a binary run under a hijacked PATH', () => {
    const manager = new PermissionModeManager();
    manager.setMode('plan');
    expect(manager.checkPermission('PATH=./bin ls', 'bash').allowed).toBe(false);
    expect(manager.checkPermission('ls', 'bash').allowed).toBe(true);
  });
});
