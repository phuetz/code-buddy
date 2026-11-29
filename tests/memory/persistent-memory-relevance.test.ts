/**
 * `getRelevantMemories` returned (and reinforced) unrelated memories: a query
 * with a trailing space split into an empty word that every text "includes",
 * and the access-count boost alone kept a non-matching entry above zero, so a
 * memory recalled once came back for every query and never faded.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';


describe('relevant memories only match the query', () => {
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

  it('ignores empty words of a padded query', async () => {
    const m = await manager();
    await m.remember('alpha', 'first');
    await m.remember('beta', 'second');
    expect(m.getRelevantMemories('alpha ').map((x) => x.key)).toEqual(['alpha']);
    expect(m.getRelevantMemories('').map((x) => x.key)).toEqual([]);
  });

  it('does not return a recalled memory for an unrelated query', async () => {
    const m = await manager();
    await m.remember('db', 'postgres');
    await m.remember('ui', 'react');
    m.recall('db', 'project');
    expect(m.getRelevantMemories('css theme')).toEqual([]);
    // The boost still ranks among real matches.
    await m.remember('db-backup', 'nightly');
    expect(m.getRelevantMemories('db')[0]?.key).toBe('db');
  });
});
