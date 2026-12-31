import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveBuddyMemoryBin } from '../../src/memory/buddy-memory-client.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('resolveBuddyMemoryBin with Cargo outputs', () => {
  let target: string;
  beforeEach(() => {
    target = makeTmpDir('buddy-memory-target-');
    vi.stubEnv('CODEBUDDY_BUDDY_MEMORY_BIN', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTestDir(target);
  });

  function binary(profile: string, name: string, mode = 0o755): string {
    const dir = join(target, profile);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, 'fixture', { mode });
    return file;
  }

  it('returns buddy-memory.exe only on Windows when it is the sole output', () => {
    const exe = binary('release', 'buddy-memory.exe');
    expect(resolveBuddyMemoryBin([target])).toBe(process.platform === 'win32' ? exe : null);
  });

  it('prefers the native name when release contains both binaries', () => {
    const plain = binary('release', 'buddy-memory');
    const exe = binary('release', 'buddy-memory.exe');
    expect(resolveBuddyMemoryBin([target])).toBe(process.platform === 'win32' ? exe : plain);
  });

  it.skipIf(process.platform === 'win32')('skips a non-executable release binary and selects debug', () => {
    binary('release', 'buddy-memory', 0o644);
    const debug = binary('debug', 'buddy-memory');
    expect(resolveBuddyMemoryBin([target])).toBe(debug);
  });

  it('skips a directory with the native binary name', () => {
    const name = process.platform === 'win32' ? 'buddy-memory.exe' : 'buddy-memory';
    mkdirSync(join(target, 'release', name), { recursive: true });
    const debug = binary('debug', name);
    expect(resolveBuddyMemoryBin([target])).toBe(debug);
  });
});
