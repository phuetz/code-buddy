/**
 * Tests for GitTool
 *
 * Comprehensive tests covering:
 * - Git status operations
 * - Git commit operations
 * - Git diff operations
 * - Git log operations
 * - Branch operations
 * - Stash operations
 * - Error handling for non-git directories
 */


// Mock child_process spawn

import { GIT_SAFETY_ARGS } from '../../src/utils/git-safety.js';
import { spawn, ChildProcess } from 'child_process';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import { GitTool, GitStatus, getGitTool } from '../../src/tools/git-tool';
import { ConfirmationService } from '../../src/utils/confirmation-service';

const { gitSpawnMock, configMock } = vi.hoisted(() => ({
  gitSpawnMock: vi.fn(), configMock: vi.fn<() => string>(),
}));
// This suite supplies a synthetic filesystem and Git process. Admission on real
// repositories is exercised by tracked-secret-admission.test.ts (including GitTool).
vi.mock('../../src/security/tracked-secret-shell.js', () => ({ trackedSecretShellRefusal: async () => undefined }));
vi.mock('child_process', () => ({
  spawn: (file: string, args: string[], options: unknown) => {
    if (!args.includes('--get-regexp')) return gitSpawnMock(file, args, options);
    const output = args.includes('--no-includes') ? configMock() : '';
    return createMockProcess(output ?? '', '', output ? 0 : 1);
  },
}));
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  const path = await import('node:path');
  // The fixture's POSIX spelling resolves to a drive-qualified path on Windows.
  const root = path.resolve('/test/repo');
  const isFixture = (p: string) => {
    const resolved = path.resolve(p);
    return resolved === root || resolved.startsWith(root + path.sep);
  };
  // realPathOf uses the default fs import. The two fictitious spawn directories
  // have no second spelling, including on hosts with drive-qualified paths.
  const realpathSync = Object.assign(
    (p: string) => isFixture(p) ? path.resolve(p) : actual.realpathSync(p),
    { native: (p: string) => {
      if (p === '/test/repo' || p === '/custom/path') return p;
      return isFixture(p) ? path.resolve(p) : actual.realpathSync.native(p);
    } },
  );
  return { ...actual, default: { ...actual.default, realpathSync }, realpathSync,
    statSync: (p: string) => isFixture(p) ? { isFile: () => true } : actual.statSync(p),
  };
});

// Mock ConfirmationService
jest.mock('../../src/utils/confirmation-service', () => ({
  ConfirmationService: {
    getInstance: jest.fn(function() { return {
      getSessionFlags: jest.fn(function() { return { bashCommands: true, allOperations: false }; }),
      requestConfirmation: jest.fn(() => Promise.resolve({ confirmed: true })),
    }; }),
  },
}));

const mockSpawn = gitSpawnMock as jest.MockedFunction<typeof spawn>;

/**
 * Create a mock readable stream that is also an EventEmitter
 */
function createMockReadable(): Readable & EventEmitter {
  const readable = new Readable({
    read() {
      // no-op
    },
  });
  return readable as Readable & EventEmitter;
}

/**
 * Helper to create a mock child process
 */
function createMockProcess(stdout: string, stderr: string, exitCode: number): ChildProcess {
  const mockProcess = new EventEmitter() as ChildProcess;
  const mockStdout = createMockReadable();
  const mockStderr = createMockReadable();

  mockProcess.stdout = mockStdout;
  mockProcess.stderr = mockStderr;

  // Emit data and close events asynchronously
  setImmediate(() => {
    if (stdout) {
      mockStdout.emit('data', Buffer.from(stdout));
    }
    if (stderr) {
      mockStderr.emit('data', Buffer.from(stderr));
    }
    mockProcess.emit('close', exitCode);
  });

  return mockProcess;
}

// This synthetic Git has no configuration. Supply the test operator explicitly.
beforeEach(() => {
  for (const role of ['AUTHOR', 'COMMITTER']) {
    vi.stubEnv(`GIT_${role}_NAME`, 'Test User');
    vi.stubEnv(`GIT_${role}_EMAIL`, 'test@example.invalid');
  }
});
afterEach(() => vi.unstubAllEnvs());

describe('GitTool', () => {
  let gitTool: GitTool;

  beforeEach(() => {
    jest.clearAllMocks();
    gitTool = new GitTool('/test/repo');
  });

  describe('isGitRepo', () => {
    it.each(['win32', 'linux', 'darwin'] as const)('filters inherited Git names for %s before spawn', async platform => {
      const original = process.env;
      const host = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const mixed = {
        git_dir: 'other', Git_Config_Count: '1', git_config_key_0: 'x', git_config_value_0: 'y',
        git_ssh_command: 'parent', git_config_global: 'parent', Git_AskPass: 'parent',
        git_terminal_prompt: '1', git_work_tree: 'other', Git_Exec_Path: 'other',
      };
      try {
        // A plain object keeps the original spellings even on a Windows test host.
        const ceiling = platform === 'win32' ? 'Git_Ceiling_Directories' : 'GIT_CEILING_DIRECTORIES';
        process.env = { ...mixed, GIT_DIR: 'other', [ceiling]: '/test',
          Path: 'bin', PATH: 'second', github_url: 'keep' };
        mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
        expect(await gitTool.isGitRepo()).toBe(true);
        const { env } = gitSpawnMock.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
        const expectedNull = platform === 'win32' ? 'NUL' : '/dev/null';
        expect(env).toMatchObject({
          GIT_CEILING_DIRECTORIES: resolve('/test'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_GLOBAL: expectedNull,
          GIT_SSH_COMMAND: 'false', GIT_ASKPASS: 'false', github_url: 'keep',
        });
        expect(env).not.toHaveProperty('GIT_DIR');
        if (platform === 'win32') {
          expect(Object.keys(env).filter(key => /^git_/i.test(key)).sort()).toEqual([
            'GIT_ASKPASS', 'GIT_CEILING_DIRECTORIES', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
            'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT',
          ]);
          const names = Object.keys(env).map(key => key.toUpperCase());
          expect(new Set(names).size).toBe(names.length);
          expect(env.PATH).toBe('second');
          expect(env).not.toHaveProperty('Path');
        } else {
          expect(env).toMatchObject({ ...mixed, Path: 'bin', PATH: 'second' });
        }
      } finally {
        process.env = original;
        host.mockRestore();
      }
    });

    it.each([
      [{ Path: undefined, PATH: 'bin' }, { PATH: 'bin' }],
      [{ PATH: 'bin', Path: undefined }, { PATH: 'bin' }],
      [{ PATH: 'old', Path: 'new' }, { Path: 'new' }],
      [{ Path: 'old', PATH: 'new' }, { PATH: 'new' }],
    ] as const)('keeps the last defined Windows override in %j', async (input, expected) => {
      const original = process.env;
      const host = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      try {
        process.env = { ...input, GIT_CEILING_DIRECTORIES: '/old', Git_Ceiling_Directories: '/test',
          git_ceiling_directories: undefined };
        mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
        expect(await gitTool.isGitRepo()).toBe(true);
        const { env } = gitSpawnMock.mock.calls[0]![2] as { env: NodeJS.ProcessEnv };
        expect(Object.fromEntries(Object.entries(env).filter(([key]) => /^path$/i.test(key)))).toStrictEqual(expected);
        expect(env.GIT_CEILING_DIRECTORIES).toBe(resolve('/test'));
        expect(Object.keys(env).filter(key => /^git_ceiling_directories$/i.test(key))).toEqual(['GIT_CEILING_DIRECTORIES']);
      } finally {
        process.env = original;
        host.mockRestore();
      }
    });

    it('should return true for a valid git repository', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));

      const result = await gitTool.isGitRepo();

      expect(result).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'rev-parse', '--git-dir'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('points GIT_CONFIG_GLOBAL at NUL when the host reports win32', async () => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
        await gitTool.isGitRepo();
        const env = (mockSpawn.mock.calls.at(-1)?.[2] as { env?: NodeJS.ProcessEnv } | undefined)?.env;
        expect(env?.GIT_CONFIG_GLOBAL).toBe('NUL');
      } finally {
        if (descriptor) Object.defineProperty(process, 'platform', descriptor);
      }
    });

    it('should return false for a non-git directory', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'fatal: not a git repository', 128)
      );

      const result = await gitTool.isGitRepo();

      expect(result).toBe(false);
    });

    it('should return false when git command fails', async () => {
      const mockProcess = new EventEmitter() as ChildProcess;
      mockProcess.stdout = createMockReadable();
      mockProcess.stderr = createMockReadable();

      mockSpawn.mockReturnValueOnce(mockProcess);

      setImmediate(() => {
        mockProcess.emit('error', new Error('git not found'));
      });

      const result = await gitTool.isGitRepo();

      expect(result).toBe(false);
    });
  });

  it.each(['win32', 'linux'] as const)('passes only supported worktree defaults to pull on %s', async platform => {
    const host = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    try {
      configMock.mockReturnValueOnce('system\0core.longpaths\nYES\0global\0core.safecrlf\nWARN\0local\0core.eol\nlf\0');
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
      expect((await gitTool.pull()).success).toBe(true);
      expect(configMock).toHaveBeenCalledTimes(1);
      expect(gitSpawnMock.mock.calls[0]![1]).toEqual([
        '-c', 'core.safecrlf=warn',
        ...(platform === 'win32' ? ['-c', 'core.longpaths=yes'] : []),
        ...GIT_SAFETY_ARGS, 'pull',
      ]);
    } finally {
      host.mockRestore();
    }
  });

  describe('getStatus', () => {
    it('should parse git status correctly with staged files', async () => {
      const porcelainOutput = 'M  src/file1.ts\nA  src/file2.ts\n';
      const branchOutput = '# branch.head main\n# branch.ab +2 -1\n';

      mockSpawn
        .mockImplementationOnce(() => createMockProcess(porcelainOutput, '', 0))
        .mockImplementationOnce(() => createMockProcess(branchOutput, '', 0));

      const status = await gitTool.getStatus();

      expect(status.staged).toEqual(['src/file1.ts', 'src/file2.ts']);
      expect(status.unstaged).toEqual([]);
      expect(status.untracked).toEqual([]);
      expect(status.branch).toBe('main');
      expect(status.ahead).toBe(2);
      expect(status.behind).toBe(1);
    });

    it('should parse git status with unstaged files', async () => {
      const porcelainOutput = ' M src/file1.ts\n M src/file2.ts\n';
      const branchOutput = '# branch.head develop\n';

      mockSpawn
        .mockImplementationOnce(() => createMockProcess(porcelainOutput, '', 0))
        .mockImplementationOnce(() => createMockProcess(branchOutput, '', 0));

      const status = await gitTool.getStatus();

      expect(status.staged).toEqual([]);
      expect(status.unstaged).toEqual(['src/file1.ts', 'src/file2.ts']);
      expect(status.untracked).toEqual([]);
      expect(status.branch).toBe('develop');
    });

    it('should parse git status with untracked files', async () => {
      const porcelainOutput = '?? new-file.ts\n?? another-file.ts\n';
      const branchOutput = '# branch.head feature/test\n';

      mockSpawn
        .mockImplementationOnce(() => createMockProcess(porcelainOutput, '', 0))
        .mockImplementationOnce(() => createMockProcess(branchOutput, '', 0));

      const status = await gitTool.getStatus();

      expect(status.staged).toEqual([]);
      expect(status.unstaged).toEqual([]);
      expect(status.untracked).toEqual(['new-file.ts', 'another-file.ts']);
      expect(status.branch).toBe('feature/test');
    });

    it('should parse git status with mixed changes', async () => {
      const porcelainOutput = 'MM src/file1.ts\nA  src/file2.ts\n?? new.ts\n';
      const branchOutput = '# branch.head main\n# branch.ab +0 -3\n';

      mockSpawn
        .mockImplementationOnce(() => createMockProcess(porcelainOutput, '', 0))
        .mockImplementationOnce(() => createMockProcess(branchOutput, '', 0));

      const status = await gitTool.getStatus();

      expect(status.staged).toContain('src/file1.ts');
      expect(status.staged).toContain('src/file2.ts');
      expect(status.unstaged).toContain('src/file1.ts');
      expect(status.untracked).toContain('new.ts');
      expect(status.behind).toBe(3);
    });

    it('should handle empty status (clean working tree)', async () => {
      const porcelainOutput = '';
      const branchOutput = '# branch.head main\n';

      mockSpawn
        .mockImplementationOnce(() => createMockProcess(porcelainOutput, '', 0))
        .mockImplementationOnce(() => createMockProcess(branchOutput, '', 0));

      const status = await gitTool.getStatus();

      expect(status.staged).toEqual([]);
      expect(status.unstaged).toEqual([]);
      expect(status.untracked).toEqual([]);
      expect(status.branch).toBe('main');
    });
  });

  describe('getDiff', () => {
    it('should return unstaged diff by default', async () => {
      const diffOutput = `diff --git a/file.ts b/file.ts
index abc123..def456 100644
--- a/file.ts
+++ b/file.ts
@@ -1,3 +1,4 @@
 line1
+new line
 line2`;

      mockSpawn.mockImplementationOnce(() => createMockProcess(diffOutput, '', 0));

      const diff = await gitTool.getDiff();

      expect(diff).toBe(diffOutput);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'diff', '--no-ext-diff', '--no-textconv'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should return staged diff when staged=true', async () => {
      const diffOutput = 'staged diff content';

      mockSpawn.mockImplementationOnce(() => createMockProcess(diffOutput, '', 0));

      const diff = await gitTool.getDiff(true);

      expect(diff).toBe(diffOutput);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'diff', '--no-ext-diff', '--no-textconv', '--cached'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should return empty string when no changes', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const diff = await gitTool.getDiff();

      expect(diff).toBe('');
    });
  });

  describe('getLog', () => {
    it('should return log with default count of 5', async () => {
      const logOutput = `abc1234 First commit
def5678 Second commit
ghi9012 Third commit
jkl3456 Fourth commit
mno7890 Fifth commit`;

      mockSpawn.mockImplementationOnce(() => createMockProcess(logOutput, '', 0));

      const log = await gitTool.getLog();

      expect(log).toBe(logOutput);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'log', '--no-ext-diff', '--no-textconv', '--oneline', '-5', '--format=%h %s'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should return log with custom count', async () => {
      const logOutput = 'abc1234 Commit message';

      mockSpawn.mockImplementationOnce(() => createMockProcess(logOutput, '', 0));

      await gitTool.getLog(1);

      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'log', '--no-ext-diff', '--no-textconv', '--oneline', '-1', '--format=%h %s'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle empty log (new repo)', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const log = await gitTool.getLog();

      expect(log).toBe('');
    });
  });

  describe('add', () => {
    it('should add all files when "all" is passed', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const result = await gitTool.add('all');

      expect(result.success).toBe(true);
      expect(result.output).toContain('all changes');
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'add', '.'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should add specific files', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const result = await gitTool.add(['file1.ts', 'file2.ts']);

      expect(result.success).toBe(true);
      expect(result.output).toContain('file1.ts');
      expect(result.output).toContain('file2.ts');
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        ['--literal-pathspecs', ...GIT_SAFETY_ARGS, 'add', '--', 'file1.ts', 'file2.ts'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle add errors', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'pathspec did not match any files', 1)
      );

      const result = await gitTool.add(['nonexistent.ts']);

      expect(result.success).toBe(false);
      expect(result.error).toContain('pathspec did not match');
    });
  });

  describe('commit', () => {
    it('should commit with message when confirmation is bypassed', async () => {
      const commitOutput = '[main abc1234] Test commit message\n 1 file changed';

      mockSpawn.mockImplementationOnce(() => createMockProcess(commitOutput, '', 0));

      const result = await gitTool.commit('Test commit message');

      expect(result.success).toBe(true);
      expect(result.output).toContain('Test commit message');
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'commit', '-m', 'Test commit message\n\nCo-Authored-By: Code Buddy <noreply@example.com>'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should not duplicate Co-Authored-By if already present', async () => {
      const messageWithTrailer = 'feat: add feature\n\nCo-Authored-By: Someone <someone@example.com>';
      const commitOutput = '[main abc1234] feat: add feature\n 1 file changed';

      mockSpawn.mockImplementationOnce(() => createMockProcess(commitOutput, '', 0));

      await gitTool.commit(messageWithTrailer);

      // Should NOT append a second Co-Authored-By trailer
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'commit', '-m', messageWithTrailer],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle commit errors', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'nothing to commit, working tree clean', 1)
      );

      const result = await gitTool.commit('Test message');

      expect(result.success).toBe(false);
      expect(result.error).toContain('nothing to commit');
    });

    it('should prevent command injection in commit message', async () => {
      const maliciousMessage = 'test"; rm -rf /; echo "';
      const commitOutput = '[main abc1234] test"; rm -rf /; echo "';

      mockSpawn.mockImplementationOnce(() => createMockProcess(commitOutput, '', 0));

      await gitTool.commit(maliciousMessage);

      // The message should be passed as a single argument, not executed
      // Attribution trailer is appended but the malicious content remains safely quoted
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'commit', '-m', `${maliciousMessage}\n\nCo-Authored-By: Code Buddy <noreply@example.com>`],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });
  });

  describe('push', () => {
    it('should push to remote', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'Everything up-to-date', 0)
      );

      const result = await gitTool.push();

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'push'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should push with upstream when setUpstream=true', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('Branch set up to track remote', '', 0)
      );

      const result = await gitTool.push(true);

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'push', '-u', 'origin', 'HEAD'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should retry with upstream when no upstream branch error', async () => {
      mockSpawn
        .mockImplementationOnce(
          () => createMockProcess('', 'fatal: The current branch has no upstream branch', 1)
        )
        .mockImplementationOnce(
          () => createMockProcess('Branch set up to track', '', 0)
        );

      const result = await gitTool.push();

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    });
  });

  describe('pull', () => {
    it('should pull from remote', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('Updating abc123..def456\nFast-forward', '', 0)
      );

      const result = await gitTool.pull();

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'pull'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle already up to date', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const result = await gitTool.pull();

      expect(result.success).toBe(true);
      expect(result.output).toBe('Already up to date');
    });

    it('should handle pull errors', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'Merge conflict in file.ts', 1)
      );

      const result = await gitTool.pull();

      expect(result.success).toBe(false);
      expect(result.error).toContain('Merge conflict');
    });
  });

  describe('stash', () => {
    it('should stash changes without message', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('Saved working directory and index state', '', 0)
      );

      const result = await gitTool.stash();

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'stash'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should stash changes with message', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('Saved working directory', '', 0)
      );

      const result = await gitTool.stash('WIP: feature work');

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'stash', '-m', 'WIP: feature work'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle stash with no local changes', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const result = await gitTool.stash();

      expect(result.success).toBe(true);
      expect(result.output).toBe('Stashed changes');
    });
  });

  describe('stashPop', () => {
    it('should pop stashed changes', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('Dropped refs/stash@{0}', '', 0)
      );

      const result = await gitTool.stashPop();

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'stash', 'pop'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle no stash entries', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'No stash entries found', 1)
      );

      const result = await gitTool.stashPop();

      expect(result.success).toBe(false);
      expect(result.error).toContain('No stash entries');
    });
  });

  describe('checkout', () => {
    it('should checkout existing branch', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', "Switched to branch 'develop'", 0)
      );

      const result = await gitTool.checkout('develop');

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'checkout', 'develop'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should create and checkout new branch', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', "Switched to a new branch 'feature/new'", 0)
      );

      const result = await gitTool.checkout('feature/new', true);

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'checkout', '-b', 'feature/new'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle checkout file', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const result = await gitTool.checkout('src/file.ts');

      expect(result.success).toBe(true);
      expect(result.output).toContain('src/file.ts');
    });

    it('should handle checkout errors', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', "error: pathspec 'nonexistent' did not match", 1)
      );

      const result = await gitTool.checkout('nonexistent');

      expect(result.success).toBe(false);
      expect(result.error).toContain('pathspec');
    });
  });

  describe('branch', () => {
    it('should list all branches', async () => {
      const branchOutput = `* main
  develop
  feature/test
  remotes/origin/main`;

      mockSpawn.mockImplementationOnce(() => createMockProcess(branchOutput, '', 0));

      const result = await gitTool.branch();

      expect(result.success).toBe(true);
      expect(result.output).toContain('main');
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'branch', '-a'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should create new branch', async () => {
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));

      const result = await gitTool.branch('feature/new');

      expect(result.success).toBe(true);
      expect(result.output).toContain('Created branch feature/new');
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'branch', 'feature/new'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should delete branch', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('Deleted branch feature/old', '', 0)
      );

      const result = await gitTool.branch('feature/old', true);

      expect(result.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        [...GIT_SAFETY_ARGS, 'branch', '-d', 'feature/old'],
        expect.objectContaining({ cwd: '/test/repo' })
      );
    });

    it('should handle branch already exists error', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', "fatal: A branch named 'existing' already exists", 1)
      );

      const result = await gitTool.branch('existing');

      expect(result.success).toBe(false);
      expect(result.error).toContain('already exists');
    });
  });

  describe('autoCommit', () => {
    it('should return error if not a git repo', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'fatal: not a git repository', 128)
      );

      const result = await gitTool.autoCommit();

      expect(result.success).toBe(false);
      expect(result.error).toBe('Not a git repository');
    });

    it('should return error if no changes to commit', async () => {
      // isGitRepo check
      mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
      // getStatus - porcelain
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
      // getStatus - branch info
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('# branch.head main\n', '', 0)
      );

      const result = await gitTool.autoCommit();

      expect(result.success).toBe(false);
      expect(result.error).toBe('No changes to commit');
    });

    it('should auto-commit with generated message', async () => {
      // isGitRepo check
      mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
      // getStatus - porcelain (has changes)
      mockSpawn.mockImplementationOnce(() => createMockProcess('M  src/file.ts\n', '', 0));
      // getStatus - branch info
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('# branch.head main\n', '', 0)
      );
      // add
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
      // generateCommitMessage - getStatus porcelain
      mockSpawn.mockImplementationOnce(() => createMockProcess('M  src/file.ts\n', '', 0));
      // generateCommitMessage - getStatus branch
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('# branch.head main\n', '', 0)
      );
      // getDiff
      mockSpawn.mockImplementationOnce(() => createMockProcess('diff content', '', 0));
      // commit
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('[main abc1234] feat: update file.ts', '', 0)
      );

      const result = await gitTool.autoCommit();

      expect(result.success).toBe(true);
    });

    it('should push after commit when push=true', async () => {
      // isGitRepo
      mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
      // getStatus - porcelain
      mockSpawn.mockImplementationOnce(() => createMockProcess('M  src/file.ts\n', '', 0));
      // getStatus - branch
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('# branch.head main\n', '', 0)
      );
      // add
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
      // generateCommitMessage - getStatus porcelain
      mockSpawn.mockImplementationOnce(() => createMockProcess('M  src/file.ts\n', '', 0));
      // generateCommitMessage - getStatus branch
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('# branch.head main\n', '', 0)
      );
      // getDiff
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
      // commit
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('[main abc1234] feat: update file.ts', '', 0)
      );
      // push
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'Everything up-to-date', 0)
      );

      const result = await gitTool.autoCommit({ push: true });

      expect(result.success).toBe(true);
    });
  });

  describe('formatStatus', () => {
    it('should format status with all components', () => {
      const status: GitStatus = {
        staged: ['file1.ts'],
        unstaged: ['file2.ts'],
        untracked: ['file3.ts'],
        branch: 'main',
        ahead: 2,
        behind: 1,
      };

      const formatted = gitTool.formatStatus(status);

      expect(formatted).toContain('Branch: main');
      expect(formatted).toContain('↑2');
      expect(formatted).toContain('↓1');
      expect(formatted).toContain('Staged:');
      expect(formatted).toContain('✓ file1.ts');
      expect(formatted).toContain('Modified:');
      expect(formatted).toContain('● file2.ts');
      expect(formatted).toContain('Untracked:');
      expect(formatted).toContain('? file3.ts');
    });

    it('should format clean working tree', () => {
      const status: GitStatus = {
        staged: [],
        unstaged: [],
        untracked: [],
        branch: 'main',
        ahead: 0,
        behind: 0,
      };

      const formatted = gitTool.formatStatus(status);

      expect(formatted).toContain('Branch: main');
      expect(formatted).toContain('Working tree clean');
      expect(formatted).not.toContain('Staged:');
      expect(formatted).not.toContain('Modified:');
      expect(formatted).not.toContain('Untracked:');
    });

    it('should format status with only ahead', () => {
      const status: GitStatus = {
        staged: [],
        unstaged: [],
        untracked: [],
        branch: 'feature',
        ahead: 5,
        behind: 0,
      };

      const formatted = gitTool.formatStatus(status);

      expect(formatted).toContain('↑5');
      expect(formatted).not.toContain('↓');
    });

    it('should format status with only behind', () => {
      const status: GitStatus = {
        staged: [],
        unstaged: [],
        untracked: [],
        branch: 'feature',
        ahead: 0,
        behind: 3,
      };

      const formatted = gitTool.formatStatus(status);

      expect(formatted).toContain('↓3');
      expect(formatted).not.toContain('↑');
    });
  });

  describe('Error Handling', () => {
    it('should handle spawn errors gracefully', async () => {
      const mockProcess = new EventEmitter() as ChildProcess;
      mockProcess.stdout = createMockReadable();
      mockProcess.stderr = createMockReadable();

      mockSpawn.mockImplementationOnce(() => {
        setImmediate(() => mockProcess.emit('error', new Error('spawn ENOENT')));
        return mockProcess;
      });

      // getStatus starts a second status query in parallel.
      mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
      await expect(gitTool.getStatus()).rejects.toThrow('spawn ENOENT');
    });

    it('handles a missing working directory like a failed Git config command', async () => {
      const missing = resolve(realpathSync.native(tmpdir()), randomUUID());
      const tool = new GitTool(missing);
      await expect(tool.getStatus()).rejects.toThrow('Cannot inspect Git filters safely.');
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should handle non-zero exit codes', async () => {
      mockSpawn.mockImplementationOnce(
        () => createMockProcess('', 'fatal: ambiguous argument', 128)
      );

      const result = await gitTool.add(['bad-path']);

      expect(result.success).toBe(false);
      expect(result.error).toContain('ambiguous argument');
    });
  });

  describe('Constructor', () => {
    it('should use provided cwd', async () => {
      const tool = new GitTool('/custom/path');
      mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));

      await tool.isGitRepo();

      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        expect.any(Array),
        expect.objectContaining({ cwd: '/custom/path' })
      );
    });

    it('should default to process.cwd when no cwd provided', async () => {
      const tool = new GitTool();
      mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));

      await tool.isGitRepo();

      expect(mockSpawn).toHaveBeenCalledWith(
        'git',
        expect.any(Array),
        expect.objectContaining({ cwd: process.cwd() })
      );
    });
  });
});

describe('getGitTool', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return singleton instance', () => {
    const firstTool = getGitTool();
    const secondTool = getGitTool();

    // They should be the same instance when no cwd is provided
    expect(firstTool).toBe(secondTool);
  });

  it('should create new instance when cwd is provided', () => {
    getGitTool();
    const toolWithDifferentPath = getGitTool('/different/path');

    // New instance should be created when cwd is provided
    expect(toolWithDifferentPath).toBeInstanceOf(GitTool);
  });
});

describe('GitTool Commit Message Generation', () => {
  let gitTool: GitTool;

  beforeEach(() => {
    jest.clearAllMocks();
    gitTool = new GitTool('/test/repo');
  });

  it('should generate test commit type for test files', async () => {
    // isGitRepo
    mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
    // getStatus - porcelain
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('M  tests/file.test.ts\n', '', 0)
    );
    // getStatus - branch
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('# branch.head main\n', '', 0)
    );
    // add
    mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
    // generateCommitMessage - getStatus porcelain
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('M  tests/file.test.ts\n', '', 0)
    );
    // generateCommitMessage - getStatus branch
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('# branch.head main\n', '', 0)
    );
    // getDiff
    mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
    // commit - capture the message
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('[main abc1234] test: update file.test.ts', '', 0)
    );

    await gitTool.autoCommit();

    // Verify commit was called (the message would be auto-generated)
    expect(mockSpawn).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['commit', '-m', expect.any(String)]),
      expect.any(Object)
    );
  });

  it('should generate docs commit type for documentation files', async () => {
    // isGitRepo
    mockSpawn.mockImplementationOnce(() => createMockProcess('.git', '', 0));
    // getStatus - porcelain
    mockSpawn.mockImplementationOnce(() => createMockProcess('M  README.md\n', '', 0));
    // getStatus - branch
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('# branch.head main\n', '', 0)
    );
    // add
    mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
    // generateCommitMessage - getStatus porcelain
    mockSpawn.mockImplementationOnce(() => createMockProcess('M  README.md\n', '', 0));
    // generateCommitMessage - getStatus branch
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('# branch.head main\n', '', 0)
    );
    // getDiff
    mockSpawn.mockImplementationOnce(() => createMockProcess('', '', 0));
    // commit
    mockSpawn.mockImplementationOnce(
      () => createMockProcess('[main abc1234] docs: update README.md', '', 0)
    );

    await gitTool.autoCommit();

    expect(mockSpawn).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['commit', '-m', expect.any(String)]),
      expect.any(Object)
    );
  });
});

describe('GitTool Confirmation Integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should request confirmation when session flags require it', async () => {
    // Override the mock to require confirmation
    (ConfirmationService.getInstance as any).mockReturnValue({
      getSessionFlags: jest.fn(function() { return {
        bashCommands: false,
        allOperations: false,
      }; }),
      requestConfirmation: jest.fn(() =>
        Promise.resolve({ confirmed: false, feedback: 'User rejected' })
      ),
    });

    const gitTool = new GitTool('/test/repo');
    const result = await gitTool.commit('Test message');

    expect(result.success).toBe(false);
    expect(result.error).toContain('rejected');
  });
});
