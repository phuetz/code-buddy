import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock child_process before importing agent-tools
// execFileSync : sonde des filtres de git-safety (voir tests/helpers/git-filter-probe.ts).
vi.mock('child_process', async () => {
  const { execFileSyncWithoutGitFilters } = await import('../../helpers/git-filter-probe.js');
  return { execSync: vi.fn(), execFileSync: vi.fn(execFileSyncWithoutGitFilters) };
});

// Mock agent-memory-integration
vi.mock('../../../src/agent/multi-agent/agent-memory-integration.js', () => ({
  readAgentMemory: vi.fn().mockReturnValue(null),
  appendAgentMemory: vi.fn(),
}));

// Mock context-engine
vi.mock('../../../src/context/context-engine.js', () => ({}));

// Mock logger
vi.mock('../../../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../../src/git/safe-worktree-removal.js', () => ({ removeWorktreeSafely: vi.fn() }));
import { removeWorktreeSafely } from '../../../src/git/safe-worktree-removal.js';
import { execSync } from 'child_process';
import path from 'path';
import {
  agentEvents,
  consumeInput,
  listAgents,
  spawnAgent,
  closeAgent,
  resetAgentThreads,
  getAgent,
} from '../../../src/agent/multi-agent/agent-tools.js';
import { logger } from '../../../src/utils/logger.js';

const mockExecSync = vi.mocked(execSync);

describe('worktree isolation', () => {
  beforeEach(() => {
    resetAgentThreads();
    vi.clearAllMocks();
    vi.mocked(removeWorktreeSafely).mockReset();
    vi.stubEnv('CODEBUDDY_CLI_DEPTH', '0');
  });

  afterEach(() => vi.unstubAllEnvs());

  describe('spawnAgent with isolation: worktree', () => {
    it('calls git worktree add with correct branch name', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      const result = spawnAgent({ prompt: 'test', isolation: 'worktree' });

      expect('error' in result).toBe(false);
      const thread = result as ReturnType<typeof getAgent>;
      expect(thread).toBeDefined();

      const worktreeCall = mockExecSync.mock.calls.find(c =>
        typeof c[0] === 'string' && c[0].includes('worktree add'),
      );
      expect(worktreeCall).toBeDefined();
      expect(worktreeCall![0]).toMatch(/git .*worktree add/);
      expect(worktreeCall![0]).toMatch(/codebuddy\/agent\/agent-/);
    });

    it('sets worktreePath on the thread', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      const result = spawnAgent({ prompt: 'test', isolation: 'worktree' });
      expect('error' in result).toBe(false);

      const thread = result as { id: string; worktreePath?: string; worktreeBranch?: string };
      expect(thread.worktreePath).toBeDefined();
      expect(thread.worktreePath).toContain('worktrees');
      expect(thread.worktreePath).toContain(thread.id);
    });

    it('sets worktreeBranch on the thread', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      const result = spawnAgent({ prompt: 'test', isolation: 'worktree' });
      expect('error' in result).toBe(false);

      const thread = result as { id: string; worktreeBranch?: string };
      expect(thread.worktreeBranch).toBe(`codebuddy/agent/${thread.id}`);
    });

    it('places worktree inside .codebuddy/worktrees/<agentId>', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      const result = spawnAgent({ prompt: 'test', isolation: 'worktree' });
      expect('error' in result).toBe(false);

      const thread = result as { id: string; worktreePath?: string };
      const expected = path.join(process.cwd(), '.codebuddy', 'worktrees', thread.id);
      expect(thread.worktreePath).toBe(expected);
    });

    it('logs info when worktree is created successfully', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      spawnAgent({ prompt: 'test', isolation: 'worktree' });

      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('isolated worktree at'),
      );
    });

    it('refuses to start or queue an agent when git worktree add fails', () => {
      mockExecSync.mockImplementation((cmd: unknown) => {
        if (typeof cmd === 'string' && cmd.includes('worktree add')) {
          throw new Error('not a git repository');
        }
        return '' as unknown as Buffer;
      });

      const onSpawn = vi.fn();
      agentEvents.on('spawn', onSpawn);
      try {
        const result = spawnAgent({ prompt: 'test', isolation: 'worktree', yield: true });

        expect.soft(result).toEqual({ error: expect.stringMatching(/worktree.*failed/i) });
        expect.soft(listAgents()).toEqual([]);
        expect.soft(consumeInput('agent-1')).toBeNull();
        expect.soft(process.env.CODEBUDDY_CLI_DEPTH).toBe('0');
        expect(onSpawn).not.toHaveBeenCalled();
      } finally {
        agentEvents.off('spawn', onSpawn);
      }
    });

    it('logs a warning on worktree creation failure', () => {
      mockExecSync.mockImplementation((cmd: unknown) => {
        if (typeof cmd === 'string' && cmd.includes('worktree add')) {
          throw new Error('fatal: not a git repository');
        }
        return '' as unknown as Buffer;
      });

      spawnAgent({ prompt: 'test', isolation: 'worktree' });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('worktree creation failed'),
        expect.any(Object),
      );
    });

    it('does not call git worktree add when isolation is not set', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      spawnAgent({ prompt: 'test' });

      const worktreeCall = mockExecSync.mock.calls.find(c =>
        typeof c[0] === 'string' && c[0].includes('worktree add'),
      );
      expect(worktreeCall).toBeUndefined();
    });

    it('thread has no worktreePath when isolation is not set', () => {
      const result = spawnAgent({ prompt: 'test' });
      expect('error' in result).toBe(false);

      const thread = result as { worktreePath?: string };
      expect(thread.worktreePath).toBeUndefined();
    });

    it('works correctly alongside yield=true', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);

      const result = spawnAgent({ prompt: 'test', isolation: 'worktree', yield: true });
      expect('error' in result).toBe(false);
      expect((result as { __yield?: boolean }).__yield).toBe(true);

      const thread = result as { worktreePath?: string };
      expect(thread.worktreePath).toBeDefined();
    });
  });

  describe('closeAgent with worktree', () => {
    it('uses checked cleanup and keeps the recovery branch', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);
      const thread = spawnAgent({ prompt: 'test', isolation: 'worktree' }) as { id: string; worktreePath: string };
      vi.clearAllMocks();
      expect(closeAgent(thread.id)).toBe(true);
      expect(removeWorktreeSafely).toHaveBeenCalledWith(process.cwd(), thread.worktreePath);
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(getAgent(thread.id)?.status).toBe('closed');
    });

    it('retains dirty or unavailable worktrees and the agent slot without auto-commit', () => {
      mockExecSync.mockReturnValue('' as unknown as Buffer);
      const thread = spawnAgent({ prompt: 'test', isolation: 'worktree' }) as { id: string };
      vi.clearAllMocks();
      vi.mocked(removeWorktreeSafely).mockImplementation(() => { throw new Error('local files'); });
      expect(closeAgent(thread.id)).toBe(false);
      expect(getAgent(thread.id)?.status).toBe('running');
      expect(mockExecSync).not.toHaveBeenCalled();
    });

    it('closes an ordinary agent without Git cleanup', () => {
      const thread = spawnAgent({ prompt: 'test' }) as { id: string };
      expect(closeAgent(thread.id)).toBe(true);
      expect(removeWorktreeSafely).not.toHaveBeenCalled();
    });
  });
});
