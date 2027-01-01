/**
 * The case-insensitive disk and the platform are simulated. This proves the
 * comparison, not the behaviour of a real macOS disk. On Windows the folder
 * has a drive letter, which a simulated macOS or Linux cannot read: the real
 * platform is used there.
 */
import path from 'node:path';
import fs from 'node:fs';
import { restrictionPath } from '../../src/security/path-comparison.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relativeInsideRoot } from '../../src/security/protected-project-paths.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

describe('relative names for restrictions and confinement', () => {
  it.each<[NodeJS.Platform, string, string, string | null]>([
    ['darwin', '/Users/Moi/Projet', '/users/moi/projet/.git/config', '.git/config'],
    ['win32', 'C:\\Projet', 'c:\\projet\\.GIT\\config', '.GIT/config'],
    ['win32', 'C:\\', 'c:\\a.txt', 'a.txt'],
    ['linux', '/home/Moi', '/home/moi/a.txt', null],
    ['linux', '/projet', '/projet', ''],
    ['linux', '/projet', '/projet-voisin/a.txt', null],
    ['linux', '/projet', '/projet/..cache/.git/config', '..cache/.git/config'],
    ['linux', '/', '/a.txt', 'a.txt'],
  ])('%s: %s, %s', (platform, root, candidate, expected) => {
    expect(restrictionPath(candidate, platform).relativeTo(root)).toBe(expected);
    expect(relativeInsideRoot(root, candidate, platform)).toBe(
      platform === 'linux' ? expected : null);
  });
});

describe('a workspace on a disk that ignores case', () => {
  let root: string;
  beforeEach(() => {
    root = path.join(makeTmpDir('volume-', repoScratchRoot(process.cwd())), 'Casse-root');
    fs.mkdirSync(root);
  });
  afterEach(async () => { vi.restoreAllMocks(); await removeTmpDirAsync(path.dirname(root)); });
  const check = (file: string) => new WorkspaceIsolation({ workspaceRoot: root, logBlockedAccess: false })
    .validatePath(file, 'test', 'write');

  it('accepts the other case on macOS and Windows, not on Linux, and still protects .git', () => {
    const other = root.replace('Casse-', 'casse-');
    const host = process.platform;
    const windows = host === 'win32';
    if (!windows) vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    fs.mkdirSync(other, { recursive: true });
    const native = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: string) =>
      native(p).replace(other, root)) as never);
    expect(check(path.join(other, 'a.txt')).valid).toBe(true);
    expect(check(path.join(other, '.GIT', 'config')).reason).toBe('protected_project_path');
    expect(check(`${other}-voisin/a.txt`).valid).toBe(false);
    // A simulated Linux needs a disk that tells the two names apart: on a real
    // macOS disk `casse-root` IS `Casse-root`, so accepting it there is right.
    if (host !== 'linux') return;
    vi.restoreAllMocks();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    expect(check(path.join(other, 'a.txt')).valid).toBe(false);
  });

  it('accepts files when the workspace is the root of the disk', () => {
    const isolation = new WorkspaceIsolation({ workspaceRoot: '/', logBlockedAccess: false });
    expect(isolation.validatePath(path.join(root, 'a.txt'), 'test', 'write').valid).toBe(true);
  });
});
