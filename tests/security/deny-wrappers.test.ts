import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { explainDeclarativePermissionFromPermissions } from '../../src/security/declarative-rules.js';
import { checkUserDenyRules, resetDenyGuardCache } from '../../src/security/bash-allowlist/deny-guard.js';
let home: string;
beforeEach(() => {
  home = makeTmpDir('deny-wrappers-');
  vi.stubEnv('CODEBUDDY_HOME', home);
  writeFileSync(path.join(home, 'exec-approvals.json'), JSON.stringify({ patterns: [
    { id: 'deny', pattern: 'git push', type: 'prefix', decision: 'deny', enabled: true },
  ] }));
  resetDenyGuardCache();
});
afterEach(() => { vi.unstubAllEnvs(); resetDenyGuardCache(); removeTestDir(home); });
it.each([
  'FOO=1 git push --force', '(git push --force)', '{ git push --force; }',
  'env FOO=1 git push --force', 'env -i FOO="a b" git push --force',
  'env -u TOKEN git push --force', '(env FOO=1 git push --force)',
  'FOO="a b" BAR=x git push --force', 'true && { (git push --force); }',
])('both deny paths see the executed command: %s', command => {
  expect(explainDeclarativePermissionFromPermissions('Bash', { command }, { deny: ['Bash(git push *)'] }, home).decision).toBe('deny');
  expect(checkUserDenyRules(command, home).denied).toBe(true);
});
it.each(['echo "git push --force"', 'printf "%s" "(git push --force)"', 'env FOO=1 git status'])('checks quoted data against the default shell: %s', command => {
  // For unrecognised cmd syntax, parentheses also delimit denial candidates.
  if (process.platform === 'win32' && command.startsWith('printf ')) {
    expect(checkUserDenyRules(command, home)).toMatchObject({ denied: true, pattern: 'git push' });
  } else expect(checkUserDenyRules(command, home).denied).toBe(false);
});
