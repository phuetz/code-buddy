import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';

// A Windows host has no POSIX home: without one, `~` stays unexpanded when
// linux or darwin is simulated and the command never reaches a credential root.
beforeEach(() => { vi.stubEnv('HOME', '/home/operator'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('does not interpret shell exit status as a wildcard below a CLI home', () => {
  expect(findCredentialPathInCommand(`python3 -m unittest 2>&1; printf 'EXIT_CODE=%s\\n' "$?"`, 'win32', '/home/operator/.claude/jobs/fixture')).toBeNull();
  expect(findCredentialPathInCommand(`python3 -m unittest 2>&1; printf 'EXIT_CODE=%s\\n' "$?"`, 'linux', '/home/operator/.claude/jobs/fixture')).toBeNull();
});
it.each([
  `cat %s/n; printf 'EXIT_CODE=%s\\n' "$?"`,
  `printf 'EXIT_CODE=%s\\n' "$?"; cat %s/n`,
  `printf 'EXIT_CODE=%s\\n' "$?"; cat 'EXIT_CODE=%s/n'`,
  String.raw`cat a.txt\; printf 'EXIT_CODE=%s/n'`,
  String.raw`cat a.txt\; printf %s/n`,
  String.raw`cat a.txt\; printf %s\\n`,
  String.raw`cat a.txt\& printf %s\\n`,
  String.raw`cat a.txt\| printf %s\\n`,
  String.raw`cat a.txt\; printf EXIT_CODE=%s\\n`,
  String.raw`cat a.txt >& printf %s\\n`,
  String.raw`cat a.txt >| printf %s\\n`,
  'cat a.txt `; printf %s/n',
  'cat a.txt ^& printf %s/n',
  String.raw`cat \'a\; printf %s\\n \'`,
])('still checks an identically named path used by a reader: %s', (command) => {
  expect(findCredentialPathInCommand(command, 'win32', '/home/operator/.claude/jobs/fixture')).not.toBeNull();
  expect(findCredentialPathInCommand(command, 'linux', '/home/operator/.claude/jobs/fixture')).not.toBeNull();
  expect(findCredentialPathInCommand(command, 'darwin', '/home/operator/.claude/jobs/fixture')).not.toBeNull();
});

it.each([
  String.raw`cat a.txt 2>&1; printf 'EXIT_CODE=%s\n' "$?"`,
])('accepts a status line after an everyday command: %s', (command) => {
  expect(findCredentialPathInCommand(command, 'linux', '/home/operator/.claude/jobs/fixture')).toBeNull();
  expect(findCredentialPathInCommand(command, 'darwin', '/home/operator/.claude/jobs/fixture')).toBeNull();
});
// The exemption covers the format itself, never another operand.
it.each([
  'cat a.txt; printf ~/.codex/auth.json',
  'printf %s\\n; cat ~/.codex/auth.json',
])('keeps checking real credential files next to printf: %s', (command) => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    expect(findCredentialPathInCommand(command, platform)).not.toBeNull();
  }
});

it('does not treat a printf %s\\n escape as a directory when the host is Windows', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const home = 'C:\\Users\\operator';
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.spyOn(process, 'cwd').mockReturnValue(`${home}\\.claude\\jobs\\fixture`);
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const command = `python3 -m unittest 2>&1; printf 'EXIT_CODE=%s\\n' "$?"`;
    expect(findCredentialPathInCommand(command)).toBeNull();
    expect(findCredentialPathInCommand(`python3 .claude\\sessions`)).not.toBeNull();
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor);
    vi.unstubAllEnvs();
  }
});
it.each(['cat .env', 'cat ~/.ssh/id_rsa', 'cat ~/.codex/auth.json', 'cat ./x$?.env', 'cat ~/.claude/*'])('still blocks credential operand %s', command => {
  expect(findCredentialPathInCommand(command)).not.toBeNull();
});
