import { GIT_SAFETY_ARGS } from '../../src/utils/git-safety.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { WorktreeSessionManager } from '../../src/git/worktree-sessions.js';

vi.mock('child_process', () => ({ execSync: vi.fn(), execFileSync: vi.fn() }));
vi.mock('fs', () => ({
  mkdirSync: vi.fn(),
  realpathSync: Object.assign((value: string) => value, { native: vi.fn((value: string) => value) }),
  existsSync: () => true,
}));
const root = path.resolve('fixture-repo');
const target = path.join(root, '.worktrees', 'feature');
const run = vi.mocked(execFileSync);

describe('managed worktree cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(realpathSync.native).mockReset();
  });
  it.each([' M tracked.txt\n', '?? untracked.txt\n', '!! ignored.txt\n'])('retains data and the session on refusal: %s', (status) => {
    const manager = new WorktreeSessionManager();
    // Fusion contestés-suite : `worktree add` découvre les pilotes de filtre par
    // `git config`, qui doit rendre une chaîne (même amorce que le test d'échec Git).
    run.mockReturnValue('');
    manager.createWorktreeSession('feature', root);
    run.mockImplementation((_file, args) => {
      const command = (args as string[]).join(' ');
      if (command.includes('worktree list')) return `worktree ${root}\0HEAD abc\0\0worktree ${target}\0HEAD def\0\0`;
      if (command.includes('status')) return status;
      return root;
    });
    expect(manager.cleanupWorktree('feature')).toBe(false);
    expect(manager.isWorktreeActive('feature')).toBe(true);
    expect(run.mock.calls.some(([, args]) => (args as string[]).includes('remove'))).toBe(false);
  });

  it('removes a clean owned worktree with argv and no force flag', () => {
    const manager = new WorktreeSessionManager();
    run.mockImplementation((_file, args) => {
      if ((args as string[]).includes('list')) return `worktree ${root}\0\0worktree ${target}\0\0`;
      return '';
    });
    manager.createWorktreeSession('feature', root);
    expect(manager.cleanupWorktree('feature')).toBe(true);
    expect(manager.isWorktreeActive('feature')).toBe(false);
    expect(run).toHaveBeenCalledWith('git', [...GIT_SAFETY_ARGS, 'worktree', 'remove', '--', target], expect.objectContaining({ cwd: root }));
    expect(run.mock.calls.every(([, args]) => !(args as string[]).includes('--force'))).toBe(true);
  });

  it('keeps ownership on Git failure instead of claiming success', () => {
    const manager = new WorktreeSessionManager();
    run.mockReturnValue('');
    manager.createWorktreeSession('feature', root);
    run.mockImplementation(() => { throw new Error('Git unavailable'); });
    expect(manager.cleanupWorktree('feature')).toBe(false);
    expect(manager.isWorktreeActive('feature')).toBe(true);
  });

  it('recognizes a worktree whose registered path uses a different spelling', () => {
    const manager = new WorktreeSessionManager();
    const alias = path.join(root, '.worktrees', 'FEATURE');
    vi.mocked(realpathSync.native).mockImplementation(value => value === alias ? target : String(value));
    run.mockImplementation((_file, args) => {
      if ((args as string[]).includes('list')) return `worktree ${root}\0\0worktree ${alias}\0\0`;
      return '';
    });
    manager.createWorktreeSession('feature', root);
    expect(manager.cleanupWorktree('feature')).toBe(true);
    expect(manager.isWorktreeActive('feature')).toBe(false);
  });
});
