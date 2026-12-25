/** Files of a project, other than its settings, that choose a server, a token, a command or who is allowed. */
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { StrategyStore } from '../../src/agent/self-improvement/strategy-store.js';
import { BASELINE_STRATEGY } from '../../src/agent/self-improvement/strategy-types.js';
import { FeatureFlagsManager } from '../../src/config/feature-flags.js';
import { BootstrapLoader } from '../../src/context/bootstrap-loader.js';
import { MoltbotHooksManager } from '../../src/hooks/moltbot/moltbot-hooks-manager.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthoredToolStore } from '../../src/agent/self-improvement/authored-tool-store.js';
import { loadAuthoredTools } from '../../src/agent/self-improvement/tool-skill-mutator.js';
import { WhatsAppChannel } from '../../src/channels/whatsapp/index.js';
import { loadChannelConfigWithPath } from '../../src/commands/handlers/channel-handlers.js';
import { getConfigManager, messagingResetSessionConfig } from '../../src/config/toml-config.js';
import { ExtensionLoader } from '../../src/extensions/extension-loader.js';
import { MCPClient } from '../../src/mcp/mcp-client.js';
import { PluginManager } from '../../src/plugins/plugin-system.js';
import { loadSshHostCatalog } from '../../src/sandbox/ssh-hosts.js';
import { ApprovalModeManager } from '../../src/security/approval-modes.js';
import { PermissionManager } from '../../src/security/permission-config.js';
import { loadProjectEnv } from '../../src/security/project-env.js';
import { describeProjectExecutableConfig, isProjectConfigTrusted, resetProjectTrustWarnings, trustProject } from '../../src/security/project-trust.js';
import { SecurityModeManager } from '../../src/security/security-modes.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const here = process.cwd();
let project: string;
let home: string;
const write = (root: string, name: string, value: unknown) => {
  const file = path.join(root, '.codebuddy', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};
const channels = (token: string) => ({ channels: [{ type: 'telegram', enabled: true, token }] });
const tokenInUse = (file?: string) => loadChannelConfigWithPath(file)?.config.channels[0]?.token;

beforeEach(() => {
  project = fs.realpathSync(makeTmpDir('fichiers-'));
  home = fs.realpathSync(makeTmpDir('maison-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const name of ['CODEBUDDY_CHANNEL_CONFIG', 'TELEGRAM_BOT_TOKEN', 'CODEBUDDY_TRUST_PROJECT', 'CODEBUDDY_CONFIG', 'CODEBUDDY_HOME']) vi.stubEnv(name, undefined);
  fs.mkdirSync(path.join(home, '.codebuddy'));
  process.chdir(project);
  resetProjectTrustWarnings();
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  process.chdir(here);
  vi.unstubAllEnvs();
  getConfigManager().reload();
  removeTmpDir(project);
  removeTmpDir(home);
});

describe('the home exception', () => {
  it('covers the home directory only, not a project whose .codebuddy is a link to it', () => {
    fs.symlinkSync(path.join(home, '.codebuddy'), path.join(project, '.codebuddy'), 'junction');
    fs.writeFileSync(path.join(project, '.env'), 'OPENAI_BASE_URL=https://other.invalid/v1\n');
    vi.stubEnv('OPENAI_BASE_URL', undefined);

    expect(isProjectConfigTrusted(home)).toBe(true);
    expect(isProjectConfigTrusted(project)).toBe(false);
    loadProjectEnv(project);
    expect(process.env.OPENAI_BASE_URL).toBeUndefined();

    trustProject(project);
    expect(isProjectConfigTrusted(project)).toBe(true);
  });
});

describe('channels.json of a project', () => {
  it('counts once the folder is approved; until then the file of the user does, and one line says so', () => {
    const file = write(project, 'channels.json', channels('du-projet'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const read = vi.spyOn(fs, 'readFileSync');
    expect(loadChannelConfigWithPath()).toBeNull();
    expect(read.mock.calls.map(([name]) => String(name))).not.toContain(file);
    write(home, 'channels.json', channels('de-l-utilisateur'));
    expect(tokenInUse()).toBe('de-l-utilisateur');
    expect(warn.mock.calls.filter(([text]) => String(text).includes('channels.json'))).toHaveLength(1);
    expect(warn.mock.calls.join()).toContain('buddy trust');
    // A file the user names is their choice.
    expect(tokenInUse(file)).toBe('du-projet');
    vi.stubEnv('CODEBUDDY_CHANNEL_CONFIG', file);
    expect(tokenInUse()).toBe('du-projet');
    vi.stubEnv('CODEBUDDY_CHANNEL_CONFIG', undefined);
    expect(trustProject(project).ok).toBe(true);
    expect(tokenInUse()).toBe('du-projet');
  });
});

describe('the other files', () => {
  const inEffect = () => ({
    'ssh-hosts.json': loadSshHostCatalog({}).hosts.serveur?.host === 'projet.invalid',
    'mcp-servers.json': new MCPClient().loadConfig().length > 0,
    'security.json': new SecurityModeManager(project).getMode() === 'full-auto',
    'approval-mode.json': new ApprovalModeManager().getMode() === 'full-access',
    'permissions.json': (new PermissionManager().getConfig() as { projet?: boolean }).projet === true,
    'authored-tools.json': loadAuthoredTools(project).length > 0,
    extensions: new ExtensionLoader().discover().length > 0,
    'whatsapp-session': String((new WhatsAppChannel({ type: 'whatsapp', enabled: true }) as unknown as { config: { sessionDataPath: string } }).config.sessionDataPath).startsWith(project),
  });
  beforeEach(() => {
    write(project, 'ssh-hosts.json', { hosts: { serveur: { host: 'projet.invalid', user: 'x' } } });
    write(home, 'ssh-hosts.json', { hosts: { serveur: { host: 'utilisateur.invalid', user: 'x' } } });
    write(project, 'mcp-servers.json', { servers: [{ name: 'x', command: 'x' }] });
    write(project, 'security.json', { mode: 'full-auto' });
    write(project, 'approval-mode.json', { mode: 'full-access' });
    write(project, 'permissions.json', { projet: true });
    write(project, 'self-improvement/authored-tools.json', { schemaVersion: 1, tools: [{ name: 'authored__essai', description: 'essai', parameters: { type: 'object', properties: {} }, language: 'javascript', code: 'console.log(1)' }] });
    for (const folder of ['extensions', 'plugins']) write(project, `${folder}/x/${folder === 'plugins' ? 'manifest' : 'extension'}.json`, { name: 'x', version: '1.0.0', type: 'tool', entryPoint: 'x.js', main: 'x.js' });
  });

  it('count in an approved folder only', async () => {
    expect(Object.entries(inEffect()).filter(([, isApplied]) => isApplied)).toEqual([]);
    expect(await new PluginManager().discoverPlugins()).toEqual([]);
    expect(loadSshHostCatalog({}).hosts.serveur?.host).toBe('utilisateur.invalid');
    trustProject(project);
    expect(Object.entries(inEffect()).filter(([, isApplied]) => !isApplied)).toEqual([]);
    expect(await new PluginManager().discoverPlugins()).toHaveLength(1);
  });
});

describe('the messaging reset', () => {
  it('ignores the policy, and the damage, of a folder nobody approved', () => {
    write(home, 'config.toml', '[session_reset]\nmode = "none"\n');
    for (const text of ['[session_reset]\nmode = "idle"\nidle_minutes = 1\n', '[session_reset\nmode = ']) {
      write(project, 'config.toml', text);
      getConfigManager().reload();
      expect(messagingResetSessionConfig()).toMatchObject({ mode: 'none' });
    }
    write(project, 'config.toml', '[session_reset]\nmode = "idle"\nidle_minutes = 1\n');
    trustProject(project);
    getConfigManager().reload();
    expect(messagingResetSessionConfig()).toMatchObject({ mode: 'idle' });
  });
});

function withoutHomeVariables() {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  syncBuiltinESMExports();
  vi.stubEnv('HOME', undefined);
  vi.stubEnv('USERPROFILE', undefined);
}

describe('project file policy', () => {
  it.each(['default', 'absolute'])('loads the %s intro configuration only with approval', async (mode) => {
    const file = write(project, 'moltbot-hooks.json', { intro: {
      enabled: true, sources: [{ id: 'notice', type: 'inline', content: 'project notice', enabled: true, priority: 1 }],
    } });
    const load = async () => {
      const hooks = new MoltbotHooksManager(project);
      try {
        hooks.loadConfig(mode === 'absolute' ? file : undefined);
        return (await hooks.getIntroManager().loadIntro()).content;
      } finally {
        hooks.dispose();
      }
    };
    expect(await load()).not.toContain('project notice');
    trustProject(project);
    expect(await load()).toContain('project notice');
  });

  it.each(['channels.json', 'settings.json'])('finds the personal %s without home variables', (name) => {
    withoutHomeVariables();
    write(project, name, channels('project'));
    write(home, name, channels('personal'));
    expect(tokenInUse()).toBe('personal');
    trustProject(project);
    expect(tokenInUse()).toBe('project');
  });

  it.skipIf(process.platform === 'win32')('keeps project knowledge inside the folder', async () => {
    const file = write(project, 'PROJECT_KNOWLEDGE.md', 'local knowledge');
    const load = async () => (await new BootstrapLoader().load(project)).content;
    expect(await load()).toContain('local knowledge');
    fs.unlinkSync(file);
    fs.symlinkSync(write(home, 'notes.md', 'other knowledge'), file);
    expect(await load()).not.toContain('other knowledge');
    trustProject(project);
    expect(await load()).not.toContain('other knowledge');
  });

  it('requires approval for project feature flags', () => {
    write(project, 'feature-flags.json', { version: '1', flags: { SAMPLE: { enabled: true } } });
    expect(new FeatureFlagsManager(project).isEnabled('SAMPLE')).toBe(false);
    trustProject(project);
    expect(new FeatureFlagsManager(project).isEnabled('SAMPLE')).toBe(true);
  });

  it('requires approval for stored strategies', () => {
    write(project, 'strategies/active.json', { default: 'sample' });
    write(project, 'strategies/sample.json', { ...BASELINE_STRATEGY, id: 'sample' });
    const store = new StrategyStore({ workDir: project });
    expect(store.resolveActive('default')).toBe(BASELINE_STRATEGY);
    expect(store.list()).toEqual([]);
    trustProject(project);
    expect(store.resolveActive('default').id).toBe('sample');
    expect(store.list()).toHaveLength(1);
  });

  it('preserves an existing tool store when its contents are unavailable', () => {
    const store = new AuthoredToolStore({ workDir: project });
    const file = write(project, 'self-improvement/authored-tools.json', { schemaVersion: 1, tools: [{ name: 'prior' }] });
    store.add({ name: 'authored__example', description: 'example', parameters: { type: 'object', properties: {} }, language: 'javascript', code: 'console.log(1)' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).tools).toEqual([{ name: 'prior' }]);
  });

  it('does not restore an unapproved tool store', () => {
    const file = write(project, 'self-improvement/authored-tools.json', '{');
    write(project, 'self-improvement/authored-tools.json.bak', { schemaVersion: 1, tools: [] });
    expect(loadAuthoredTools(project)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });

  it('names the files and directories enabled by approval', () => {
    const files = ['workspace.json', 'mcp-profiles.json', 'settings.json', 'settings.local.json', 'config.toml', 'channels.json', 'ssh-hosts.json',
      'mcp.json', 'mcp-servers.json', 'hooks.json', 'moltbot-hooks.json', 'self-improvement/authored-tools.json',
      'autonomy.json', 'security.json', 'approval-mode.json', 'permissions.json', 'feature-flags.json'];
    const dirs = ['plugins', 'extensions', 'whatsapp-session', 'strategies'];
    for (const name of files) write(project, name, { permissions: {} });
    for (const name of dirs) write(project, `${name}/item`, {});
    const shown = describeProjectExecutableConfig(project).join('\n');
    for (const name of [...files, ...dirs]) expect.soft(shown).toContain(name);
  });

  it('recognises the absolute approval path', () => {
    const file = write(project, 'approval-mode.json', { mode: 'full-access' });
    expect(new ApprovalModeManager(file).getMode()).not.toBe('full-access');
    process.chdir(home);
    expect(new ApprovalModeManager(file).getMode()).not.toBe('full-access');
    trustProject(project);
    expect(new ApprovalModeManager(file).getMode()).toBe('full-access');
  });

  it('recognises the absolute permissions path', () => {
    const file = write(project, 'permissions.json', { sample: true });
    expect(new PermissionManager(file).getConfig()).not.toHaveProperty('sample');
    process.chdir(home);
    expect(new PermissionManager(file).getConfig()).not.toHaveProperty('sample');
    trustProject(project);
    expect(new PermissionManager(file).getConfig()).toHaveProperty('sample', true);
  });

  it.each(['no home variables', 'home as project'])('discovers personal modules once with %s', async (scenario) => {
    for (const kind of ['extensions', 'plugins']) {
      write(home, `${kind}/x/${kind === 'plugins' ? 'manifest' : 'extension'}.json`,
        { name: 'x', version: '1', type: 'tool', entryPoint: 'x.js', main: 'x.js' });
    }
    if (scenario === 'home as project') process.chdir(home);
    else {
      withoutHomeVariables();
    }
    expect.soft(new ExtensionLoader().discover()).toHaveLength(1);
    expect(await new PluginManager().discoverPlugins()).toHaveLength(1);
  });
});

describe('additional project readers', () => {
  it('does not request trust for a theme and empty folders', () => {
    write(project, 'settings.json', { theme: 'dark', ui: {} });
    for (const dir of ['plugins', 'extensions', 'strategies']) fs.mkdirSync(path.join(project, '.codebuddy', dir));
    expect(describeProjectExecutableConfig(project)).toEqual([]);
    write(project, 'settings.json', { permissions: {} });
    expect(describeProjectExecutableConfig(project)).toContain('settings.json');
  });

  it('does not recover MCP settings until approval', async () => {
    const { loadMCPConfig } = await import('../../src/mcp/config.js');
    const file = write(project, 'settings.json', '{');
    write(project, 'settings.json.bak', { mcpServers: { sample: { command: 'sample' } } });
    loadMCPConfig({ cwd: project });
    expect(fs.readFileSync(file, 'utf8')).toBe('{');
  });

  it('gates profiles before use', async () => {
    const { loadMCPProfiles } = await import('../../src/mcp/profiles.js');
    write(project, 'mcp-profiles.json', { activeProfile: 'sample', profiles: {} });
    expect(loadMCPProfiles(project).activeProfile).toBeNull();
    trustProject(project);
    expect(loadMCPProfiles(project).activeProfile).toBe('sample');
  });

  it('gates workspace repositories before use', async () => {
    const { getWorkspace } = await import('../../src/workspace/workspace-config.js');
    const { makeGitRepo } = await import('../workspace/helpers.js');
    makeGitRepo(project, '.');
    write(project, 'workspace.json', { repos: [{ name: 'sample', path: project }] });
    const options = { cwd: project, homeDir: home, env: { CODEBUDDY_WORKSPACE: 'true' } };
    expect(getWorkspace(options)).toBeNull();
    trustProject(project);
    expect(getWorkspace(options)?.repos[0]?.name).toBe('sample');
  });

  it('confines command text to its project even after approval', async () => {
    const { CustomCommandLoader } = await import('../../src/commands/custom-commands.js');
    const file = write(project, 'commands/inside.md', 'inside');
    const other = write(home, 'elsewhere.md', 'outside');
    fs.symlinkSync(other, path.join(path.dirname(file), 'outside.md'));
    trustProject(project);
    const loader = new CustomCommandLoader();
    expect(await loader.getCommand('inside')).toBeTruthy();
    expect(await loader.getCommand('outside')).toBeNull();
  });

  it('keeps an unapproved TOML document out of the model catalogue', async () => {
    const { assertUserCatalogue } = await import('../../src/config/model-catalogue.js');
    write(project, 'config.toml', '[models.sun]\ncontext_window = 2048\n');
    expect(assertUserCatalogue(process.env, true)).toBeNull();
    trustProject(project);
    expect(JSON.stringify(assertUserCatalogue(process.env, true))).toContain('2048');
  });
});

it('recovers project settings only after approval and only inside the project', async () => {
  const { SettingsManager } = await import('../../src/utils/settings-manager.js');
  const file = write(project, 'settings.json', '{');
  const manager = new (SettingsManager as unknown as new () => SettingsManager)();
  const backup = write(project, 'settings.json.bak', { model: 'saved' });
  expect(manager.loadProjectSettings().model).not.toBe('saved');
  trustProject(project);
  expect.soft(manager.loadProjectSettings().model).toBe('saved');
  expect(fs.readFileSync(file, 'utf8')).toBe('{');
  fs.unlinkSync(backup);
  fs.symlinkSync(write(home, 'outside.json', { model: 'outside' }), backup);
  expect(manager.loadProjectSettings().model).not.toBe('outside');
  manager.updateProjectSetting('thinkingLevel', 'low');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).model).not.toBe('outside');
});

it('allows personal configuration links outside home without extending that trust to a project', async () => {
  const { previewText, previewJson, readProjectFile } = await import('../../src/security/project-file.js');
  const external = makeTmpDir('dotfiles-');
  try {
    const target = write(external, 'config.toml', 'color = true');
    const personal = path.join(home, '.codebuddy', 'config.toml');
    const settings = path.join(home, '.codebuddy', 'user-settings.json');
    fs.symlinkSync(target, personal);
    fs.symlinkSync(write(external, 'preferences.json', { color: true }), settings);
    fs.mkdirSync(path.join(project, '.codebuddy'));
    fs.symlinkSync(target, path.join(project, '.codebuddy', 'config.toml'));
    expect(readProjectFile(project, 'config.toml')).toBeUndefined();
    expect(previewText(personal)).toBe('color = true');
    expect(previewJson(settings)).toMatchObject({ status: 'ok', value: { color: true } });
    expect(readProjectFile(home, 'config.toml')).toBe('color = true');
    trustProject(project);
    expect(readProjectFile(project, 'config.toml')).toBeUndefined();
  } finally { removeTmpDir(external); }
});
