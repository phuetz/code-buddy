/**
 * The access-metadata merge kept another process's newer value (f16d8f94db)
 * but not its deletion: when the entry was gone from disk and only a local
 * recall had changed it, the flush wrote it back. A forgotten (or archived by
 * the dreaming pass) memory came back to life.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';


describe('a recall flush does not resurrect an entry deleted elsewhere', () => {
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

  it('keeps the deletion made by another process', async () => {
    const seed = await manager();
    await seed.remember('x', 'value x');
    await seed.remember('y', 'value y');
    const a = await manager();
    const b = await manager();
    expect(a.recall('x', 'project')).toBe('value x');
    await b.forget('x', 'project');
    await a.flushAccessMetadata();
    expect((await manager()).listMemories('project').map((m) => m.key)).toEqual(['y']);
  });

  it('still writes a genuine local update (witness)', async () => {
    const seed = await manager();
    await seed.remember('x', 'value x');
    const a = await manager();
    await a.remember('x', 'value x2');
    expect((await manager()).recall('x', 'project')).toBe('value x2');
  });
});
