import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { safeJoin, readProjectFile, writeProjectFile } from '../src/main/studio/studio-files';
import { safeResolve, isInside } from '../src/main/studio2/archive-utils';
import { assertTrustedRoot } from '../src/main/studio/studio-versions-service';
import { confineFolderInstructionCwd } from '../src/main/project/folder-instructions';

let base: string;
let root: string;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'm03-path-'));
  root = path.join(base, 'project');
  mkdirSync(root);
  mkdirSync(path.join(base, 'outside'));
  writeFileSync(path.join(base, 'outside', 'private.txt'), 'private');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('M03 physical confinement', () => {
  it.each(['..env.example', '...', '.. espace', '..result.txt'])('accepts the legitimate name %s', async (name) => {
    expect(safeJoin(root, name)).toBe(path.join(root, name));
    expect(safeResolve(root, name)).toBe(path.join(root, name));
    expect(isInside(root, path.join(root, name))).toBe(true);
    expect((await writeProjectFile(root, name, 'safe', { isTrustedWorkspace: () => true })).ok).toBe(true);
    expect(await readProjectFile(root, name, { isTrustedWorkspace: () => true })).toEqual({ ok: true, data: 'safe' });
  });
  it('accepts trusted subfolders prefixed with two dots', async () => {
    const child = path.join(root, '..workspace'); mkdirSync(child);
    await expect(assertTrustedRoot(child, () => [root])).resolves.toBe(child);
    expect(confineFolderInstructionCwd(child, root)).toBe(child);
  });
  it('rejects an escaping symlink, including not-yet-created descendants', async () => {
    symlinkSync(path.join(base, 'outside'), path.join(root, 'link'), 'dir');
    for (const rel of ['link/private.txt', 'link/new/deep.txt']) {
      expect(safeJoin(root, rel)).toBeNull();
      expect(safeResolve(root, rel)).toBeNull();
      expect(isInside(root, root + path.sep + rel)).toBe(false);
      expect((await writeProjectFile(root, rel, 'forbidden', { isTrustedWorkspace: () => true })).ok).toBe(false);
    }
    expect(confineFolderInstructionCwd('link', root)).toBeNull();
  });
  it('resolves symlinks before parent segments and fails on dangling links', () => {
    symlinkSync(path.join(base, 'outside'), path.join(root, 'link'), 'dir');
    symlinkSync(path.join(base, 'absent'), path.join(root, 'dangling'), 'dir');
    for (const rel of ['link/../new.txt', 'dangling/new.txt', '../outside/private.txt']) {
      expect(safeJoin(root, rel)).toBeNull();
      expect(safeResolve(root, rel)).toBeNull();
    }
  });
});
