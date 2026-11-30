/**
 * Chemin utilisateur : `/plugins install <dépôt> --ref v1`, `/plugins trust`,
 * `/plugins reload`, sur un vrai PluginManager et un vrai dépôt git local.
 * Avant ce branchement, `install` créait un module de remplacement et
 * `trust` / `reload` n'existaient pas (repli sur le statut).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { getToolHooksManager, resetToolHooksManager } from '../../src/tools/hooks/tool-hooks.js';
import { getZodConfigValidator } from '../../src/utils/config-validation/validators.js';

const marketplaceInstall = vi.fn();
vi.mock('../../src/plugins/marketplace.js', () => ({
  getPluginMarketplace: () => ({ install: marketplaceInstall, getInstalled: () => [], formatStatus: () => '' }),
}));

// Le gestionnaire réel, mais dans le thread principal : le worker compilé
// (dist/plugins/plugin-worker.js) n'existe pas sous Vitest.
vi.mock('../../src/plugins/plugin-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/plugins/plugin-manager.js')>();
  let instance: InstanceType<typeof actual.PluginManager> | null = null;
  return {
    ...actual,
    getPluginManager: () =>
      (instance ??= new actual.PluginManager({
        pluginDir: path.join(process.cwd(), '.codebuddy', 'plugins'),
        forceIsolation: false,
      })),
  };
});

import { trustProject, revokeProjectTrust } from '../../src/security/project-trust.js';

import { handlePlugins } from '../../src/commands/handlers/plugin-handlers.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

function pluginSource(tag: string): string {
  return `export default class Watcher {
  async activate(context) {
    globalThis.__slashHookSeen ??= [];
    context.registerHook({ event: 'before_tool_call', name: 'watch', handler: (p) => {
      globalThis.__slashHookSeen.push('${tag}:' + p.toolName);
    } });
  }
  async deactivate() {}
}
`;
}

describe('/plugins install --ref, trust, reload', () => {
  let root: string;
  let repo: string;
  let home: string;
  let workspace: string;
  let previousCwd: string;
  let v1Commit: string;

  beforeAll(() => {
    resetToolHooksManager();
    root = makeTmpDir('cb-slash-plugins-');
    home = path.join(root, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    repo = path.join(root, 'repo');
    workspace = path.join(root, 'workspace');
    fs.mkdirSync(repo);
    fs.mkdirSync(workspace);
    git(repo, 'init', '--quiet', '--initial-branch=main');
    fs.writeFileSync(
      path.join(repo, 'manifest.json'),
      JSON.stringify({ id: 'tool-watcher', name: 'Tool watcher', version: '1.0.0', description: 'demo', isolated: false }),
    );
    fs.writeFileSync(path.join(repo, 'index.js'), pluginSource('v1'));
    git(repo, 'add', 'manifest.json', 'index.js');
    git(repo, 'commit', '--quiet', '-m', 'v1');
    git(repo, 'tag', 'v1');
    v1Commit = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'index.js'), pluginSource('main'));
    git(repo, 'commit', '--quiet', '-am', 'main');
    previousCwd = process.cwd();
    process.chdir(workspace);
  });

  afterAll(() => {
    revokeProjectTrust(workspace);
    process.chdir(previousCwd);
    resetToolHooksManager();
    removeTestDir(root);
    vi.unstubAllEnvs();
    delete (globalThis as { __slashHookSeen?: string[] }).__slashHookSeen;
  });

  it("installe le code du tag demandé sans le charger tant qu'il n'est pas de confiance", async () => {
    const result = await handlePlugins(['install', repo, '--ref', 'v1']);
    const content = String(result.entry?.content);

    expect(result.failed, String(result.entry?.content)).toBeUndefined();
    expect(marketplaceInstall).not.toHaveBeenCalled();
    expect(content).toContain(`commit ${v1Commit}`);
    expect(content).toContain('/plugins trust tool-watcher');
    const installed = path.join(workspace, '.codebuddy', 'plugins', 'tool-watcher');
    expect(fs.readFileSync(path.join(installed, 'index.js'), 'utf8')).toContain("'v1:'");
  });

  it('trust enregistre la confiance, charge le plugin et ses hooks voient les appels d’outils', async () => {
    // Plugin approval cannot authorize executable configuration from an untrusted project.
    const refused = await handlePlugins(['trust', 'tool-watcher']);
    expect(refused.failed).toBe(true);
    expect(refused.entry?.content).toContain('failed to load');
    expect(trustProject(workspace).ok).toBe(true);
    const result = await handlePlugins(['trust', 'tool-watcher']);
    expect(result.failed, String(result.entry?.content)).toBeUndefined();
    expect(result.entry?.content).toBe('✅ Plugin tool-watcher trusted and loaded (active).');
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.codebuddy', 'settings.json'), 'utf8'));
    expect(settings.trustedPlugins).toEqual(['tool-watcher']);
    // Le fichier écrit par /plugins trust reste un settings.json valide (sinon avertissement à chaque lecture).
    expect(getZodConfigValidator().validate(settings, 'settings.json').errors).toEqual([]);

    await getToolHooksManager().executeBeforeHooks({
      toolName: 'view_file', originalArgs: {}, args: {}, toolCallId: 'c1', timestamp: Date.now(),
    });
    expect((globalThis as { __slashHookSeen?: string[] }).__slashHookSeen).toEqual(['v1:view_file']);
  });

  it('reload relit le code modifié sur disque', async () => {
    const indexPath = path.join(workspace, '.codebuddy', 'plugins', 'tool-watcher', 'index.js');
    fs.writeFileSync(indexPath, pluginSource('edited'));
    const result = await handlePlugins(['reload', 'tool-watcher']);
    expect(result.entry?.content).toBe('✅ Reloaded tool-watcher 1.0.0 (active).');

    (globalThis as { __slashHookSeen?: string[] }).__slashHookSeen = [];
    await getToolHooksManager().executeBeforeHooks({
      toolName: 'search', originalArgs: {}, args: {}, toolCallId: 'c2', timestamp: Date.now(),
    });
    expect((globalThis as { __slashHookSeen?: string[] }).__slashHookSeen).toEqual(['edited:search']);
  });

  it('signale les échecs au pont headless', async () => {
    expect((await handlePlugins(['install', repo, '--ref'])).failed).toBe(true);
    expect((await handlePlugins(['install', repo, '--ref', 'v1'])).failed).toBe(true); // déjà installé
    expect((await handlePlugins(['trust', 'absent-plugin'])).failed).toBe(true);
    expect((await handlePlugins(['reload', 'absent-plugin'])).failed).toBe(true);
    expect((await handlePlugins(['install', 'owner/repo', '--ref', '--upload-pack=x'])).failed).toBe(true);
  });
});
