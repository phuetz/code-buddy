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

it('undo and redo preserve actual bytes even when Git would normalize the working tree', async () => {
  const root = fixture();
  git(root, 'config', 'core.autocrlf', 'true');
  writeFileSync(path.join(root, '.gitattributes'), '*.txt text eol=crlf ident filter=fixture\n');
  git(root, 'config', 'filter.fixture.clean', 'git version');
  git(root, 'config', 'filter.fixture.smudge', 'git version');
  const file = path.join(root, 'tracked.txt');
  const before = Buffer.from('one\n$Id$\r\n');
  const after = Buffer.from('one\r\n$Id$\n');
  writeFileSync(file, before);
  const manager = new GhostSnapshotManager(root);
  const snap = await manager.createSnapshot('bytes', { sessionId: 'bytes' });
  await manager.completeTurn(snap!.id);
  const change = await manager.createSnapshot('change', { sessionId: 'bytes' });
  writeFileSync(file, after);
  await manager.completeTurn(change!.id);
  await manager.undoSessionTurn('bytes');
  expect(readFileSync(file)).toEqual(before);
  await manager.redoSessionTurn('bytes');
  expect(readFileSync(file)).toEqual(after);
});

it('refreshes HEAD and info/exclude for each snapshot with one metadata query', async () => {
  const root = fixture();
  const manager = new GhostSnapshotManager(root);
  await manager.initialize();
  const commands = vi.spyOn(manager as unknown as { git(args: string[]): Promise<string> }, 'git');
  const first = await manager.createSnapshot();
  expect(first).not.toBeNull();
  const exclude = path.join(root, '.git', 'info', 'exclude');
  writeFileSync(exclude, 'ephemeral.txt\n');
  writeFileSync(path.join(root, 'ephemeral.txt'), 'ignored');
  writeFileSync(path.join(root, 'tracked.txt'), 'new HEAD\n');
  git(root, 'commit', '-am', 'change');
  const second = await manager.createSnapshot();
  expect(git(root, 'rev-parse', second!.commitHash + '^')).toBe(git(root, 'rev-parse', 'HEAD'));
  expect(git(root, 'ls-tree', '-r', '--name-only', second!.commitHash)).toBe('tracked.txt\n');
  writeFileSync(exclude, '');
  const third = await manager.createSnapshot();
  expect(git(root, 'ls-tree', '-r', '--name-only', third!.commitHash)).toContain('ephemeral.txt');
  expect(commands.mock.calls.filter(([args]) => args[0] === 'rev-parse')).toHaveLength(3);
});

it.each([true, false])('undo and redo file/directory changes (file first = %s)', async fileFirst => {
  const root = fixture();
  const file = path.join(root, 'morph');
  const nested = path.join(file, 'nested', 'a.txt');
  const other = path.join(file, 'b.txt');
  function create(asFile: boolean) {
    if (asFile) writeFileSync(file, 'single\n');
    else {
      mkdirSync(path.dirname(nested), { recursive: true });
      writeFileSync(nested, 'inside\r\n');
      writeFileSync(other, 'second');
    }
  }
  function check(asFile: boolean) {
    if (asFile) expect(readFileSync(file, 'utf8')).toBe('single\n');
    else {
      expect(readFileSync(nested, 'utf8')).toBe('inside\r\n');
      expect(readFileSync(other, 'utf8')).toBe('second');
    }
  }
  create(fileFirst);
  const manager = new GhostSnapshotManager(root);
  const snap = await manager.createSnapshot('morph', { sessionId: 's' });
  const { renameSync } = await import('node:fs');
  renameSync(file, path.join(root, '.git', 'original'));
  create(!fileFirst);
  await manager.completeTurn(snap!.id);
  expect(await manager.undoSessionTurn('s')).toMatchObject({ ok: true, turn: { state: 'undone' } });
  check(fileFirst);
  expect(await manager.redoSessionTurn('s')).toMatchObject({ ok: true, turn: { state: 'applied' } });
  check(!fileFirst);
});

it('rolls back earlier writes when an ignored child prevents replacing a directory', async () => {
  const root = fixture();
  const dir = path.join(root, 'morph');
  const first = path.join(root, 'a.txt');
  const hidden = path.join(dir, 'keep.local');
  const visible = path.join(dir, 'normal');
  writeFileSync(path.join(root, '.git', 'info', 'exclude'), '*.local\n');
  writeFileSync(first, 'before');
  writeFileSync(dir, 'old');
  const manager = new GhostSnapshotManager(root);
  const snap = await manager.createSnapshot('blocked', { sessionId: 's' });
  const { renameSync } = await import('node:fs');
  renameSync(dir, path.join(root, '.git', 'original'));
  mkdirSync(dir);
  writeFileSync(first, 'after');
  writeFileSync(hidden, 'private');
  writeFileSync(visible, 'keep');
  await manager.completeTurn(snap!.id);
  expect(await manager.undoSessionTurn('s')).toMatchObject({ ok: false });
  expect(readFileSync(first, 'utf8')).toBe('after');
  expect(readFileSync(hidden, 'utf8')).toBe('private');
  expect(readFileSync(visible, 'utf8')).toBe('keep');
  expect(manager.getSessionTimeline('s').undoTarget?.state).toBe('applied');
  renameSync(hidden, path.join(root, '.git', 'private'));
  expect(await manager.undoSessionTurn('s')).toMatchObject({ ok: true });
});

it('restoreSnapshot bypasses checkout conversions on a raw snapshot', async () => {
  const root = fixture();
  git(root, 'config', 'core.autocrlf', 'true');
  const file = path.join(root, 'tracked.txt');
  const bytes = Buffer.from('one\ntwo\n');
  writeFileSync(file, bytes);
  const manager = new GhostSnapshotManager(root);
  const snap = await manager.createSnapshot();
  writeFileSync(file, 'changed\r\n');
  expect(await manager.restoreSnapshot(snap!.id)).toBe(true);
  expect(readFileSync(file)).toEqual(bytes);
});
