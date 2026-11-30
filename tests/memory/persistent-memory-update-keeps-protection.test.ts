/**
 * Updating a memory with `remember(key, newValue)` and no options reset its
 * category to the `context` default and dropped its tags. A `preferences` or
 * `pinned` entry, which the forgetting pass never deletes, thus became
 * forgettable after an ordinary update. Explicit options still win.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';

const DAY = 86_400_000;

describe('a plain update keeps the category and tags of the entry', () => {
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

  it('keeps preferences/pinned across an update without options', async () => {
    const a = await manager();
    await a.remember('pin', 'v1', { category: 'preferences', tags: ['pinned'] });
    await a.remember('pin', 'v2');
    const entry = (await manager()).listMemories('project').find((x) => x.key === 'pin');
    expect(entry?.value).toBe('v2');
    expect(entry?.category).toBe('preferences');
    expect(entry?.tags).toContain('pinned');
    const { forgotten } = await a.applyForgetting('project', {
      now: new Date(Date.now() + 365 * DAY),
    });
    expect(forgotten.map((f) => f.key)).not.toContain('pin');
  });

  it('still applies an explicit category and tags (witness)', async () => {
    const a = await manager();
    await a.remember('k', 'v1', { category: 'preferences', tags: ['pinned'] });
    await a.remember('k', 'v2', { category: 'decisions', tags: ['x'] });
    const entry = a.listMemories('project').find((x) => x.key === 'k');
    expect(entry?.category).toBe('decisions');
    expect(entry?.tags).toEqual(['x']);
  });
});
