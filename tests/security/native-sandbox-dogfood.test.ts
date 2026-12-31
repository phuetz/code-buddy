import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { buildDefaultPolicy, buildLandlockArgv, buildBwrapArgv } from '../../src/security/native-sandbox.js';

const volumeRoot = path.parse(process.cwd()).root;
const workspace = path.join(volumeRoot, 'workspace', 'topic');
const home = path.join(volumeRoot, 'home', 'operator');
const reportRoot = path.join(volumeRoot, 'reports', 'lot');
const reportLink = path.join(volumeRoot, 'reports', 'link');
const gitDir = path.join(volumeRoot, 'repos', 'main', '.git', 'worktrees', 'topic');
const gitCommon = path.join(volumeRoot, 'repos', 'main', '.git');
const gitMainTree = path.join(volumeRoot, 'repos', 'main');
const gitPointer = path.join(workspace, '.git');

const io = {
  homedir: () => home,
  existsSync: () => true,
  realpathSync: (p: string) => p,
  isDirectory: (p: string) => p !== gitPointer,
  readFileSync: (p: string) => p === gitPointer
    ? `gitdir: ${gitDir}\n` : '../..\n',
  env: {},
};

describe('dogfood native workspace visibility without reopening metadata writes', () => {
  it('mounts explicit additional paths writable and linked git metadata read-only without exposing main tree', () => {
    const policy = buildDefaultPolicy(workspace, io, [reportRoot]);
    expect(policy).not.toHaveProperty('error');
    if ('error' in policy) throw Error(policy.error);
    expect(policy.writableRoots).toEqual([reportRoot]);
    expect(policy.readOnlyRoots).toEqual(expect.arrayContaining([
      gitDir, gitCommon,
    ]));
    expect(policy.readOnlyRoots).not.toContain(gitMainTree);
    expect(policy.writableRoots).not.toContain(gitMainTree);
    expect(buildLandlockArgv(policy, ['git', 'status'], '/helper')).toContain(reportRoot);
    const argv = buildBwrapArgv(policy, ['true']);
    expect(argv.join(' ')).not.toContain('--ro-bind /dev /dev');
    expect(argv.slice(argv.indexOf(reportRoot) - 1, argv.indexOf(reportRoot) + 2))
      .toEqual(['--bind', reportRoot, reportRoot]);
  });
  it.each([
    volumeRoot,
    ...(process.platform === 'win32' ? [] : ['/tmp', '/etc']),
    home,
    path.join(home, '.ssh'),
    path.join(home, '.codex'),
  ])('refuses unsafe additional root %s', (root) => {
    expect(buildDefaultPolicy(workspace, io, [root])).toHaveProperty('error');
  });
  it('checks canonical roots, including symlinks', () => {
    expect(buildDefaultPolicy(workspace, { ...io, realpathSync: p => p === reportLink ? volumeRoot : p }, [reportLink]))
      .toHaveProperty('error');
  });
});

it('refuses unsafe Git links before reading their commondir', () => {
  const reads: string[] = [];
  const result = buildDefaultPolicy(workspace, { ...io, readFileSync: p => {
    reads.push(p);
    return `gitdir: ${path.join(home, '.codex')}`;
  } });
  expect(result).toHaveProperty('error');
  expect(reads).toEqual([gitPointer]);
});
