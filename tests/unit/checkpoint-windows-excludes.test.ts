import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCheckpointManager } from '../../src/undo/checkpoint-manager.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

type Internals = { isExcluded(p: string): boolean; pathSeparator: string };

describe('checkpoint exclusions and path separators', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => removeTestDir(dir)));
  });

  async function make(separator: string) {
    const workspace = makeTmpDir('checkpoint-sep-');
    dirs.push(workspace);
    const manager = createCheckpointManager(workspace, { autoCheckpoint: false });
    await manager.waitUntilReady();
    const internals = manager as unknown as Internals;
    internals.pathSeparator = separator;
    return { workspace, manager, internals };
  }

  it('excludes Windows-style relative paths', async () => {
    const { internals } = await make('\\');
    for (const p of ['.git\\HEAD', 'node_modules\\pkg\\index.js', 'dist\\a\\b.js']) {
      expect(internals.isExcluded(p), p).toBe(true);
    }
    expect(internals.isExcluded('src\\index.js')).toBe(false);
  });

  it('keeps a backslash as a file name character on POSIX', async () => {
    const { internals } = await make('/');
    expect(internals.isExcluded('node_modules\\notes.txt')).toBe(false);
    expect(internals.isExcluded('node_modules/notes.txt')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('snapshots a POSIX file whose name holds a backslash', async () => {
    const { workspace, manager } = await make(path.sep);
    mkdirSync(path.join(workspace, 'node_modules'));
    writeFileSync(path.join(workspace, 'node_modules', 'x.js'), 'x');
    writeFileSync(path.join(workspace, 'node_modules\\kept.txt'), 'kept');
    const checkpoint = await manager.createCheckpoint({ operation: 'manual' });
    expect(checkpoint.files.map((f) => f.relativePath)).toEqual(['node_modules\\kept.txt']);
  });
});
