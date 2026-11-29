/**
 * Essai réel du 21/11, point 8 (Cowork : 280 s contre 64 s par HTTP). Le dossier de travail
 * par défaut de Cowork (`~/.config/Electron/default_working_dir`) était dans un dépôt Git qui
 * englobait le HOME : l'instantané d'avant tour faisait `git add --all` sur tout ce dépôt, sur le
 * chemin du premier jeton, jusqu'au délai de 240 s (setupMs 243 639), et écrivait des Go d'objets.
 * Même cas chez un utilisateur dont le HOME est un dépôt de dotfiles.
 *
 * Contrat : quand la racine du dépôt est le HOME ou l'un de ses ancêtres, pas d'instantané et aucun
 * objet écrit ; un projet qui a son propre dépôt sous le HOME garde ses instantanés.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GhostSnapshotManager } from '../../src/checkpoints/ghost-snapshot.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const roots: string[] = [];
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function repo(root: string): void {
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
}
function objectCount(root: string): string {
  return git(root, 'count-objects');
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) removeTestDir(root);
});

describe('Ghost snapshots skip a repository that contains the HOME', () => {
  it('takes no snapshot and writes no object when the repository root is an ancestor of HOME', async () => {
    const root = makeTmpDir('ghost-home-ancestor-');
    roots.push(root);
    repo(root);
    const home = path.join(root, 'qa', 'home');
    const workspace = path.join(home, '.config', 'Electron', 'default_working_dir');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(root, 'qa', 'big.log'), 'x'.repeat(4096));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const before = objectCount(root);

    const snapshot = await new GhostSnapshotManager(workspace).createSnapshot('turn', { sessionId: 's1' });
    console.log(`ASSERT ghost-home-ancestor snapshot=${JSON.stringify(snapshot)} objectsBefore=${JSON.stringify(before)} objectsAfter=${JSON.stringify(objectCount(root))}`);
    expect(snapshot).toBeNull();
    expect(objectCount(root)).toBe(before);
  });

  it('takes no snapshot when the repository root is the HOME itself (dotfiles)', async () => {
    const home = makeTmpDir('ghost-home-dotfiles-');
    roots.push(home);
    repo(home);
    const workspace = path.join(home, 'Documents');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(path.join(home, '.bashrc'), 'export A=1\n');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    expect(await new GhostSnapshotManager(workspace).createSnapshot('turn')).toBeNull();
  });

  it('keeps snapshots for a project that has its own repository under the HOME', async () => {
    const home = makeTmpDir('ghost-home-project-');
    roots.push(home);
    const project = path.join(home, 'src', 'app');
    mkdirSync(project, { recursive: true });
    repo(project);
    writeFileSync(path.join(project, 'a.txt'), 'a\n');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    const snapshot = await new GhostSnapshotManager(project).createSnapshot('turn');
    expect(snapshot).not.toBeNull();
    expect(git(project, 'show', `${snapshot!.commitHash}:a.txt`)).toBe('a\n');
  });
});
