/**
 * On Windows a file can answer to a second, abbreviated name. The protections
 * must see the real one. First with a simulated volume, everywhere; then on the
 * real disk when it gives such names.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalViaExistingAncestor, rootForms } from '../../src/security/protected-project-paths.js';
import { isProjectConfigTrusted, revokeProjectTrust, trustProject } from '../../src/security/project-trust.js';
import { checkSecretFileAccess, scanTrackedNames } from '../../src/security/secret-files.js';
import { TrustFolderManager } from '../../src/security/trust-folders.js';
import { workspaceFileRefusal } from '../../src/security/workspace-file-policy.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

const isolate = (root: string) => new WorkspaceIsolation({ workspaceRoot: root, logBlockedAccess: false });

describe('second name of a protected entry, simulated', () => {
  let root: string;
  /** Second name on the disk of the test, and the entry it stands for. */
  const names = { 'AUTRE~1': '.git', 'REGLAG~1': '.codebuddy', 'CLES~1': '.env', 'PROJET~1': 'projet-long' };
  beforeEach(() => {
    root = makeTmpDir('nom-');
    fs.mkdirSync(path.join(root, 'AUTRE~1'));
    fs.mkdirSync(path.join(root, 'REGLAG~1'));
    fs.writeFileSync(path.join(root, 'CLES~1'), 'x');
    const native = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((target: string) =>
      Object.entries(names).reduce((value, [second, real]) => value.replace(second, real), native(target))) as never);
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await removeTmpDirAsync(root); });

  it('protects the project files behind their second name', () => {
    const isolation = isolate(root);
    expect(isolation.validatePath(path.join(root, 'AUTRE~1', 'config'), 'test', 'write').valid).toBe(false);
    expect(isolation.validatePath(path.join(root, 'REGLAG~1', 'hooks.json'), 'test', 'write').valid).toBe(false);
    expect(isolation.validatePath(path.join(root, 'REGLAG~1', 'memoire.md'), 'test', 'write').valid).toBe(true);
    expect(isolation.validatePath(path.join(root, 'CLES~1'), 'test', 'read').reason).toBe('secret_file');
    expect(isolation.validatePath(path.join(root, 'neuf.txt'), 'test', 'write').valid).toBe(true);
  });

  it('protects the project files when the workspace itself has a second name', () => {
    const project = path.join(root, 'PROJET~1');
    fs.mkdirSync(path.join(project, 'AUTRE~1'), { recursive: true });
    expect(workspaceFileRefusal(path.join('AUTRE~1', 'config'), 'write', project)).toContain('Refusé');
    expect(workspaceFileRefusal('neuf.txt', 'write', project)).toBeNull();
  });

  it('writes in the current directory opened under its second name', () => {
    const project = path.join(root, 'PROJET~1');
    fs.mkdirSync(project);
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const manager = new TrustFolderManager();
    manager.setEnforcement(true);
    expect(manager.isTrusted(path.join(project, 'neuf.txt'))).toBe(true);
    expect(manager.isTrusted(path.join(root, 'neuf.txt'))).toBe(false);
    expect(manager.isTrusted(path.join(root, 'PROJET~1-voisin', 'neuf.txt'))).toBe(false);
  });

  it('does not open a whole disk when the current directory is its root', () => {
    vi.spyOn(process, 'cwd').mockReturnValue(path.parse(root).root);
    const manager = new TrustFolderManager();
    manager.setEnforcement(true);
    expect(manager.isTrusted(path.join(root, 'neuf.txt'))).toBe(false);
  });

  it('does not open a whole disk either when its root was explicitly recorded', () => {
    const disk = path.parse(root).root;
    const manager = new TrustFolderManager();
    // Bypasses the refusal of trustFolder, as an older or hand-edited record would.
    (manager as unknown as { trustedFolders: Set<string> }).trustedFolders.add(disk);
    expect(manager.isExplicitlyTrusted(root)).toBe(false);
    expect(manager.isExplicitlyTrusted(disk)).toBe(true);
  });

  it('grants, then forgets, a folder given under its second name', () => {
    const project = path.join(root, 'PROJET~1');
    fs.mkdirSync(project);
    vi.spyOn(process, 'cwd').mockReturnValue(path.join(root, 'REGLAG~1'));
    const manager = new TrustFolderManager();
    manager.setEnforcement(true);
    expect(manager.isTrusted(path.join(project, 'neuf.txt'))).toBe(false);
    expect(manager.trustFolder(project)).toBe(true);
    expect(manager.isTrusted(path.join(project, 'neuf.txt'))).toBe(true);
    expect(manager.untrustFolder(project)).toBe(true);
    expect(manager.isTrusted(path.join(project, 'neuf.txt'))).toBe(false);
  });

  it('refuses to replace a credential store reached by the second name of its directory', () => {
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    // The file name is enough to classify it: the directory must still be resolved.
    expect(checkSecretFileAccess(path.join(root, 'REGLAG~1', 'codex-auth.json'), 'write').secret).toBe(true);
    expect(checkSecretFileAccess(path.join(root, 'AUTRE~1', 'codex-auth.json'), 'write').secret).toBe(false);
  });

  it('recognizes private files when the home directory has a second name', () => {
    fs.mkdirSync(path.join(root, 'PROJET~1'));
    vi.stubEnv('HOME', path.join(root, 'PROJET~1'));
    vi.stubEnv('USERPROFILE', path.join(root, 'PROJET~1'));
    const real = path.join(root, 'projet-long');
    expect(checkSecretFileAccess(path.join(real, '.docker', 'config.json'), 'read').secret).toBe(true);
    expect(checkSecretFileAccess(path.join(real, '.docker', 'autre.json'), 'read').secret).toBe(false);
  });

  it('judges the tracked names of a worktree given under its second name', () => {
    const project = path.join(root, 'PROJET~1');
    fs.mkdirSync(project);
    vi.stubEnv('HOME', path.join(root, 'projet-long', 'profil'));
    vi.stubEnv('USERPROFILE', path.join(root, 'projet-long', 'profil'));
    expect(scanTrackedNames(project, isSecret => isSecret('profil/.ssh/lisezmoi.md'))).toBe(true);
    expect(scanTrackedNames(project, isSecret => isSecret('profil/.docker/config.json'))).toBe(true);
    expect(scanTrackedNames(project, isSecret => isSecret('profil/lisezmoi.md'))).toBe(false);
  });

  it('does not open a scope on a protected directory given under its second name', async () => {
    const alias = path.join(root, 'BLOQUE~1');
    fs.mkdirSync(alias);
    const secret = path.join(os.homedir(), '.ssh'); // The home of the tests, isolated.
    fs.mkdirSync(secret, { recursive: true });
    const native = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((target: string) =>
      target === alias ? secret : native(target)) as never);
    const isolation = isolate(root);
    await expect(isolation.withWorkspaceRootAsync(alias, async () => 'ouvert')).rejects.toThrow(/protected/);
    await expect(isolation.withWorkspaceRootAsync(root, async () => 'ouvert')).resolves.toBe('ouvert');
  });

  it('replaces and revokes by its real name a folder recorded under a second one', () => {
    const home = path.join(root, 'profil');
    const project = path.join(root, 'PROJET~1');
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    fs.mkdirSync(project);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', undefined);
    const recorded = path.join(home, '.codebuddy', 'trusted-projects.json');
    const real = path.join(root, 'projet-long');
    const other = path.join(root, 'autre-projet');
    const folders = () => JSON.parse(fs.readFileSync(recorded, 'utf8')).folders as string[];
    fs.writeFileSync(recorded, JSON.stringify({ folders: [project, other] }));
    // Resolving a stored entry must never open a folder, only close it.
    expect(isProjectConfigTrusted(real)).toBe(false);
    expect(trustProject(real).ok).toBe(true);
    expect(folders()).toEqual([other, real]);
    fs.writeFileSync(recorded, JSON.stringify({ folders: [project, other] }));
    expect(revokeProjectTrust(real)).toBe(true);
    expect(folders()).toEqual([other]);
    expect(revokeProjectTrust(real)).toBe(false);
  });

  it('keeps the JavaScript answer on a volume where the native call fails', () => {
    const expected = path.join(fs.realpathSync(root), 'neuf.txt');
    const native = vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => { throw new Error('volume'); });
    expect(canonicalViaExistingAncestor(path.join(root, 'neuf.txt'))).toBe(expected);
    expect(native).toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== 'win32')('second name on a real Windows disk', () => {
  const dirs: string[] = [];
  afterEach(async () => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) await removeTmpDirAsync(dir); });
  const second = (target: string): string => execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:CB_CIBLE).ShortPath'],
    { encoding: 'utf8', env: { ...process.env, CB_CIBLE: target }, windowsHide: true },
  ).trim();

  it('protects .git and opens the workspace under either name', (context) => {
    const candidates = [os.tmpdir(), process.env.CODEBUDDY_TEST_HOST_PARENT ?? repoScratchRoot(process.cwd())];
    for (const base of candidates) {
      const root = makeTmpDir('dossier-au-nom-long-', base);
      dirs.push(root);
      fs.mkdirSync(path.join(root, '.git'));
      const short = second(path.join(root, '.git'));
      if (!short || path.basename(short) === '.git') continue;
      const isolation = isolate(root);
      expect(isolation.validatePath(path.join(root, path.basename(short), 'config'), 'test', 'write').valid).toBe(false);
      const alias = path.dirname(short);
      expect(rootForms(alias)).toContain(fs.realpathSync.native(root));
      expect(isolate(alias).validatePath(path.join(root, 'neuf.txt'), 'test', 'write').valid).toBe(true);
      return;
    }
    context.skip('No distinct 8.3 name for .git on this volume');
  });

  it('protects the real .git directory through a short-looking junction', () => {
    const project = makeTmpDir('junction-');
    dirs.push(project);
    fs.mkdirSync(path.join(project, '.git'));
    fs.symlinkSync(path.join(project, '.git'), path.join(project, 'DEPOT~1'), 'junction');
    const isolation = isolate(project);
    const write = (name: string) => isolation.validatePath(path.join(project, name, 'config'), 'test', 'write');
    expect(write('DEPOT~1').valid).toBe(false);
    fs.mkdirSync(path.join(project, 'DEPOT~2'));
    expect(write('DEPOT~2').valid).toBe(true);
  });

  it('writes in the current directory whatever its letter case or name', () => {
    const project = makeTmpDir('Dossier-Au-Nom-Long-', os.tmpdir());
    dirs.push(project);
    const manager = new TrustFolderManager();
    manager.setEnforcement(true);
    for (const cwd of [project, project.toLowerCase(), second(project), fs.realpathSync.native(project)]) {
      const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      expect(manager.isTrusted(path.join(cwd, 'neuf.txt')), cwd).toBe(true);
      expect(manager.isTrusted(path.join(project, 'neuf.txt')), cwd).toBe(true);
      expect(manager.isTrusted(path.join(path.dirname(project), 'neuf.txt')), cwd).toBe(false);
      spy.mockRestore();
    }
  });

  it('keeps, and can revoke, a trust decision recorded under the abbreviated name', (context) => {
    const home = makeTmpDir('profil-');
    dirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', undefined);
    const project = makeTmpDir('dossier-au-nom-long-', os.tmpdir());
    dirs.push(project);
    const short = second(project);
    if (!short || fs.realpathSync(short) === fs.realpathSync.native(short)) return context.skip('No distinct short spelling from realpathSync on this volume');
    fs.mkdirSync(path.join(home, '.codebuddy'));
    const recorded = path.join(home, '.codebuddy', 'trusted-projects.json');
    fs.writeFileSync(recorded, JSON.stringify({ folders: [fs.realpathSync(short)] }));
    expect(isProjectConfigTrusted(short)).toBe(true);
    expect(isProjectConfigTrusted(path.join(short, 'pas-encore-cree'))).toBe(true);
    // Trusting it again replaces the former spelling instead of adding a second entry.
    expect(trustProject(short).ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(recorded, 'utf8')).folders).toEqual([fs.realpathSync.native(short)]);
    expect(revokeProjectTrust(project)).toBe(true);
    expect(isProjectConfigTrusted(short)).toBe(false);
    fs.writeFileSync(recorded, JSON.stringify({ folders: [fs.realpathSync(short)] }));
    expect(revokeProjectTrust(short)).toBe(true);
    expect(isProjectConfigTrusted(short)).toBe(false);
    expect(trustProject(short)).toEqual({ ok: true, folder: fs.realpathSync.native(short) });
    expect(isProjectConfigTrusted(project)).toBe(true);
  });
});
