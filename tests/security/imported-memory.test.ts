import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ByteRoverMemoryProvider } from '../../src/memory/adapters/cli-memory-adapters.js';
import { LocalMemoryProvider } from '../../src/memory/local-memory-provider.js';
import * as childTimeout from '../../src/utils/child-timeout.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('uses local memory for all ByteRover operations during a temporary refusal', async () => {
  const root = makeTmpDir('brv-import-');
  try {
    vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
    const provider = new ByteRoverMemoryProvider({ brvPath: path.join(root, 'brv'), cwd: root });
    const spawn = vi.spyOn(childTimeout, 'spawnTimed');
    const local = LocalMemoryProvider.prototype;
    const save = vi.spyOn(local, 'remember').mockResolvedValue();
    vi.spyOn(local, 'recall').mockResolvedValue('local');
    const relevant = vi.spyOn(local, 'getRelevantMemories').mockResolvedValue([]);
    vi.spyOn(local, 'getContextForPrompt').mockResolvedValue('notes');
    expect(provider.isAvailable()).toBe(true);
    fs.mkdirSync(path.join(root, 'imported-document'));
    await provider.remember('key', 'local');
    expect(save).toHaveBeenCalledWith('key', 'local', undefined);
    expect(await provider.recall('key')).toBe('local');
    await provider.getRelevantMemories('query', 2);
    expect(relevant).toHaveBeenCalledWith('query', 2);
    expect(await provider.getContextForPrompt()).toBe('notes');
    expect(provider.isAvailable()).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    fs.renameSync(path.join(root, 'imported-document'), path.join(root, 'withdrawn'));
    expect(provider.isAvailable()).toBe(true);
    spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
      queueMicrotask(() => {
        child.stdout.emit('data', 'remote');
        child.emit('close', 0);
      });
      return child as unknown as ChildProcess;
    });
    await provider.remember('key', 'resumed');
    expect(await provider.recall('key')).toBe('remote');
    expect(spawn.mock.calls.map(call => call[1])).toEqual([['curate', '--', 'key: resumed'], ['query', '--', 'key']]);
    expect(save).toHaveBeenCalledOnce();
  } finally {
    removeTestDir(root);
  }
});
