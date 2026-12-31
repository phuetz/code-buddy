import { directoryLink } from '../setup/platform-fixtures.js';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import fg from '../../src/utils/safe-fast-glob.js';

const nested = '{'.repeat(1500) + 'a,b' + '}'.repeat(1500);
let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('fast-glob : borner les motifs avant le parsing récursif', () => {
  it.each(['glob', 'async', 'sync', 'globSync'] as const)(
    'refuse le motif imbriqué sur %s', (method) => {
      expect(() => fg[method](nested)).toThrow('Glob pattern too complex');
    }
  );

  it('refuse aussi les motifs négatifs et ignore, avant de lire le disque', () => {
    expect(() => fg('!' + nested)).toThrow('Glob pattern too complex');
    expect(() => fg('**/*', { ignore: [nested] })).toThrow('Glob pattern too complex');
    expect(() => fg.sync('**/*', { ignore: [nested] })).toThrow('Glob pattern too complex');
  });

  it('borne longueur, nombre de motifs et groupes parenthésés', () => {
    expect(() => fg('a'.repeat(4097))).toThrow('Glob pattern too long');
    expect(() => fg(Array.from({ length: 1025 }, () => '**/*'))).toThrow('Too many glob patterns');
    expect(() => fg('('.repeat(65) + 'a' + ')'.repeat(65))).toThrow('Glob pattern too complex');
  });

  it('conserve les alternatives, négations, statistiques et les APIs async/sync', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'cb-safe-glob-'));
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src', 'a.ts'), 'export {};');
    await writeFile(path.join(root, 'src', 'b.js'), '');
    await writeFile(path.join(root, 'src', 'skip.ts'), '');
    const patterns = ['src/*.{ts,js}', '!**/skip.*'];
    const options = { cwd: root, ignore: ['**/b.js'] };
    expect(await fg(patterns, options)).toEqual(['src/a.ts']);
    expect(fg.sync(patterns, options)).toEqual(['src/a.ts']);
    const entries = await fg(patterns, { ...options, objectMode: true, stats: true });
    expect(entries[0]?.path).toBe('src/a.ts');
    expect(entries[0]?.stats?.size).toBe(10);
    expect(await fg.glob(patterns, options)).toEqual(['src/a.ts']);
  });
  it('preserves hidden files, directory entries, literal paths and traversal depth', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'cb-safe-glob-'));
    await mkdir(path.join(root, 'src', 'nested'), { recursive: true });
    await writeFile(path.join(root, '.hidden'), '');
    await writeFile(path.join(root, 'src', '[literal].ts'), '');
    await writeFile(path.join(root, 'src', 'nested', 'deep.ts'), '');
    expect(await fg('**/*', { cwd: root })).not.toContain('.hidden');
    expect(await fg('**/*', { cwd: root, dot: true })).toContain('.hidden');
    const entries = fg.sync('**/*', { cwd: root, onlyFiles: false, objectMode: true });
    expect(entries.find(entry => entry.path === 'src')?.dirent.isDirectory()).toBe(true);
    const escaped = fg.escapePath('src/[literal].ts');
    expect(await fg(escaped, { cwd: root })).toEqual(['src/[literal].ts']);
    expect(await fg('**/*', { cwd: root, deep: 2 })).not.toContain('src/nested/deep.ts');
    expect(await fg('src/*.ts', { cwd: root, absolute: true })).toEqual([path.join(root, 'src', '[literal].ts')]);
  });

  it('does not traverse a directory symlink when disabled', async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'cb-safe-glob-'));
    await mkdir(path.join(root, 'real'));
    await writeFile(path.join(root, 'real', 'file.ts'), '');
    await symlink(path.join(root, 'real'), path.join(root, 'link'), directoryLink);
    const options = { cwd: root, followSymbolicLinks: false };
    expect(await fg('**/*.ts', options)).toEqual(['real/file.ts']);
    expect(fg.sync('**/*.ts', options)).toEqual(['real/file.ts']);
    const entries = fg.sync('*', { ...options, onlyFiles: false, objectMode: true });
    expect(entries.find(entry => entry.path === 'link')?.dirent.isSymbolicLink()).toBe(true);
  });

});
