/**
 * `restoreFromArchive` removed the archive line by the index computed when it
 * parsed the archive. Two restores in flight shift the lines under each
 * other: the second removal deleted an entry that was never restored (lost
 * for good) and left the restored one in the archive.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';

const DAY = 86_400_000;

describe('concurrent archive restores remove their own lines', () => {
  let dir: string;
  const cfg = () => ({
    projectMemoryPath: path.join(dir, 'CODEBUDDY_MEMORY.md'),
    userMemoryPath: path.join(dir, 'memory.md'),
    autoCapture: false,
  });
  async function manager(): Promise<PersistentMemoryManager> {
    const m = new PersistentMemoryManager(cfg());
    await m.initialize();
    return m;
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-mem-chasse-'));
  });

  afterEach(async () => {
    await fs.remove(dir);
  });

  it('keeps the unrestored entry archived', async () => {
    const m = await manager();
    for (const key of ['a', 'b', 'c'])
      await m.remember(key, `value ${key}`, { category: 'context' });
    const { forgotten } = await m.applyForgetting('project', {
      now: new Date(Date.now() + 365 * DAY),
    });
    expect(forgotten.map((f) => f.key).sort()).toEqual(['a', 'b', 'c']);

    await Promise.all([m.restoreFromArchive('a', 'project'), m.restoreFromArchive('b', 'project')]);

    expect(
      m
        .listMemories('project')
        .map((x) => x.key)
        .sort()
    ).toEqual(['a', 'b']);
    expect((await m.listArchived('project')).map((e) => e.key)).toEqual(['c']);
  });
});
