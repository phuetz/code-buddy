import { withGitSafety } from '../utils/git-safety.js';
/**
 * Worktree Multi-Session Manager
 *
 * Links git worktrees to Code Buddy sessions for parallel branch work.
 * Singleton pattern for global coordination.
 */

import { execFileSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { logger } from '../utils/logger.js';
import { removeWorktreeSafely } from './safe-worktree-removal.js';

// ============================================================================
// Types
// ============================================================================

export interface WorktreeSession {
  branch: string;
  worktreePath: string;
  sessionId: string;
  createdAt: number;
  repoRoot: string;
}

// ============================================================================
// WorktreeSessionManager
// ============================================================================

export class WorktreeSessionManager {
  private static instance: WorktreeSessionManager | null = null;
  private sessions: Map<string, WorktreeSession> = new Map();

  constructor() {
    logger.debug('WorktreeSessionManager initialized');
  }

  static getInstance(): WorktreeSessionManager {
    if (!WorktreeSessionManager.instance) {
      WorktreeSessionManager.instance = new WorktreeSessionManager();
    }
    return WorktreeSessionManager.instance;
  }

  static resetInstance(): void {
    WorktreeSessionManager.instance = null;
  }

  createWorktreeSession(branch: string, basePath: string): WorktreeSession {
    execFileSync('git', withGitSafety(['check-ref-format', '--branch', branch], basePath), { cwd: basePath, stdio: 'pipe' });
    const worktreePath = path.join(basePath, '.worktrees', branch);

    // Create the worktree directory
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

    try {
      execFileSync('git', withGitSafety(['worktree', 'add', '--', worktreePath, branch], basePath), {
        cwd: basePath,
        stdio: 'pipe',
      });
    } catch (_err) {
      // If worktree already exists or branch doesn't exist, create with -b
      try {
        execFileSync('git', withGitSafety(['worktree', 'add', '-b', branch, '--', worktreePath], basePath), {
          cwd: basePath,
          stdio: 'pipe',
        });
      } catch (innerErr) {
        logger.warn(`Failed to create worktree for ${branch}`);
        throw innerErr;
      }
    }

    const session: WorktreeSession = {
      branch,
      worktreePath,
      sessionId: `wt-${branch}-${Date.now()}`,
      createdAt: Date.now(),
      repoRoot: path.resolve(basePath),
    };

    this.sessions.set(branch, session);
    logger.info(`Worktree session created: ${branch} at ${worktreePath}`);
    return session;
  }

  listWorktreeSessions(): WorktreeSession[] {
    return Array.from(this.sessions.values());
  }

  getSessionForWorktree(worktreePath: string): WorktreeSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.worktreePath === worktreePath) {
        return session;
      }
    }
    return undefined;
  }

  cleanupWorktree(branch: string): boolean {
    const session = this.sessions.get(branch);
    if (!session) return false;

    try {
      removeWorktreeSafely(session.repoRoot, session.worktreePath);
    } catch (error) {
      logger.warn(`Failed to remove worktree for ${branch}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }

    this.sessions.delete(branch);
    logger.info(`Worktree session cleaned up: ${branch}`);
    return true;
  }

  isWorktreeActive(branch: string): boolean {
    return this.sessions.has(branch);
  }
}
