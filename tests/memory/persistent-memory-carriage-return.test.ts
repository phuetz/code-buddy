/**
 * A value carrying `\r` (CRLF pasted text, a lone carriage return) was written
 * verbatim, then the reader regex `(.*)$` refused the line: the entry vanished,
 * its continuation was glued onto the PREVIOUS entry, and a store whose only
 * entry had a `\r` became unreadable for good. The archive had the same gap.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';

const DAY = 86_400_000;

describe('memory values with carriage returns survive a reload', () => {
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

  it('keeps a CRLF value and leaves its neighbour untouched', async () => {
    const a = await manager();
    await a.remember('keep', 'other value');
    await a.remember('crlf', 'line1\r\nline2');
    const b = await manager();
    expect(b.recall('crlf', 'project')).toBe('line1\r\nline2');
    expect(b.recall('keep', 'project')).toBe('other value');
  });

  it('keeps the store readable when its only value has a lone carriage return', async () => {
    const a = await manager();
    await a.remember('cr', 'one\rtwo');
    const b = await manager();
    expect(b.recall('cr', 'project')).toBe('one\rtwo');
    await expect(b.remember('next', 'still writable')).resolves.toMatchObject({ status: 'stored' });
  });

  it('can list and restore an archived value with a lone carriage return', async () => {
    const a = await manager();
    await a.remember('cr', 'one\rtwo', { category: 'context' });
    const { forgotten } = await a.applyForgetting('project', {
      now: new Date(Date.now() + 365 * DAY),
    });
    expect(forgotten.map((f) => f.key)).toContain('cr');
    expect((await a.listArchived('project')).map((e) => e.key)).toContain('cr');
    const restored = await a.restoreFromArchive('cr', 'project');
    expect(restored?.restored.value).toBe('one\rtwo');
  });
});
