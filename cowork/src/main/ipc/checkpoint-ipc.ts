/**
 * `checkpoint.*` IPC — « Undo this turn » per SESSION (plan Cowork 2.4, step E8), plus a git-commit
 * `compare` delegated to the {@link getGitBridge} singleton.
 *
 * Every timeline call names its session. The id is validated here, resolved to the session's
 * working directory by the main-process SessionManager, and handed to the session-aware ghost
 * snapshot engine — the SAME module instance the engine runner records turns with
 * (`loadCoreModule`, cached), so the timeline the renderer sees is the one the turns were written
 * to. A missing, malformed or unknown id is an error: there is no fallback to a global timeline or
 * to `process.cwd()` (before E8 every call went to the manager of Electron's own cwd, which never
 * held a Cowork turn).
 *
 * @module main/ipc/checkpoint-ipc
 */

import { ipcMain } from 'electron';
import { getGitBridge } from '../git/git-bridge';
import { loadCoreModule } from '../utils/core-loader';
import { logError } from '../utils/logger';

/** Session fields the checkpoint contract needs, read from the main-process source of truth. */
export interface CheckpointSessionRef {
  id: string;
  cwd?: string;
}

export interface CheckpointIpcDeps {
  /** Session by id, or null when unknown. */
  getSession: (sessionId: string) => CheckpointSessionRef | null;
}

/** Failures decided here, before the engine is reached. */
export type CheckpointContractFailure = 'invalid-session' | 'unknown-session' | 'no-workspace' | 'engine-unavailable';

interface SessionTurnView {
  id: string;
  sessionId: string;
  description: string;
  turn: number;
  startedAt: number;
  endedAt?: number;
  state: 'running' | 'applied' | 'undone' | 'recovery-required';
  files: string[];
  beforeCommit: string;
  afterCommit?: string;
}

interface SessionTimelineView {
  sessionId: string;
  workspace: string;
  tracked: boolean | null;
  turns: SessionTurnView[];
  canUndo: boolean;
  canRedo: boolean;
  undoTarget: SessionTurnView | null;
  redoTarget: SessionTurnView | null;
  undoBlockedBy: string | null;
  redoBlockedBy: string | null;
}

type SessionTurnResult =
  | { ok: true; op: 'undo' | 'redo'; turn: SessionTurnView; files: string[] }
  | { ok: false; op: 'undo' | 'redo'; reason: string; turn?: SessionTurnView; files?: string[]; message?: string };

interface SessionGhostManager {
  getSessionTimeline(sessionId: string): SessionTimelineView;
  undoSessionTurn(sessionId: string): Promise<SessionTurnResult>;
  redoSessionTurn(sessionId: string): Promise<SessionTurnResult>;
  restoreSessionTurn(
    sessionId: string,
    turnId: string,
  ): Promise<{ ok: boolean; undone: SessionTurnView[]; failure?: SessionTurnResult }>;
}

interface GhostSnapshotModule {
  getSessionGhostSnapshotManager?: (sessionId: string, cwd: string) => SessionGhostManager;
}

type Resolved =
  | { ok: true; sessionId: string; manager: SessionGhostManager }
  | { ok: false; reason: CheckpointContractFailure };

const SESSION_ID_MAX = 256;

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= SESSION_ID_MAX;
}

export function registerCheckpointIpcHandlers(deps: CheckpointIpcDeps): void {
  const resolveSession = async (sessionId: unknown): Promise<Resolved> => {
    if (!isSessionId(sessionId)) return { ok: false, reason: 'invalid-session' };
    const session = deps.getSession(sessionId);
    if (!session || session.id !== sessionId) return { ok: false, reason: 'unknown-session' };
    if (!session.cwd) return { ok: false, reason: 'no-workspace' };
    const mod = await loadCoreModule<GhostSnapshotModule>('checkpoints/ghost-snapshot.js');
    if (!mod?.getSessionGhostSnapshotManager) return { ok: false, reason: 'engine-unavailable' };
    return { ok: true, sessionId, manager: mod.getSessionGhostSnapshotManager(sessionId, session.cwd) };
  };

  ipcMain.handle('checkpoint.list', async (_event, sessionId: unknown) => {
    try {
      const resolved = await resolveSession(sessionId);
      if (!resolved.ok) return { ok: false, reason: resolved.reason };
      return { ok: true, timeline: resolved.manager.getSessionTimeline(resolved.sessionId) };
    } catch (err) {
      logError('[checkpoint.list] failed:', err);
      return { ok: false, reason: 'error' };
    }
  });

  for (const op of ['undo', 'redo'] as const) {
    ipcMain.handle(`checkpoint.${op}`, async (_event, sessionId: unknown) => {
      try {
        const resolved = await resolveSession(sessionId);
        if (!resolved.ok) return { ok: false, op, reason: resolved.reason };
        return op === 'undo'
          ? await resolved.manager.undoSessionTurn(resolved.sessionId)
          : await resolved.manager.redoSessionTurn(resolved.sessionId);
      } catch (err) {
        logError(`[checkpoint.${op}] failed:`, err);
        return { ok: false, op, reason: 'error' };
      }
    });
  }

  ipcMain.handle('checkpoint.restore', async (_event, sessionId: unknown, turnId: unknown) => {
    try {
      const resolved = await resolveSession(sessionId);
      if (!resolved.ok) return { ok: false, undone: [], reason: resolved.reason };
      if (typeof turnId !== 'string' || !turnId) return { ok: false, undone: [], reason: 'invalid-turn' };
      return await resolved.manager.restoreSessionTurn(resolved.sessionId, turnId);
    } catch (err) {
      logError('[checkpoint.restore] failed:', err);
      return { ok: false, undone: [], reason: 'error' };
    }
  });

  ipcMain.handle(
    'checkpoint.compare',
    async (_event, cwd: string, fromCommit: string, toCommit: string) => {
      try {
        if (!cwd || !fromCommit || !toCommit) return [];
        return getGitBridge().compareCommits(cwd, fromCommit, toCommit);
      } catch (err) {
        logError('[checkpoint.compare] failed:', err);
        return [];
      }
    }
  );
}
