/**
 * macOS and Windows ignore case. The platform is simulated: this proves the
 * comparison, not the behaviour of a real macOS or Windows disk.
 */
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relativeInsideRoot } from '../../src/security/protected-project-paths.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

describe('relativeInsideRoot', () => {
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
    expect(relativeInsideRoot(root, candidate, platform)).toBe(expected);
  });
});

describe('a workspace on a disk that ignores case', () => {
  let root: string;
  beforeEach(() => { root = makeTmpDir('Casse-', repoScratchRoot(process.cwd())); });
  afterEach(async () => { vi.restoreAllMocks(); await removeTmpDirAsync(root); });
  const check = (file: string) => new WorkspaceIsolation({ workspaceRoot: root, logBlockedAccess: false })
    .validatePath(file, 'test', 'write');

  it('accepts the other case on macOS, not on Linux, and still protects .git', () => {
    const other = root.replace('Casse-', 'casse-');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    expect(check(path.join(other, 'a.txt')).valid).toBe(true);
    expect(check(path.join(other, '.GIT', 'config')).reason).toBe('protected_project_path');
    expect(check(`${other}-voisin/a.txt`).valid).toBe(false);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    expect(check(path.join(other, 'a.txt')).valid).toBe(false);
  });

  it('accepts files when the workspace is the root of the disk', () => {
    const isolation = new WorkspaceIsolation({ workspaceRoot: '/', logBlockedAccess: false });
    expect(isolation.validatePath(path.join(root, 'a.txt'), 'test', 'write').valid).toBe(true);
  });
});
