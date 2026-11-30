/**
 * A plain `recall()` bumps `accessCount` / `lastAccessedAt` (forgetting-curve
 * reinforcement) and schedules a flush. The save merge then saw the entry as
 * "changed locally" and wrote the WHOLE local entry, stale value included,
 * over a newer value another process had written (CLI vs `buddy server`,
 * two fleet lanes, a hand edit of the .md). Only the access metadata changed
 * here: the newer content must survive, with the reinforcement carried over.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import fs from 'fs-extra';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';

describe('recall reinforcement never overwrites a newer value', () => {
  let tmpDir: string;
  let projectMemoryPath: string;
  let userMemoryPath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-recall-stale-'));
    projectMemoryPath = path.join(tmpDir, 'project_memory.md');
    userMemoryPath = path.join(tmpDir, 'user_memory.md');
  });

  afterEach(async () => {
    await fs.remove(tmpDir);
  });

  function manager(): PersistentMemoryManager {
    return new PersistentMemoryManager({ projectMemoryPath, userMemoryPath, autoCapture: false });
  }

  it('keeps the other process\'s update after a local recall flush', async () => {
    const seed = manager();
    await seed.initialize();
    await seed.remember('deploy-cmd', 'npm run deploy:v1', { scope: 'project' });

    const a = manager();
    await a.initialize();
    const b = manager();
    await b.initialize();

    await b.remember('deploy-cmd', 'npm run deploy:v2', { scope: 'project' });
    expect(await fs.readFile(projectMemoryPath, 'utf-8')).toContain('npm run deploy:v2');

    expect(a.recall('deploy-cmd', 'project')).toBe('npm run deploy:v1'); // stale view in A
    await a.flushAccessMetadata();

    const onDisk = await fs.readFile(projectMemoryPath, 'utf-8');
    expect(onDisk).toContain('npm run deploy:v2');
    expect(onDisk).not.toContain('npm run deploy:v1');

    const reader = manager();
    await reader.initialize();
    expect(reader.recall('deploy-cmd', 'project')).toBe('npm run deploy:v2');
  });
});
