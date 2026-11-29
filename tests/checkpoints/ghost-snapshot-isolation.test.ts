import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { GhostSnapshotManager } from '../../src/checkpoints/ghost-snapshot.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const roots: string[] = [];
function fixture(commit = true): string {
  const root = makeTmpDir('ghost-isolation-');
  roots.push(root);
  git(root, 'init');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  if (commit) {
    writeFileSync(path.join(root, 'tracked.txt'), 'base\n');
    git(root, 'add', 'tracked.txt');
    git(root, 'commit', '-m', 'base');
  }
  return root;
}
function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function state(root: string) {
  return {
    head: git(root, 'rev-parse', 'HEAD'),
    status: git(root, 'status', '--porcelain'),
    index: readFileSync(path.join(root, '.git', 'index')).toString('hex'),
  };
}
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) removeTestDir(root); });

describe('Ghost snapshots preserve the user Git state', () => {
  it('captures staged, unstaged and untracked files without changing HEAD or one index byte', async () => {
    const root = fixture();
    writeFileSync(path.join(root, 'tracked.txt'), 'staged\n');
    git(root, 'add', 'tracked.txt');
    writeFileSync(path.join(root, 'tracked.txt'), 'working\n');
    writeFileSync(path.join(root, 'untracked.txt'), 'new\n');
    const before = state(root);
    const snapshot = await new GhostSnapshotManager(root).createSnapshot('dirty');
    expect(snapshot).not.toBeNull();
    expect(state(root)).toEqual(before);
    expect(git(root, 'show', `${snapshot!.commitHash}:tracked.txt`)).toBe('working\n');
    expect(git(root, 'show', `${snapshot!.commitHash}:untracked.txt`)).toBe('new\n');
  });

  it('works before the first commit, keeping the unborn HEAD and absent index', async () => {
    const root = fixture(false);
    writeFileSync(path.join(root, 'first.txt'), 'first\n');
    const head = readFileSync(path.join(root, '.git', 'HEAD'), 'utf8');
    const snapshot = await new GhostSnapshotManager(root).createSnapshot();
    expect(snapshot).not.toBeNull();
    expect(readFileSync(path.join(root, '.git', 'HEAD'), 'utf8')).toBe(head);
    expect(() => readFileSync(path.join(root, '.git', 'index'))).toThrow();
    expect(git(root, 'show', `${snapshot!.commitHash}:first.txt`)).toBe('first\n');
  });

  it('keeps HEAD and index intact even when the snapshot ref cannot be written', async () => {
    const root = fixture();
    writeFileSync(path.join(root, 'tracked.txt'), 'working\n');
    // A ref file blocks the namespace below it; failure happens after tree/commit creation.
    mkdirSync(path.join(root, '.git', 'refs', 'codebuddy'), { recursive: true });
    writeFileSync(path.join(root, '.git', 'refs', 'codebuddy', 'ghost'), git(root, 'rev-parse', 'HEAD'));
    const before = state(root);
    expect(await new GhostSnapshotManager(root).createSnapshot()).toBeNull();
    expect(state(root)).toEqual(before);
  });

  it('uses independent indexes and unique refs for concurrent managers', async () => {
    const root = fixture();
    writeFileSync(path.join(root, 'tracked.txt'), 'working\n');
    const before = state(root);
    const snapshots = await Promise.all(Array.from({ length: 3 }, () => new GhostSnapshotManager(root).createSnapshot()));
    expect(snapshots.every(Boolean)).toBe(true);
    expect(new Set(snapshots.map(s => s!.id)).size).toBe(3);
    expect(state(root)).toEqual(before);
  });

  it('initializes a shared manager once for concurrent first captures', async () => {
    const root = fixture();
    const manager = new GhostSnapshotManager(root);
    const snapshots = await Promise.all([manager.createSnapshot('one'), manager.createSnapshot('two')]);
    expect(snapshots.every(Boolean)).toBe(true);
    expect(manager.listSnapshots()).toHaveLength(2);
    expect(new Set(snapshots.map(snapshot => snapshot!.turn)).size).toBe(2);
  });

  it('restores file content without staging it or moving HEAD', async () => {
    const root = fixture();
    writeFileSync(path.join(root, 'tracked.txt'), 'snapshot content\n');
    const manager = new GhostSnapshotManager(root);
    const snapshot = await manager.createSnapshot();
    expect(snapshot).not.toBeNull();
    const head = git(root, 'rev-parse', 'HEAD');
    const index = readFileSync(path.join(root, '.git', 'index'));
    writeFileSync(path.join(root, 'tracked.txt'), 'later edit\n');
    expect(await manager.restoreSnapshot(snapshot!.id)).toBe(true);
    expect(readFileSync(path.join(root, 'tracked.txt'), 'utf8')).toBe('snapshot content\n');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(path.join(root, '.git', 'index'))).toEqual(index);
  });
});
