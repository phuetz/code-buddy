import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCheckpointManager } from '../../src/undo/checkpoint-manager.js';

describe('checkpoint index on disk', () => {
  let root = '';
  let project = '';
  const open = () => createCheckpointManager(project, { autoCheckpoint: false });
  const create = (manager: ReturnType<typeof open>, name: string) =>
    manager.createCheckpoint({ name, operation: 'manual', files: [] });
  const names = async () => {
    const manager = open();
    await manager.waitUntilReady();
    const found = manager.getCheckpoints().map((checkpoint) => checkpoint.name);
    manager.dispose();
    return found;
  };

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'checkpoint-early-'));
    project = path.join(root, 'project');
    await fsp.mkdir(project);
    vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'home'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('keeps the history when a checkpoint is created before the index is read', async () => {
    const first = open();
    await first.waitUntilReady();
    await create(first, 'old');
    first.dispose();
    const read = fs.readJSON.bind(fs);
    vi.spyOn(fs, 'readJSON').mockImplementation((async (file: string) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return read(file);
    }) as never);
    const second = open();
    await create(second, 'new');
    await second.waitUntilReady();
    second.dispose();
    vi.restoreAllMocks();
    expect(await names()).toEqual(['old', 'new']);
  });

  it.each(['tag', 'rename', 'delete', 'diff', 'undo', 'redo'])(
    'waits for the index before %s', async (operation) => {
      const first = open();
      await first.waitUntilReady();
      const one = await create(first, 'one');
      const two = await create(first, 'two');
      first.dispose();
      const read = fs.readJSON.bind(fs);
      vi.spyOn(fs, 'readJSON').mockImplementation((async (file: string) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return read(file);
      }) as never);
      const second = open();
      if (operation === 'tag') await second.tagCheckpoint(one.id, 'kept');
      if (operation === 'rename') await second.renameCheckpoint(one.id, 'renamed');
      if (operation === 'delete') await second.deleteCheckpoint(one.id);
      if (operation === 'diff') await expect(second.getDiff(one.id, two.id)).resolves.toEqual([]);
      if (operation === 'undo') expect(await second.undo()).not.toBeNull();
      if (operation === 'redo') {
        // Nothing to redo at the end of the history, but the history must be there.
        await second.redo();
        expect(second.getCheckpoints()).toHaveLength(2);
      }
      second.dispose();
    });

  it('waits for the index before restore, so an outside edit is still a conflict', async () => {
    const file = path.join(project, 'notes.txt');
    const first = open();
    await first.waitUntilReady();
    await fsp.writeFile(file, 'one');
    const one = await first.createCheckpoint({ name: 'one', operation: 'manual', files: [file] });
    await fsp.writeFile(file, 'two');
    const two = await first.createCheckpoint({ name: 'two', operation: 'manual', files: [file] });
    first.dispose();
    await fsp.writeFile(file, 'edited outside');
    const read = fs.readJSON.bind(fs);
    vi.spyOn(fs, 'readJSON').mockImplementation((async (path_: string) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return read(path_);
    }) as never);
    const second = open();
    const result = await second.restoreCheckpoint(one, 'restore');
    expect(result.success).toBe(false);
    expect(await fsp.readFile(file, 'utf8')).toBe('edited outside');
    expect(second.getCurrentCheckpoint()?.id).toBe(two.id);
    second.dispose();
  });

  it('starts no timer once disposed', async () => {
    const manager = createCheckpointManager(project, { autoCheckpoint: true });
    manager.dispose();
    const timers = vi.spyOn(globalThis, 'setInterval');
    await manager.waitUntilReady();
    expect(timers).not.toHaveBeenCalled();
  });

  it('has no current position once the last checkpoint is deleted', async () => {
    const manager = open();
    await manager.waitUntilReady();
    const only = await create(manager, 'only');
    await manager.deleteCheckpoint(only.id);
    expect(manager.formatStatus()).not.toContain('1/0');
    expect(manager.getCurrentCheckpoint()).toBeNull();
    await create(manager, 'next');
    expect(manager.getCurrentCheckpoint()?.name).toBe('next');
    manager.dispose();
  });

  it('keeps a copy of an index that has no checkpoint list', async () => {
    const manager = open();
    await manager.waitUntilReady();
    await create(manager, 'old');
    manager.dispose();
    const [directory] = await fsp.readdir(path.join(root, 'home', 'checkpoints'));
    const folder = path.join(root, 'home', 'checkpoints', directory!);
    for (const content of ['[]', '{}', '"text"']) {
      await fsp.writeFile(path.join(folder, 'index.json'), content);
      expect(await names()).toEqual([]);
      const copies = (await fsp.readdir(folder)).filter((name) => name.startsWith('index.json.'));
      const kept = await Promise.all(copies.map((name) => fsp.readFile(path.join(folder, name), 'utf8')));
      expect(kept).toContain(content);
    }
  });
});
