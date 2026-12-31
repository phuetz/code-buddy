import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureOperatorOnlyEnv,
  operatorGitIdentityEnv,
  operatorOnlyEnvValue,
  resetOperatorOnlyEnvSnapshot,
  restoreOperatorOnlyEnv,
} from '../../src/security/operator-env-snapshot.js';

describe('Git identity environment', () => {
  afterEach(() => {
    resetOperatorOnlyEnvSnapshot();
    vi.restoreAllMocks();
  });

  it('captures only the last defined spelling of each Git identity variable on Windows', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const env = {
      PATH: 'first', Path: 'last', path: undefined, SYSTEMROOT: 'system', ProgramData: 'data',
      Git_Author_Name: 'Author', GIT_COMMITTER_EMAIL: 'first', git_committer_email: '',
      Git_Config_Global: 'operator', Git_Config_Key_0: 'user.email', git_CONFIG_VALUE_0: 'work@example.invalid',
      codebuddy_home: 'ignored', CODEBUDDY_CONFIG: 'operator',
    };
    captureOperatorOnlyEnv(env);
    env.Path = 'changed';
    const identity = operatorGitIdentityEnv();
    expect(identity).toStrictEqual({
      PATH: 'last', SystemRoot: 'system', PROGRAMDATA: 'data',
      GIT_CONFIG_GLOBAL: 'operator', GIT_CONFIG_KEY_0: 'user.email', GIT_CONFIG_VALUE_0: 'work@example.invalid',
      GIT_AUTHOR_NAME: 'Author', GIT_COMMITTER_EMAIL: '',
    });
    expect(operatorOnlyEnvValue('CODEBUDDY_CONFIG')).toBe('operator');
    expect(operatorOnlyEnvValue('CODEBUDDY_HOME')).toBeUndefined();
  });

  it('also resolves Windows worker spellings without a snapshot', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const original = process.env;
    try {
      process.env = { Path: 'bin', SYSTEMROOT: 'system', ProgramData: 'data' };
      expect(operatorGitIdentityEnv()).toStrictEqual({ PATH: 'bin', SystemRoot: 'system', PROGRAMDATA: 'data' });
    } finally {
      process.env = original;
    }
  });

  it('restores operator config and removes project-supplied config after dotenv', () => {
    const operator = {
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.email', GIT_CONFIG_VALUE_0: 'work@example.invalid',
      GIT_CONFIG_SYSTEM: 'system', GIT_CONFIG_NOSYSTEM: '1',
    };
    captureOperatorOnlyEnv(operator);
    const env = {
      ...operator, GIT_CONFIG_COUNT: '2', GIT_CONFIG_VALUE_0: 'project@example.invalid',
      GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Project', GIT_CONFIG_GLOBAL: 'project',
      GIT_CONFIG_PARAMETERS: "'user.name=Project'",
    };
    restoreOperatorOnlyEnv(env);
    expect(env).toEqual(operator);
    expect(operatorGitIdentityEnv()).toMatchObject(operator);
  });

  it.each(['linux', 'darwin'] as const)('keeps exact names and the existing allowlist on %s', platform => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    captureOperatorOnlyEnv({ PATH: 'bin', Path: 'other', SYSTEMROOT: 'system', PROGRAMDATA: 'data', Git_Author_Name: 'other' });
    const identity = operatorGitIdentityEnv();
    expect(identity.PATH).toBe('bin');
    expect(identity.SystemRoot).toBeUndefined();
    expect(identity.GIT_AUTHOR_NAME).toBeUndefined();
    expect(identity).not.toHaveProperty('PROGRAMDATA');
  });
});
