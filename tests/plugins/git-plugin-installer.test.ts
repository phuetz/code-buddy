/**
 * D-2 : installer un plugin depuis un dépôt git à une ref précise, avec un
 * vrai `git` sur un dépôt local jetable (aucun réseau).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GIT_INSTALL_RECORD,
  installPluginFromGit,
  isGitPluginSource,
  resolveGitPluginUrl,
  validateGitRef,
} from '../../src/plugins/git-plugin-installer.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function commitPlugin(repo: string, version: string, body: string): string {
  fs.writeFileSync(
    path.join(repo, 'manifest.json'),
    JSON.stringify({ id: 'demo-plugin', name: 'Demo', version, description: 'demo' }),
  );
  fs.writeFileSync(path.join(repo, 'index.js'), body);
  git(repo, 'add', 'manifest.json', 'index.js');
  git(repo, 'commit', '--quiet', '-m', `v${version}`);
  return git(repo, 'rev-parse', 'HEAD');
}

describe('installPluginFromGit', () => {
  let root: string;
  let repo: string;
  let pluginDir: string;
  let v1Commit: string;
  let v2Commit: string;

  beforeEach(() => {
    root = makeTmpDir('cb-git-plugin-');
    repo = path.join(root, 'repo');
    pluginDir = path.join(root, 'workspace', '.codebuddy', 'plugins');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '--quiet', '--initial-branch=main');
    v1Commit = commitPlugin(repo, '1.0.0', 'export default class V1 {}\n');
    git(repo, 'tag', 'v1');
    v2Commit = commitPlugin(repo, '2.0.0', 'export default class V2 {}\n');
  });

  afterEach(() => {
    removeTestDir(root);
  });

  it('installe la version du tag demandé et enregistre le commit exact', async () => {
    const result = await installPluginFromGit({ source: repo, ref: 'v1', pluginDir });

    expect(result).toMatchObject({ pluginId: 'demo-plugin', version: '1.0.0', ref: 'v1', commit: v1Commit });
    expect(result.path).toBe(path.join(pluginDir, 'demo-plugin'));
    expect(fs.readFileSync(path.join(result.path, 'index.js'), 'utf8')).toContain('class V1');
    const record = JSON.parse(fs.readFileSync(path.join(result.path, GIT_INSTALL_RECORD), 'utf8'));
    expect(record).toMatchObject({ source: repo, ref: 'v1', commit: v1Commit });
    // Pas d'historique git embarqué, pas de zone de préparation qui traîne.
    expect(fs.existsSync(path.join(result.path, '.git'))).toBe(false);
    expect(fs.readdirSync(path.dirname(pluginDir))).toEqual(['plugins']);
  });

  it.skipIf(process.platform === 'win32')('simule sous POSIX un refus Git au-delà de 260 caractères', async () => {
    let parent = path.join(root, 'chemin-long');
    while (parent.length < 234) {
      parent = path.join(parent, 'x'.repeat(Math.min(50, 235 - parent.length - 1)));
    }
    const deepPluginDir = path.join(parent, 'p');
    const runGit = async (args: string[], cwd?: string): Promise<string> => {
      if (args[0] === 'clone' && (args.at(-1)?.length ?? 0) > 260) {
        throw new Error('Git refuse ce chemin témoin de plus de 260 caractères');
      }
      return git(cwd ?? root, ...args);
    };

    const result = await installPluginFromGit({ source: repo, pluginDir: deepPluginDir, runGit });
    expect(result).toMatchObject({ pluginId: 'demo-plugin', commit: v2Commit });
    expect(fs.readFileSync(path.join(result.path, 'index.js'), 'utf8')).toContain('class V2');
    expect(fs.readdirSync(parent)).toEqual(['p']);
  });

  it('prend la branche par défaut sans --ref, et accepte un commit comme ref', async () => {
    const head = await installPluginFromGit({ source: repo, pluginDir });
    expect(head).toMatchObject({ version: '2.0.0', commit: v2Commit });
    expect(head.ref).toBeUndefined();

    const otherDir = path.join(root, 'other', 'plugins');
    const pinned = await installPluginFromGit({ source: repo, ref: v1Commit, pluginDir: otherDir });
    expect(pinned).toMatchObject({ version: '1.0.0', commit: v1Commit });
  });

  it("refuse d'écraser un plugin déjà installé et nettoie la préparation", async () => {
    await installPluginFromGit({ source: repo, ref: 'v1', pluginDir });
    await expect(installPluginFromGit({ source: repo, pluginDir })).rejects.toThrow(/already exists/);
    expect(fs.readFileSync(path.join(pluginDir, 'demo-plugin', 'index.js'), 'utf8')).toContain('class V1');
    expect(fs.readdirSync(path.dirname(pluginDir))).toEqual(['plugins']);
  });

  it('refuse une ref absente et un dépôt sans manifest.json, sans rien installer', async () => {
    await expect(installPluginFromGit({ source: repo, ref: 'v9', pluginDir })).rejects.toThrow(/Ref "v9" not found/);

    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    git(empty, 'init', '--quiet', '--initial-branch=main');
    fs.writeFileSync(path.join(empty, 'README.md'), 'x');
    git(empty, 'add', 'README.md');
    git(empty, 'commit', '--quiet', '-m', 'init');
    await expect(installPluginFromGit({ source: empty, pluginDir })).rejects.toThrow(/no manifest\.json/);

    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.readdirSync(path.dirname(pluginDir))).toEqual([]);
  });
});

describe('sources et refs git', () => {
  it('traduit owner/repo en URL GitHub et garde https/file', () => {
    expect(resolveGitPluginUrl('phuetz/demo-plugin')).toBe('https://github.com/phuetz/demo-plugin.git');
    expect(resolveGitPluginUrl('phuetz/demo-plugin.git')).toBe('https://github.com/phuetz/demo-plugin.git');
    expect(resolveGitPluginUrl('https://example.org/x.git')).toBe('https://example.org/x.git');
    expect(resolveGitPluginUrl('file:///srv/x')).toBe('file:///srv/x');
  });

  it("refuse les sources qui pourraient passer pour une option de git ou sortir d'un chemin", () => {
    expect(() => resolveGitPluginUrl('--upload-pack=touch /tmp/x')).toThrow(/Invalid plugin source/);
    expect(() => resolveGitPluginUrl('../x')).toThrow(/Invalid plugin source|Unsupported/);
    expect(() => resolveGitPluginUrl('ssh://host/x')).toThrow(/Unsupported/);
  });

  it('distingue une source git d’un identifiant de la place de marché', () => {
    expect(isGitPluginSource('owner/repo')).toBe(true);
    expect(isGitPluginSource('example')).toBe(false);
  });

  it('refuse les refs dangereuses', () => {
    for (const bad of ['--orphan', 'a..b', 'v1/', 'v1;rm', '']) {
      expect(() => validateGitRef(bad), bad).toThrow(/Invalid git ref/);
    }
    expect(() => validateGitRef('release/1.2.0')).not.toThrow();
  });
});
