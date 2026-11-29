/**
 * Chasse aux bogues 9/11 — zone integrations-divers.
 *
 * Avec `status.showUntrackedFiles=no`, `git status --porcelain` masque les fichiers non suivis :
 * `createSnapshotNow` croit l'espace propre et prend `before = HEAD`. En fin de tour,
 * `captureCommit` (`git add --all`) inclut ces fichiers ; ils sont alors comptés comme « créés
 * par le tour » et l'annulation les supprime. Ce test affirme le comportement CORRECT.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GhostSnapshotManager, resetGhostSnapshotManager } from '../../src/checkpoints/ghost-snapshot.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const roots: string[] = [];

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function fixture(): string {
  const root = realpathSync(makeTmpDir('chasse-ghost-untracked-'));
  roots.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(root, 'a.txt'), 'v1\n');
  git(root, 'add', 'a.txt');
  git(root, 'commit', '-q', '-m', 'base');
  return root;
}

beforeEach(() => { resetGhostSnapshotManager(); });
afterEach(() => {
  resetGhostSnapshotManager();
  for (const root of roots.splice(0)) removeTestDir(root);
});

describe('Ghost snapshot clean check and status.showUntrackedFiles=no', () => {
  it('undoing a turn keeps an untracked file that existed before the turn', async () => {
    const root = fixture();
    git(root, 'config', 'status.showUntrackedFiles', 'no');
    writeFileSync(path.join(root, 'notes.txt'), 'notes de l’utilisateur\n');
    // Précondition : la config masque bien le fichier non suivi.
    expect(git(root, 'status', '--porcelain')).toBe('');

    const manager = new GhostSnapshotManager(root);
    const snapshot = await manager.createSnapshot('t', { sessionId: 's1' });
    expect(snapshot).not.toBeNull();

    // Le tour ne modifie que a.txt.
    writeFileSync(path.join(root, 'a.txt'), 'v2\n');
    const turn = await manager.completeTurn(snapshot!.id);
    expect(turn).not.toBeNull();
    expect.soft(turn!.files, 'fichiers attribués au tour').toEqual(['a.txt']);

    const result = await manager.undoSessionTurn('s1');
    expect(result.ok).toBe(true);
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('v1\n');
    expect(existsSync(path.join(root, 'notes.txt')), 'notes.txt antérieur au tour doit rester').toBe(true);
  });
});
