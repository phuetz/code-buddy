import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Windows resolves os.homedir() from USERPROFILE, never from HOME. The flag
// exercises that contract on Linux, where homedir() follows HOME.
vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const homedir = () =>
    process.env.CI_PORTABLE_WIN32_HOME === '1' ? process.env.USERPROFILE! : actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

import { createShadowCommand } from '../../src/commands/shadow.js';
import { ShadowWorkspace } from '../../src/speculative/shadow-workspace.js';
import { canonicalPath } from '../setup/platform-fixtures.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function createRepo(testRoot: string): string {
  const repo = path.join(testRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'gk29-shadow@example.test');
  git(repo, 'config', 'user.name', 'GK29 Shadow');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'committed-v1\n');
  git(repo, 'add', 'tracked.txt');
  git(repo, 'commit', '-m', 'initial');
  return repo;
}

describe('buddy shadow list/clean', () => {
  let testRoot: string;
  let repo: string;
  let shadowBase: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gk29-shadow-'));
    repo = createRepo(testRoot);
    shadowBase = path.join(testRoot, 'home', '.codebuddy', 'shadow');
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = path.join(testRoot, 'home');
    // The CLI resolves its store from os.homedir(): HOME alone leaves the real
    // user store in play on Windows, where homedir() reads USERPROFILE.
    process.env.USERPROFILE = path.join(testRoot, 'home');
    process.env.CODEBUDDY_SHADOW_CMD = 'node -e "process.exit(0)"';
    delete process.env.CODEBUDDY_SHADOW_WORKSPACE;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    delete process.env.CODEBUDDY_SHADOW_CMD;
    delete process.env.CODEBUDDY_SHADOW_WORKSPACE;
    vi.restoreAllMocks();
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('exposes list and clean beside status and run', () => {
    const names = createShadowCommand().commands.map((command) => command.name());
    expect(names).toEqual(expect.arrayContaining(['status', 'run', 'list', 'clean']));
  });

  it('lists a created ghost worktree and retains modified data on clean without touching the real repo', async () => {
    const workspace = new ShadowWorkspace(repo, undefined, shadowBase);
    const before = createHash('sha256').update(fs.readFileSync(path.join(repo, 'tracked.txt'))).digest('hex');
    const result = await workspace.runSpeculative([{ path: 'tracked.txt', content: 'ghost-only\n' }]);
    expect(result.ok).toBe(true);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
      logs.push(String(message ?? ''));
    });

    await createShadowCommand().parseAsync(['node', 'shadow', 'list', '-d', repo]);
    const listed = logs.join('\n');
    expect(listed).toMatch(/shadow/i);
    // list prints the origin recorded from git's toplevel, always canonical.
    expect(listed).toContain(canonicalPath(repo));

    logs.length = 0;
    await createShadowCommand().parseAsync(['node', 'shadow', 'clean', '-d', repo]);
    const cleaned = logs.join('\n');
    expect(cleaned.toLowerCase()).toMatch(/kept shadow/);
    expect(cleaned.toLowerCase()).toContain('retained');

    const status = await workspace.getStatus();
    expect(status.exists).toBe(true);
    expect(createHash('sha256').update(fs.readFileSync(path.join(repo, 'tracked.txt'))).digest('hex')).toBe(before);
    expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('committed-v1\n');
  });

  it('archives a used shadow through the CLI without losing tracked, ignored or untracked data', async () => {
    const workspace = new ShadowWorkspace(repo, undefined, shadowBase);
    await workspace.runSpeculative([{ path: 'tracked.txt', content: 'proposal\n' }]);
    const shadowPath = (await workspace.getStatus()).shadowPath!;
    fs.writeFileSync(path.join(shadowPath, '.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(shadowPath, 'ignored.txt'), 'ignored recovery\n');
    fs.writeFileSync(path.join(shadowPath, 'untracked.txt'), 'untracked recovery\n');
    const previousStatus = git(shadowPath, 'status', '--porcelain', '--ignored');
    const previousIndex = git(shadowPath, 'write-tree');
    const previousHead = git(shadowPath, 'rev-parse', 'HEAD');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(message => { logs.push(String(message)); });
    await createShadowCommand().parseAsync(['node', 'shadow', 'clean', '--archive', '-d', repo]);
    const archiveBase = path.join(path.dirname(shadowBase), 'shadow-archives');
    const archives = fs.readdirSync(archiveBase);
    expect(archives).toHaveLength(1);
    const archivedPath = path.join(archiveBase, archives[0]!);
    expect(path.basename(archivedPath).length).toBeLessThan(64);
    const archiveMessage = logs.join('\n').match(/Archived shadow (.+) to (.+); data and Git registration preserved\./);
    expect(archiveMessage?.[1]).toBe(shadowPath);
    expect(fs.realpathSync.native(archiveMessage?.[2] ?? '')).toBe(fs.realpathSync.native(archivedPath));
    expect(fs.existsSync(shadowPath)).toBe(false);
    expect((await workspace.getStatus()).exists).toBe(false);
    expect(git(archivedPath, 'status', '--porcelain', '--ignored')).toBe(previousStatus);
    expect(git(archivedPath, 'write-tree')).toBe(previousIndex);
    expect(git(archivedPath, 'rev-parse', 'HEAD')).toBe(previousHead);
    expect(fs.readFileSync(path.join(archivedPath, 'tracked.txt'), 'utf8')).toBe('proposal\n');
    expect(fs.readFileSync(path.join(archivedPath, 'ignored.txt'), 'utf8')).toBe('ignored recovery\n');
    expect(fs.readFileSync(path.join(archivedPath, 'untracked.txt'), 'utf8')).toBe('untracked recovery\n');
    // Git for Windows prints worktree paths with `/` even when Node joins with `\`.
    const registered = git(repo, 'worktree', 'list', '--porcelain')
      .split(/\r?\n/).filter(line => line.startsWith('worktree '))
      .map(line => fs.realpathSync.native(line.slice('worktree '.length)));
    expect(registered).toContain(fs.realpathSync.native(archivedPath));
    expect(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('committed-v1\n');
  });

  it('retains a locked shadow when Git refuses its archival, without a force fallback', async () => {
    const workspace = new ShadowWorkspace(repo, undefined, shadowBase);
    await workspace.runSpeculative([{ path: 'tracked.txt', content: 'keep this\n' }]);
    const shadowPath = (await workspace.getStatus()).shadowPath!;
    git(repo, 'worktree', 'lock', shadowPath);
    try {
      const result = await workspace.clean({ archive: true });
      expect(result.removed).toBe(false);
      expect(result.detail).toContain('shadow retained');
      expect(fs.readFileSync(path.join(shadowPath, 'tracked.txt'), 'utf8')).toBe('keep this\n');
      expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('locked');
    } finally {
      git(repo, 'worktree', 'unlock', shadowPath);
    }
  });
});
