import { afterEach, describe, expect, it, vi } from 'vitest';
import { sanitizeEnvVars } from '../../src/security/env-blocklist.js';
import { projectToolEnv } from '../../src/security/project-tool.js';

const onPlatform = (platform: NodeJS.Platform) => vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('npm settings are blocked in the spelling npm reads', () => {
  it.each(['linux', 'win32', 'darwin'] as const)('drops them in either case and keeps the prompt switch on %s', platform => {
    onPlatform(platform);
    expect(sanitizeEnvVars({
      npm_config_registry: 'x', Npm_Config_Script_Shell: 'x', npm_config_yes: 'true',
      NPM_CONFIG_YES: 'true', git_dir: 'other', http_proxy: 'p', PATH: '/bin',
    })).toEqual({
      npm_config_yes: 'true', NPM_CONFIG_YES: 'true', http_proxy: 'p', PATH: '/bin',
      ...(platform === 'win32' ? {} : { git_dir: 'other' }),
    });
  });
});

describe('names whose case differs', () => {
  it('removes inherited Git settings from the Windows project tool environment', () => {
    onPlatform('win32');
    vi.stubEnv('git_dir', 'other');
    vi.stubEnv('Git_Config_Count', '1');
    vi.stubEnv('github_url', 'keep');
    const child = projectToolEnv(process.cwd());
    expect(child.github_url).toBe('keep');
    expect(Object.keys(child).filter(key => /^(git_dir|git_config_count)$/i.test(key))).toEqual([]);
  });
  const env = {
    git_dir: 'x', Git_Config_Count: '1', node_options: 'x', Maven_Opts: 'x', _java_options: 'x',
    git_terminal_prompt: '0', Path: 'C:\\bin', github_url: 'x',
  };
  it('are the same variable on Windows', () => {
    onPlatform('win32');
    expect(sanitizeEnvVars(env)).toEqual({ git_terminal_prompt: '0', Path: 'C:\\bin', github_url: 'x' });
  });
  it.each(['linux', 'darwin'] as const)('are other variables on %s', platform => {
    onPlatform(platform);
    expect(sanitizeEnvVars(env)).toEqual(env);
  });
});
