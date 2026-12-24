import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAdminConfig } from '../../src/config/admin-config.js';
import { DevcontainerManager } from '../../src/config/advanced-config.js';
import { CodeBuddyRulesManager } from '../../src/config/codebuddyrules.js';
import { FeatureFlagsManager } from '../../src/config/feature-flags.js';
import { ManagedPoliciesManager } from '../../src/config/managed-policies.js';
import { clearManagedSettingsCache, loadManagedSettings } from '../../src/config/managed-settings.js';
import { loadExplicitMiddlewareLimits } from '../../src/config/middleware-limits.js';
import { loadPolicy } from '../../src/config/policy-cycle.js';
import { SettingsHierarchy } from '../../src/config/settings-hierarchy.js';
import { getConfigManager, resetConfigManager } from '../../src/config/toml-config.js';
import { logger } from '../../src/utils/logger.js';
import { testConfigFileCases, windowsSymlinkDenied } from '../helpers/config-file-cases.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

trustProjectFixtures();

testConfigFileCases({
  name: 'admin requirements TOML',
  fixture: dir => ({
    file: path.join(dir, 'requirements.toml'),
    read: () => loadAdminConfig(dir).requirements,
  }),
  validText: 'max_cost_limit = 5\n',
  truncatedText: 'max_cost_limit = [',
  fallback: {},
  loaded: { maxCostLimit: 5 },
});

testConfigFileCases({
  name: 'devcontainer JSON',
  fixture: dir => {
    const file = path.join(dir, 'devcontainer.json');
    return { file, read: () => new DevcontainerManager().loadConfig(file)?.name ?? null };
  },
  validText: '{"name":"fixture"}',
  truncatedText: '{"name":',
  fallback: null,
  loaded: 'fixture',
});

testConfigFileCases({
  name: 'Code Buddy rules YAML',
  fixture: dir => ({
    file: path.join(dir, 'rules.yaml'),
    async read() {
      const manager = new CodeBuddyRulesManager({
        enableGlobalRules: false,
        inheritFromParent: false,
        searchPaths: ['.'],
        fileNames: ['rules.yaml'],
      });
      await manager.initialize(dir);
      return manager.getRules().frameworks ?? [];
    },
  }),
  validText: 'frameworks: [fixture]\n',
  truncatedText: 'frameworks: [',
  fallback: [] as string[],
  loaded: ['fixture'],
});

testConfigFileCases({
  name: 'project feature flags JSON',
  fixture: dir => ({
    file: path.join(dir, '.codebuddy', 'feature-flags.json'),
    read: () => new FeatureFlagsManager(dir).isEnabled('PROJECT_SCAFFOLDING'),
  }),
  validText: '{"version":"1.0.0","flags":{"PROJECT_SCAFFOLDING":{"enabled":false}}}',
  truncatedText: '{"version":',
  fallback: true,
  loaded: false,
});

testConfigFileCases({
  name: 'managed policies JSON',
  fixture: dir => {
    const file = path.join(dir, 'managed-policies.json');
    const absent = path.join(dir, 'user-managed-policies.json');
    return { file, read: () => new ManagedPoliciesManager(file, absent).getPolicies().disallowedTools };
  },
  validText: '{"disallowedTools":["fixture"]}',
  truncatedText: '{"disallowedTools":[',
  fallback: [] as string[],
  loaded: ['fixture'],
});

testConfigFileCases({
  name: 'enterprise settings JSON in ProgramData',
  fixture: dir => {
    vi.stubEnv('PROGRAMDATA', dir);
    return {
      file: path.join(dir, 'CodeBuddy', 'managed-settings.json'),
      read() {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        clearManagedSettingsCache();
        try {
          return loadManagedSettings();
        } finally {
          Object.defineProperty(process, 'platform', platform);
          clearManagedSettingsCache();
        }
      },
    };
  },
  validText: '{"disableYoloMode":true}',
  truncatedText: '{"disableYoloMode":',
  fallback: null,
  loaded: { disableYoloMode: true },
});

testConfigFileCases({
  name: 'middleware limits TOML',
  fixture: dir => {
    const file = path.join(dir, 'config.toml');
    return {
      file,
      read: () => loadExplicitMiddlewareLimits({ cwd: dir, env: { CODEBUDDY_CONFIG: file }, profiles: [] }),
    };
  },
  validText: '[middleware]\nmax_turns = 12\n',
  truncatedText: '[middleware]\nmax_turns =',
  fallback: {},
  loaded: { maxTurns: 12 },
});

testConfigFileCases({
  name: 'policy diagnostic JSON',
  fixture: dir => {
    const file = path.join(dir, 'system-policy.json');
    return {
      file,
      read: () => loadPolicy(file, path.join(dir, 'user-policy.json')).policy?.exec?.deny_commands ?? [],
    };
  },
  validText: '{"domains":{"exec":{"deny_commands":["fixture"]}}}',
  truncatedText: '{"domains":',
  fallback: [] as string[],
  loaded: ['fixture'],
});

testConfigFileCases({
  name: 'project settings hierarchy JSON',
  fixture: dir => ({
    file: path.join(dir, '.codebuddy', 'settings.json'),
    read() {
      const settings = new SettingsHierarchy(dir);
      settings.loadAllLevels();
      return settings.get('maxToolRounds');
    },
  }),
  validText: '{"maxToolRounds":12}',
  truncatedText: '{"maxToolRounds":',
  fallback: 50,
  loaded: 12,
});

testConfigFileCases({
  name: 'user configuration TOML',
  fixture: dir => {
    const file = path.join(dir, 'config.toml');
    vi.stubEnv('CODEBUDDY_CONFIG', file);
    return {
      file,
      read() {
        const cwd = process.cwd();
        process.chdir(dir);
        resetConfigManager();
        try {
          return getConfigManager().load().codexClientVersion;
        } finally {
          resetConfigManager();
          process.chdir(cwd);
        }
      },
    };
  },
  validText: 'codexClientVersion = "0.1.0"\n',
  truncatedText: 'codexClientVersion =',
  fallback: undefined,
  loaded: '0.1.0',
});

describe('TOML config warnings', () => {
  let directory: string;
  let file: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    directory = makeTmpDir('toml-warnings-');
    file = path.join(directory, '.codebuddy', 'config.toml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    process.chdir(directory);
    vi.stubEnv('CODEBUDDY_CONFIG', path.join(directory, 'absent.toml'));
    resetConfigManager();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    resetConfigManager();
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(directory);
  });

  it('warns once across repeated middleware reads for each file and problem', () => {
    fs.writeFileSync(file, '[middleware]\nmax_turns =');

    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(logger.warn).toHaveBeenCalledTimes(1);

    fs.writeFileSync(file, '');
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(logger.warn).toHaveBeenCalledTimes(2);

    const userFile = path.join(directory, 'user config.toml');
    fs.writeFileSync(userFile, '');
    vi.stubEnv('CODEBUDDY_CONFIG', userFile);
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it('shares one warning across ConfigManager and two middleware reads of a malformed file', () => {
    fs.writeFileSync(file, '[middleware]\nmax_turns = 12\nmax_cost =');

    expect(getConfigManager().load().middleware.max_turns).toBe(12);
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({ maxTurns: 12 });
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({ maxTurns: 12 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.skipIf(windowsSymlinkDenied)('shares one warning across both readers of a dangling link', () => {
    fs.symlinkSync(`${file}.absent`, file, 'file');

    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    getConfigManager().load();
    expect(getConfigManager().getLoadFailures()).toEqual(['unreadable']);
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({});
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('keeps supported limits without warning about a valid multiline TOML array', () => {
    fs.writeFileSync(file, 'example = [\n  "témoin", # inline comment\n]\n[middleware]\nmax_turns = 12\n');

    expect(getConfigManager().load().middleware.max_turns).toBe(12);
    expect(loadExplicitMiddlewareLimits({ profiles: [] })).toEqual({ maxTurns: 12 });
    expect(getConfigManager().getLoadFailures()).toEqual(['unparseable']);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
