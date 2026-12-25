/**
 * The canonical line is `- **key**: value` and the reader matches the key
 * with `[^*]+`. A key holding `*` (or a line break) was accepted, then read
 * back as a "hand-written bullet" under a generated `note-…` key: the entry
 * the caller stored was silently gone. Such keys are refused at write time.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';


describe('memory keys that would break the markdown line are refused', () => {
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

  it.each(['glob *.ts', 'two\nlines', 'cr\rkey'])(
    'refuses %j instead of storing it under another key',
    async (key) => {
      const a = await manager();
      await expect(a.remember(key, 'use eslint')).rejects.toThrow(/key/i);
      const b = await manager();
      expect(b.listMemories('project').map((m) => m.key)).toEqual([]);
    }
  );

  it('still stores an ordinary key (witness)', async () => {
    const a = await manager();
    await a.remember('glob-ts', 'use eslint');
    expect((await manager()).recall('glob-ts', 'project')).toBe('use eslint');
  });
});
