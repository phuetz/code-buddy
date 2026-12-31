import path from 'node:path';
import fsExtra from 'fs-extra';
import { expect, it, vi } from 'vitest';
import { AllowlistStore } from '../../src/security/bash-allowlist/allowlist-store.js';
import { checkUserDenyRules, resetDenyGuardCache } from '../../src/security/bash-allowlist/deny-guard.js';
import { ApprovalModeManager } from '../../src/security/approval-modes.js';
import { clearPermissionsCache, loadPermissions } from '../../src/security/declarative-rules.js';
import { PermissionManager } from '../../src/security/permission-config.js';
import { loadRules, resetRulesCache } from '../../src/security/policy-amendments.js';
import { listTrustedProjects, resetProjectTrustWarnings } from '../../src/security/project-trust.js';
import { SecurityModeManager } from '../../src/security/security-modes.js';
import { ToolPermission, ToolPermissionManager } from '../../src/security/tool-permissions.js';
import { PolicyManager } from '../../src/security/tool-policy/policy-manager.js';
import { logger } from '../../src/utils/logger.js';
import { testConfigFileCases } from '../helpers/config-file-cases.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

trustProjectFixtures();

testConfigFileCases({
  name: 'approval mode config file',
  fixture: dir => {
    const file = path.join(dir, 'approval-mode.json');
    return { file, read: () => new ApprovalModeManager(file).getMode() };
  },
  validText: JSON.stringify({ mode: 'full-access' }),
  truncatedText: '{"mode":"full-access"',
  fallback: 'auto',
  loaded: 'full-access',
});

testConfigFileCases({
  name: 'permission config file',
  fixture: dir => {
    const file = path.join(dir, 'permissions.json');
    return {
      file,
      read: () => {
        const config = new PermissionManager(file).getConfig();
        return { allowOutgoing: config.network.allowOutgoing, sandboxMode: config.safety.sandboxMode };
      },
    };
  },
  validText: JSON.stringify({ network: { allowOutgoing: false }, safety: { sandboxMode: true } }),
  truncatedText: '{"network":{"allowOutgoing":false}',
  fallback: { allowOutgoing: true, sandboxMode: false },
  loaded: { allowOutgoing: false, sandboxMode: true },
});

testConfigFileCases({
  name: 'tool permission config file',
  fileSystem: fsExtra,
  fixture: dir => {
    const file = path.join(dir, 'tool-permissions.json');
    return {
      file,
      read: () => {
        const config = new ToolPermissionManager(file).getConfig();
        return { default: config.default, lastRule: config.rules.at(-1)?.pattern };
      },
    };
  },
  validText: JSON.stringify({
    default: ToolPermission.NEVER,
    rules: [{ pattern: 'outil-écriture', permission: ToolPermission.NEVER }],
  }),
  truncatedText: '{"default":"never"',
  fallback: { default: ToolPermission.ASK, lastRule: 'git_checkout' },
  loaded: { default: ToolPermission.NEVER, lastRule: 'outil-écriture' },
});

testConfigFileCases({
  name: 'tool policy config file',
  fixture: dir => {
    const file = path.join(dir, 'tool-policy.json');
    return {
      file,
      read: () => {
        const config = new PolicyManager(dir).getConfig();
        return { activeProfile: config.activeProfile, defaultAction: config.defaultAction };
      },
    };
  },
  validText: JSON.stringify({ activeProfile: 'review', defaultAction: 'deny' }),
  truncatedText: '{"activeProfile":"review"',
  fallback: { activeProfile: 'coding', defaultAction: 'confirm' },
  loaded: { activeProfile: 'review', defaultAction: 'deny' },
});

testConfigFileCases({
  name: 'execution allowlist config file',
  fixture: dir => {
    const file = path.join(dir, 'exec-approvals.json');
    return {
      file,
      read: async () => {
        const store = new AllowlistStore(dir);
        await store.initialize();
        const config = store.getConfig();
        return { fallback: config.defaults.fallback, timeout: config.defaults.timeout };
      },
    };
  },
  validText: JSON.stringify({
    version: 1,
    patterns: [],
    defaults: { fallback: 'deny', timeout: 1234 },
    stats: {},
  }),
  truncatedText: '{"version":1,"patterns":[]',
  fallback: { fallback: 'prompt', timeout: 30000 },
  loaded: { fallback: 'deny', timeout: 1234 },
});

testConfigFileCases({
  name: 'project declarative permissions config file',
  fixture: dir => {
    const file = path.join(dir, '.codebuddy', 'settings.json');
    return {
      file,
      read: () => {
        clearPermissionsCache();
        return loadPermissions(dir);
      },
    };
  },
  validText: JSON.stringify({ permissions: { allow: ['outil-écriture'], deny: ['bash(rm *)'] } }),
  truncatedText: '{"permissions":{"allow":["outil-écriture"]}',
  fallback: {},
  loaded: { allow: ['outil-écriture'], deny: ['bash(rm *)'] },
});

testConfigFileCases({
  name: 'security mode config file',
  fixture: dir => {
    const file = path.join(dir, '.codebuddy', 'security.json');
    return { file, read: () => new SecurityModeManager(dir).getMode() };
  },
  validText: JSON.stringify({ mode: 'full-auto' }),
  truncatedText: '{"mode":"full-auto"',
  fallback: 'suggest',
  loaded: 'full-auto',
});

testConfigFileCases({
  name: 'policy amendment rules config file',
  fixture: dir => {
    const file = path.join(dir, '.codebuddy', 'rules', 'allow-rules.json');
    return {
      file,
      read: () => {
        resetRulesCache();
        return loadRules(dir).map(rule => rule.pattern);
      },
    };
  },
  validText: JSON.stringify([{
    pattern: 'outil sûr*',
    decision: 'allow',
    scope: 'project',
    tool: 'bash',
    createdAt: '2026-12-11T00:00:00.000Z',
  }]),
  truncatedText: '[{"pattern":"outil sûr*"}',
  fallback: [],
  loaded: ['outil sûr*'],
});

testConfigFileCases({
  name: 'command deny guard config file',
  fixture: dir => {
    vi.stubEnv('CODEBUDDY_HOME', dir);
    const file = path.join(dir, 'exec-approvals.json');
    return {
      file,
      read: () => {
        resetDenyGuardCache();
        return checkUserDenyRules('commande interdite').denied;
      },
    };
  },
  validText: JSON.stringify({ patterns: [{
    id: 'règle-déni',
    pattern: 'commande interdite',
    type: 'exact',
    decision: 'deny',
    enabled: true,
    source: 'user',
    createdAt: '2026-12-11T00:00:00.000Z',
  }] }),
  truncatedText: '{"patterns":[{"decision":"deny"}',
  fallback: false,
  loaded: true,
});

const trustedFixturePath = path.resolve('projet fiable avec accents é');

testConfigFileCases({
  name: 'trusted folders config file',
  fixture: dir => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    vi.resetModules();
    vi.doMock('../../src/utils/logger.js', () => ({ logger }));
    const file = path.join(dir, '.codebuddy', 'trusted-folders.json');
    return {
      file,
      read: async () => {
        const { TrustFolderManager } = await import('../../src/security/trust-folders.js');
        return new TrustFolderManager().getTrustedFolders();
      },
    };
  },
  validText: JSON.stringify({ folders: [trustedFixturePath], enforcement: true }),
  truncatedText: '{"folders":["projet fiable"',
  fallback: [],
  loaded: [trustedFixturePath],
});

testConfigFileCases({
  name: 'trusted projects config file',
  fixture: dir => {
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    const file = path.join(dir, '.codebuddy', 'trusted-projects.json');
    return {
      file,
      read: () => {
        resetProjectTrustWarnings();
        return listTrustedProjects();
      },
    };
  },
  validText: JSON.stringify({ version: 1, folders: [trustedFixturePath] }),
  truncatedText: '{"version":1,"folders":["projet fiable"',
  fallback: [],
  loaded: [trustedFixturePath],
});

it('keeps ordinary missing security config files silent', async () => {
  const dir = makeTmpDir('missing-security-config-');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    expect(new ApprovalModeManager(path.join(dir, 'approval-mode.json')).getMode()).toBe('auto');
    expect(new PermissionManager(path.join(dir, 'permissions.json')).getConfig().safety.sandboxMode).toBe(false);
    expect(new ToolPermissionManager(path.join(dir, 'tool-permissions.json')).getConfig().default).toBe(ToolPermission.ASK);
    expect(new PolicyManager(dir).getConfig().defaultAction).toBe('confirm');
    const allowlist = new AllowlistStore(dir);
    await allowlist.initialize();
    expect(allowlist.getConfig().defaults.fallback).toBe('prompt');
    clearPermissionsCache();
    expect(loadPermissions(dir)).toEqual({});
    expect(new SecurityModeManager(dir).getMode()).toBe('suggest');
    resetRulesCache();
    expect(loadRules(dir)).toEqual([]);
    vi.stubEnv('CODEBUDDY_HOME', dir);
    resetDenyGuardCache();
    expect(checkUserDenyRules('commande ordinaire').denied).toBe(false);
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    vi.resetModules();
    vi.doMock('../../src/utils/logger.js', () => ({ logger }));
    const { TrustFolderManager } = await import('../../src/security/trust-folders.js');
    expect(new TrustFolderManager().getTrustedFolders()).toEqual([]);
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    resetProjectTrustWarnings();
    expect(listTrustedProjects()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(dir);
  }
});
