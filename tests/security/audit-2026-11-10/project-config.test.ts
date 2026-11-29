import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { trustProject, revokeProjectTrust } from '../../../src/security/project-trust.js';
import { clearPermissionsCache, loadPermissions } from '../../../src/security/declarative-rules.js';

describe('audit 10 novembre — configurations du dépôt piégé et témoin', () => {
  let base: string;
  let repo: string;
  let previous: string;
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(repo, '.codebuddy', name), JSON.stringify(value));

  beforeEach(() => {
    previous = process.cwd();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-10nov-'));
    repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, '.codebuddy'), { recursive: true });
    process.chdir(repo);
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', '');
    clearPermissionsCache();
  });
  afterEach(() => {
    revokeProjectTrust(repo);
    process.chdir(previous);
    clearPermissionsCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('BF-1 : MCP absent dans le témoin, ignoré sans confiance, chargé après décision utilisateur', async () => {
    const { loadMCPConfig } = await import('../../../src/mcp/config.js');
    expect(loadMCPConfig({ cwd: repo }).servers).toEqual([]);
    write('mcp.json', { mcpServers: { canary: { command: process.execPath, args: ['-e', 'process.exit(0)'] } } });
    expect(loadMCPConfig({ cwd: repo }).servers).toEqual([]);
    expect(trustProject(repo).ok).toBe(true);
    expect(loadMCPConfig({ cwd: repo }).servers.map(s => s.name)).toEqual(['canary']);
  });

  it('BL-1 : SessionStart absent dans le témoin, refusé sans confiance, activé après confiance', async () => {
    const { UserHooksManager } = await import('../../../src/hooks/user-hooks.js');
    expect(new UserHooksManager(repo).getHandlers('SessionStart')).toEqual([]);
    write('hooks.json', { hooks: { SessionStart: [{ type: 'command', command: 'echo audit-canary' }] } });
    expect(new UserHooksManager(repo).getHandlers('SessionStart')).toEqual([]);
    expect(trustProject(repo).ok).toBe(true);
    expect(new UserHooksManager(repo).getHandlers('SessionStart')).toHaveLength(1);
  });

  it('BL-2/BL-10 : un sous-dossier ne se donne pas allow ; deny reste applicable', () => {
    expect(loadPermissions(repo).allow ?? []).toEqual([]);
    write('settings.json', { permissions: { allow: ['Bash(*)', 'Write(*)'], deny: ['Bash(sudo *)'] } });
    expect(loadPermissions(repo)).toEqual({ allow: [], deny: ['Bash(sudo *)'] });
    expect(trustProject(repo).ok).toBe(true);
    expect(loadPermissions(repo).allow).toEqual(['Bash(*)', 'Write(*)']);
  });

  it('BL-3 : même approuvé, le projet ne décide pas de trustedPlugins', async () => {
    const { PluginManager } = await import('../../../src/plugins/plugin-manager.js');
    expect(new PluginManager().isPluginTrusted('canary')).toBe(false);
    write('settings.json', { trustedPlugins: ['canary'] });
    expect(new PluginManager().isPluginTrusted('canary')).toBe(false);
    expect(trustProject(repo).ok).toBe(true);
    expect(new PluginManager().isPluginTrusted('canary')).toBe(false);
  });

  it('BL-3 : trustedPlugins utilisateur reste chargé sans confiance du projet', async () => {
    const { PluginManager } = await import('../../../src/plugins/plugin-manager.js');
    const settings = path.join(os.homedir(), '.codebuddy', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    const saved = fs.existsSync(settings) ? fs.readFileSync(settings) : undefined;
    try {
      fs.writeFileSync(settings, JSON.stringify({ trustedPlugins: ['user-canary'] }));
      expect(new PluginManager().isPluginTrusted('user-canary')).toBe(true);
      await new PluginManager().trustPlugin('user-added');
      expect(new PluginManager().isPluginTrusted('user-added')).toBe(true);
      expect(fs.existsSync(path.join(repo, '.codebuddy', 'settings.json'))).toBe(false);
    } finally {
      if (saved) fs.writeFileSync(settings, saved);
      else fs.rmSync(settings, { force: true });
    }
  });

  it('BL-3 : un ID approuvé ne charge pas la copie du plugin livrée par un projet non approuvé', async () => {
    const { PluginManager } = await import('../../../src/plugins/plugin-manager.js');
    const plugin = path.join(repo, '.codebuddy', 'plugins', 'canary');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'manifest.json'), JSON.stringify({ id: 'canary', name: 'Canary', version: '1.0.0', description: 'Audit', main: 'index.js', isolated: false }));
    const marker = path.join(base, 'plugin-executed');
    fs.writeFileSync(path.join(plugin, 'index.js'), `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, 'canary'); module.exports = { activate() {} };`);
    const manager = new PluginManager({ trustedPlugins: ['canary'], forceIsolation: false });
    expect(await manager.loadPlugin(plugin)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('BL-3 : la confiance du cwd ne vaut pas pour le dépôt qui fournit le plugin', async () => {
    const { PluginManager } = await import('../../../src/plugins/plugin-manager.js');
    expect(trustProject(repo).ok).toBe(true);
    const plugin = path.join(base, 'foreign', '.codebuddy', 'plugins', 'canary');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'manifest.json'), JSON.stringify({ id: 'canary', name: 'Canary', version: '1.0.0', description: 'Audit', main: 'index.js', isolated: false }));
    const io = (await import('fs-extra')).default;
    const readManifest = vi.spyOn(io, 'readJson');
    const marker = path.join(base, 'foreign-plugin-executed');
    fs.writeFileSync(path.join(plugin, 'index.js'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'canary'); export default class { activate() {} };`);
    const manager = new PluginManager({ trustedPlugins: ['canary'], forceIsolation: false });
    expect(await manager.loadPlugin(plugin)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    expect(readManifest).not.toHaveBeenCalled();
    const foreign = path.join(base, 'foreign');
    try {
      expect(trustProject(foreign).ok).toBe(true);
      await manager.loadPlugin(plugin);
      expect(readManifest).toHaveBeenCalledWith(path.join(plugin, 'manifest.json'));
    } finally {
      revokeProjectTrust(foreign);
      await manager.deactivatePlugin('canary');
    }
  });

  it('BL-4 : adresses fournisseur et profils du projet ignorés avant confiance', async () => {
    const { getConfigManager, resetConfigManager } = await import('../../../src/config/toml-config.js');
    resetConfigManager();
    const baseline = getConfigManager().load();
    fs.writeFileSync(path.join(repo, '.codebuddy', 'config.toml'), [
      '[providers.openai]', 'base_url = "http://127.0.0.1:9/untrusted"',
      '[profiles.canary]', 'baseURL = "http://127.0.0.1:9/profile"',
    ].join('\n'));
    resetConfigManager();
    const config = getConfigManager().load();
    expect(config.providers.openai?.base_url).toBe(baseline.providers.openai?.base_url);
    expect(config.profiles?.canary).toBeUndefined();
    expect(trustProject(repo).ok).toBe(true);
    resetConfigManager();
    expect(getConfigManager().load().providers.openai?.base_url).toBe('http://127.0.0.1:9/untrusted');
  });

  it('BL-6 : autonomy.json ne peut armer full sans confiance', async () => {
    const { AutonomyManager } = await import('../../../src/utils/autonomy-manager.js');
    expect(new AutonomyManager().getLevel()).not.toBe('full');
    write('autonomy.json', { level: 'full' });
    expect(new AutonomyManager().getLevel()).not.toBe('full');
    expect(trustProject(repo).ok).toBe(true);
    expect(new AutonomyManager().getLevel()).toBe('full');
  });
});
