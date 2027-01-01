import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { getShellConfiguration } from '../../src/utils/shell-configuration.js';
import { shortMacSpelling, writeFixtureCommand } from './shell-write-fixture.js';
import { makeTmpDir, removeTestDir } from './tmp.js';

// Exercise Windows separator conversion on every host, keeping real local paths for I/O.
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual, sep: actual.win32.sep, default: { ...actual, sep: actual.win32.sep } };
});

it('normalizes both Windows paths in the submitted command', () => {
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
  try {
    const command = writeFixtureCommand('C:\\work dir', 'C:\\work dir\\test file.txt', 'a\\b');
    expect(command).toBe("node 'C:/work dir/write-fixture.cjs' 'C:/work dir/test file.txt' 'a\\b'");
    expect(write).toHaveBeenCalledWith(path.join('C:\\work dir', 'write-fixture.cjs'), expect.stringContaining('writeFileSync'));
  } finally {
    write.mockRestore();
  }
});

it('preserves backslashes in the file contents when normalizing Windows paths', () => {
  const workspace = makeTmpDir('shell-write-');
  try {
    fs.mkdirSync(path.join(workspace, 'sub dir'));
    const target = path.join(workspace, 'sub dir', 'test file.txt');
    const content = 'a\\b';
    const write = vi.spyOn(fs, 'writeFileSync');
    const command = writeFixtureCommand(workspace, 'sub dir\\test file.txt', content);
    expect(write).toHaveBeenCalledWith(path.join(workspace, 'write-fixture.cjs'), expect.any(String));
    expect(command).toContain("'sub dir/test file.txt'");
    write.mockRestore();
    const { executable, argsPrefix } = getShellConfiguration();
    execFileSync(executable, [...argsPrefix, command], { cwd: workspace });
    expect(fs.readFileSync(target, 'utf8')).toBe(content);
  } finally {
    vi.restoreAllMocks();
    removeTestDir(workspace);
  }
});

it('writes a macOS temporary folder by its short name only when it is the same folder', () => {
  const real = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: string) => p.replace(/^\/var\//, '/private/var/')) as never);
  try {
    expect(shortMacSpelling('/private/var/folders/x/a.txt')).toBe('/var/folders/x/a.txt');
    expect(shortMacSpelling('/private/tmp/x/a.txt')).toBe('/private/tmp/x/a.txt');
    expect(shortMacSpelling('/home/u/private/var/x/a.txt')).toBe('/home/u/private/var/x/a.txt');
    real.mockImplementation((() => { throw new Error('ENOENT'); }) as never);
    expect(shortMacSpelling('/private/var/folders/x/a.txt')).toBe('/private/var/folders/x/a.txt');
  } finally {
    real.mockRestore();
  }
});
