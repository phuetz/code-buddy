import { expect, it } from 'vitest';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';
it('does not interpret shell exit status as a wildcard below a CLI home', () => {
  expect(findCredentialPathInCommand(`cd ~/.claude/jobs/fixture; python3 -m unittest 2>&1; printf 'EXIT_CODE=%s\\n' "$?"`, 'win32')).toBeNull();
});
it.each([
  `cat %s/n; printf 'EXIT_CODE=%s\\n' "$?"`,
  `printf 'EXIT_CODE=%s\\n' "$?"; cat %s/n`,
])('still checks an identically named path used by a reader: %s', (command) => {
  expect(findCredentialPathInCommand(`cd ~/.claude/jobs/fixture; ${command}`, 'win32')).not.toBeNull();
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
