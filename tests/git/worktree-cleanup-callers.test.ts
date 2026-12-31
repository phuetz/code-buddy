import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { GitBridge } from '../../cowork/src/main/git/git-bridge';
import { ShadowWorkspace } from '../../src/speculative/shadow-workspace.js';
import { removeWorktreeSafely } from '../../src/git/safe-worktree-removal.js';

vi.mock('../../src/git/safe-worktree-removal.js', () => ({ removeWorktreeSafely: vi.fn() }));
vi.mock('../../cowork/src/main/utils/logger', () => ({ logWarn: vi.fn() }));

describe('worktree cleanup entry points retain refused data', () => {
  it('Cowork refuses force and reports a checked-cleanup failure', () => {
    const bridge = new GitBridge();
    vi.spyOn(bridge, 'getRepoRoot').mockReturnValue(path.resolve('repo'));
    vi.mocked(removeWorktreeSafely).mockImplementation(() => { throw new Error('ignored files'); });
    expect(bridge.removeWorktree('repo', 'target', true)).toMatchObject({ success: false });
    expect(removeWorktreeSafely).not.toHaveBeenCalled();
    expect(bridge.removeWorktree('repo', 'target')).toMatchObject({ success: false, error: 'ignored files' });
    vi.restoreAllMocks();
    vi.mocked(removeWorktreeSafely).mockReset();
  });

  it('Shadow clean keeps the origin record and never falls back to recursive deletion', async () => {
    const workspace = new ShadowWorkspace(path.resolve('repo'));
    const internals = workspace as unknown as {
      resolveRepoRoot: () => Promise<{ ok: boolean; root: string }>;
      isWorktree: () => Promise<boolean>;
      removeOrigin: () => Promise<void>;
    };
    vi.spyOn(internals, 'resolveRepoRoot').mockResolvedValue({ ok: true, root: path.resolve('repo') });
    vi.spyOn(internals, 'isWorktree').mockResolvedValue(true);
    const removeOrigin = vi.spyOn(internals, 'removeOrigin').mockResolvedValue();
    vi.mocked(removeWorktreeSafely).mockImplementation(() => { throw new Error('untracked files'); });
    expect(await workspace.clean()).toMatchObject({ removed: false, detail: expect.stringContaining('retained') });
    expect(removeOrigin).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    vi.mocked(removeWorktreeSafely).mockReset();
  });
});
