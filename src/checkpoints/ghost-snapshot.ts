import { withGitSafety } from '../utils/git-safety.js';
/**
 * Ghost Snapshots — Git-based automatic workspace undo
 *
 * Before each agent turn, creates an automatic Git commit capturing
 * the workspace state. Enables single-command undo to any previous turn.
 *
 * Captures with a private temporary index and commit-tree. Only the dedicated
 * snapshot refs and Git objects are written; user HEAD/index are never changed.
 *
 * Isolation idea: Google Gemini CLI's shadow Git service (Apache-2.0).
 * Implemented independently; no upstream code copied. The current Codex
 * revision studied on 2026-10-13 no longer produces its historical snapshots.
 * Session turns (Cowork, plan 2.4 step E8). A snapshot taken with a `sessionId` opens a TURN of
 * that session; `completeTurn()` captures the state at its end. `undoSessionTurn(sessionId)` then
 * reverts exactly the files that turn changed (inside the manager's workspace) back to their
 * content before the turn, and `redoSessionTurn(sessionId)` re-applies them. Both refuse instead of
 * guessing: a file changed since the turn ended (conflict), another turn still running in the same
 * workspace, or another session's turn overlapping this one. Snapshots are written with git
 * plumbing on a temporary index: the user's index, HEAD and branch are never touched.
 *
 * Workspaces are identified PHYSICALLY (E8, reprises 1 and 2): `/d`, `/d/`, `/d/.`, a symbolic link
 * to `/d`, and `link/..` where the system resolves it, all share one manager. The guard and the event
 * counter span EVERY manager, filtered by physical overlap (same folder, or one inside the other): a
 * turn at the root and a turn in a sub-folder see each other, even when the sub-folder is a git
 * repository of its own nested in the parent. Operations are serialized per outermost git repository.
 * Before, a path string or a nested repository had its own guard: undoing B could revert A's file
 * and report a success.
 */

import { execFile } from 'child_process';
import { existsSync, realpathSync } from 'fs';
import { copyFile, lstat, rename, mkdir, writeFile, mkdtemp, readdir, rm, rmdir } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'path';
import { promisify } from 'util';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);

/** Git ref namespace for ghost snapshots */
const GHOST_REF_PREFIX = 'refs/codebuddy/ghost/';

/** Maximum time for a ghost snapshot operation (ms) */
const SNAPSHOT_TIMEOUT_MS = 240_000;

/** Maximum number of ghost snapshots to keep */
const MAX_GHOST_SNAPSHOTS = 50;

/** Ghost commits must not depend on the user's git identity being configured. */
const GHOST_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: 'Code Buddy',
  GIT_AUTHOR_EMAIL: 'ghost@codebuddy.invalid',
  GIT_COMMITTER_NAME: 'Code Buddy',
  GIT_COMMITTER_EMAIL: 'ghost@codebuddy.invalid',
};

/** Paths passed per git invocation (keeps argv far below OS limits). */
const PATH_CHUNK = 200;

// ============================================================================
// Types
// ============================================================================

export interface GhostSnapshot {
  /** Absent on legacy snapshots whose blobs were normalized by Git. */
  rawBytes?: boolean;
  /** Unique snapshot ID (ISO timestamp) */
  id: string;
  /** Git commit hash */
  commitHash: string;
  /** Human-readable description */
  description: string;
  /** Timestamp */
  timestamp: Date;
  /** Turn number */
  turn: number;
  /** Session whose turn this snapshot opened (Cowork). */
  sessionId?: string;
}

export interface CreateSnapshotOptions {
  /** Opens a turn of this session: it becomes undoable once `completeTurn()` ran. */
  sessionId?: string;
}

export type SessionTurnState = 'running' | 'applied' | 'undone' | 'recovery-required';

/** Public view of one session turn. */
export interface SessionTurn {
  /** Id of the snapshot taken before the turn. */
  id: string;
  sessionId: string;
  description: string;
  /** 1-based ordinal within the session, in this workspace. */
  turn: number;
  startedAt: number;
  endedAt?: number;
  state: SessionTurnState;
  /** Files the turn changed, relative to the workspace (known once completed). */
  files: string[];
  beforeCommit: string;
  afterCommit?: string;
}

export interface SessionTimeline {
  sessionId: string;
  workspace: string;
  /** Whether the workspace is a git repository: `null` until the manager has checked it. */
  tracked: boolean | null;
  turns: SessionTurn[];
  canUndo: boolean;
  canRedo: boolean;
  /** The turn « Undo this turn » would revert (last applied turn of the session). */
  undoTarget: SessionTurn | null;
  /** The turn « Redo » would re-apply. */
  redoTarget: SessionTurn | null;
  /** Why the identified undo target cannot be undone now (`null` when it can, or when there is none). */
  undoBlockedBy: SessionTurnFailure | null;
  /** Same for the redo target. */
  redoBlockedBy: SessionTurnFailure | null;
}

export type SessionTurnFailure =
  | 'invalid-session'
  | 'not-git'
  | 'nothing-to-undo'
  | 'nothing-to-redo'
  | 'turn-running'
  | 'turn-incomplete'
  | 'workspace-busy'
  | 'concurrent-turn'
  | 'conflict'
  | 'error';

export type SessionTurnResult =
  | { ok: true; op: 'undo' | 'redo'; turn: SessionTurn; files: string[] }
  | {
      ok: false;
      op: 'undo' | 'redo';
      reason: SessionTurnFailure;
      turn?: SessionTurn;
      /** Conflicting files for `conflict`. */
      files?: string[];
      message?: string;
    };

interface TurnRecord {
  id: string;
  sessionId: string;
  description: string;
  ordinal: number;
  before: string;
  after?: string;
  startSeq: number;
  endSeq?: number;
  startedAt: number;
  endedAt?: number;
  state: SessionTurnState;
  files: string[];
}

// ============================================================================
// Ghost Snapshot Manager
// ============================================================================

export class GhostSnapshotManager {
  private cwd: string;
  private turnCounter = 0;
  private snapshots: GhostSnapshot[] = [];
  private redoStack: GhostSnapshot[] = [];
  private currentIndex = -1;
  private isGitRepo = false;
  private initialized = false;
  private initialization: Promise<boolean> | null = null;
  /** Session turns recorded in this workspace, in start order. */
  private turns: TurnRecord[] = [];

  constructor(cwd: string = process.cwd()) {
    this.cwd = canonicalWorkspace(cwd);
    _managers.add(this);
  }

  /** Workspace this manager snapshots. */
  get workspace(): string {
    return this.cwd;
  }

  /**
   * Initialize — check if we're in a git repo.
   */
  async initialize(): Promise<boolean> {
    if (this.initialized) return this.isGitRepo;
    this.initialization ??= this.git(['rev-parse', '--git-dir'])
      .then(async () => {
        // A repository that contains the HOME (dotfiles, or a `git init` in a parent folder) is not
        // a workspace: snapshotting it means `git add --all` over the whole HOME on the first-token
        // path (Cowork, 21/11: 240 s and gigabytes of objects). Skip it, once, with a warning.
        const top = (await this.tryGit(['rev-parse', '--show-toplevel']))?.trim();
        if (top && containsHome(top)) {
          logger.warn(`Ghost snapshots disabled: the Git repository ${top} contains the home directory`);
          return false;
        }
        this.isGitRepo = true;
        return true;
      })
      .catch(() => false)
      .finally(() => { this.initialized = true; });
    return this.initialization;
  }

  /**
   * Create a ghost snapshot before a turn.
   * Returns the snapshot info, or null if not in a git repo.
   *
   * With `options.sessionId`, the snapshot also opens a turn of that session (see
   * `completeTurn`, `undoSessionTurn`). The user's index, HEAD and branch are left untouched: the
   * commit is built on a temporary index (`git commit-tree`), referenced under
   * `refs/codebuddy/ghost/`.
   */
  async createSnapshot(description?: string, options: CreateSnapshotOptions = {}): Promise<GhostSnapshot | null> {
    return this.exclusive(() => this.createSnapshotNow(description, options));
  }

  private async createSnapshotNow(description: string | undefined, options: CreateSnapshotOptions): Promise<GhostSnapshot | null> {
    if (!await this.initialize()) return null;

    const turn = ++this.turnCounter;
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
    // Sanitize description: cap length, strip control chars
    const rawDesc = description ?? `Turn ${turn}`;
    // eslint-disable-next-line no-control-regex
    const desc = rawDesc.substring(0, 200).replace(/[\x00-\x1f\x7f]/g, '');

    try {
      // Even a clean tree can have different bytes from HEAD (eol, ident,
      // encoding or filters). Snapshot the actual worktree on every turn.
      const hash = await this.captureCommit(`[ghost] ${desc}`);
      await this.git(['update-ref', `${GHOST_REF_PREFIX}${id}`, hash]);

      const snapshot: GhostSnapshot = {
        id, commitHash: hash, description: desc, rawBytes: true,
        timestamp: new Date(), turn,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      };
      this.snapshots.push(snapshot);
      this.redoStack = [];
      this.currentIndex = this.snapshots.length - 1;
      if (options.sessionId) this.openTurn(snapshot, options.sessionId);

      await this.pruneSnapshots();

      logger.debug(`Ghost snapshot created: ${id} (${hash.substring(0, 8)})`);
      return snapshot;
    } catch (err) {
      logger.debug(`Ghost snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async pruneSnapshots(): Promise<void> {
    if (this.snapshots.length <= MAX_GHOST_SNAPSHOTS) return;
    const toRemove = this.snapshots.splice(0, this.snapshots.length - MAX_GHOST_SNAPSHOTS);
    this.currentIndex = this.snapshots.length - 1;
    const removed = new Set(toRemove.map((s) => s.id));
    // A turn whose « before » snapshot is gone cannot be reverted any more.
    this.turns = this.turns.filter((t) => !removed.has(t.id) || t.state === 'running');
    for (const old of toRemove) {
      for (const ref of [old.id, `${old.id}-after`, `${old.id}-pre-undo`]) {
        try {
          await this.git(['update-ref', '-d', `${GHOST_REF_PREFIX}${ref}`]);
        } catch { /* best effort: the clean-workspace snapshot has no ref */ }
      }
    }
  }

  // ==========================================================================
  // Session turns (Cowork « Undo this turn »)
  // ==========================================================================

  private openTurn(snapshot: GhostSnapshot, sessionId: string): void {
    // New work in this session invalidates its redo history (editor semantics).
    this.turns = this.turns.filter((t) => !(t.sessionId === sessionId && t.state === 'undone'));
    const ordinal = this.turns.filter((t) => t.sessionId === sessionId).length + 1;
    this.turns.push({
      id: snapshot.id,
      sessionId,
      description: snapshot.description,
      ordinal,
      before: snapshot.commitHash,
      startSeq: ++_seq,
      startedAt: snapshot.timestamp.getTime(),
      state: 'running',
      files: [],
    });
  }

  /**
   * Close the turn opened by `snapshotId`: capture the workspace at the end of the turn and the
   * files it changed. Never throws; a failed capture leaves the turn non-undoable
   * (`turn-incomplete`) rather than guessing its content.
   */
  async completeTurn(snapshotId: string): Promise<SessionTurn | null> {
    return this.exclusive(async () => {
      const record = this.turns.find((t) => t.id === snapshotId);
      if (!record || record.state !== 'running') return null;
      record.endSeq = ++_seq;
      record.endedAt = Date.now();
      record.state = 'applied';
      try {
        const after = await this.captureCommit(`[ghost] after ${record.description}`);
        await this.git(['update-ref', `${GHOST_REF_PREFIX}${record.id}-after`, after]);
        record.files = await this.changedPaths(record.before, after);
        record.after = after;
      } catch (err) {
        logger.debug(`Ghost turn completion failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return toTurnView(record);
    });
  }

  /** Timeline of one session in this workspace. Pure read, no git command. */
  getSessionTimeline(sessionId: string): SessionTimeline {
    const undoTarget = this.undoTargetOf(sessionId);
    const redoTarget = this.redoTargetOf(sessionId);
    // Same checks, same order as undoSessionTurn / redoSessionTurn: the reason shown is the one a click returns.
    const undoBlockedBy: SessionTurnFailure | null = !undoTarget
      ? null
      : undoTarget.state === 'running'
        ? 'turn-running'
        : this.guard(undoTarget) ?? (!undoTarget.after ? 'turn-incomplete' : null);
    const redoBlockedBy: SessionTurnFailure | null = !redoTarget
      ? null
      : this.guard(redoTarget) ?? (!redoTarget.after ? 'turn-incomplete' : null);
    return {
      sessionId,
      workspace: this.cwd,
      tracked: this.initialized ? this.isGitRepo : null,
      turns: this.turns.filter((t) => t.sessionId === sessionId).map(toTurnView),
      canUndo: Boolean(undoTarget && !undoBlockedBy),
      canRedo: Boolean(redoTarget && !redoBlockedBy),
      undoTarget: undoTarget ? toTurnView(undoTarget) : null,
      redoTarget: redoTarget ? toTurnView(redoTarget) : null,
      undoBlockedBy,
      redoBlockedBy,
    };
  }

  /** Most recent turn start of a session in this workspace, or null. */
  lastTurnStartedAt(sessionId: string): number | null {
    let at: number | null = null;
    for (const t of this.turns) if (t.sessionId === sessionId && (at === null || t.startedAt > at)) at = t.startedAt;
    return at;
  }

  /**
   * Revert the last applied turn of `sessionId`: every file it changed in this workspace goes back
   * to its content before the turn (created files are removed). Other sessions' files are not
   * touched. Refuses — and changes nothing — when a file changed since the turn ended.
   */
  async undoSessionTurn(sessionId: string): Promise<SessionTurnResult> {
    return this.exclusive(async () => {
      if (!isValidSessionId(sessionId)) return turnFailure('undo', 'invalid-session');
      if (!await this.initialize()) return turnFailure('undo', 'not-git');
      const target = this.undoTargetOf(sessionId);
      if (!target) return turnFailure('undo', 'nothing-to-undo');
      const view = toTurnView(target);
      if (target.state === 'running') return turnFailure('undo', 'turn-running', view);
      const blocked = this.guard(target);
      if (blocked) return turnFailure('undo', blocked, view);
      if (!target.after) return turnFailure('undo', 'turn-incomplete', view);
      try {
        if (target.files.length > 0) {
          const current = await this.captureCommit(`[ghost] before undo ${target.description}`);
          await this.git(['update-ref', `${GHOST_REF_PREFIX}${target.id}-pre-undo`, current]);
          const conflicts = await this.changedPaths(target.after, current, target.files);
          if (conflicts.length > 0) return { ok: false, op: 'undo', reason: 'conflict', turn: view, files: conflicts };
          await this.applyFiles(target, current, target.before);
        }
        target.state = 'undone';
        logger.info(`Undid session turn ${target.id} (${target.files.length} file(s))`);
        return { ok: true, op: 'undo', turn: toTurnView(target), files: [...target.files] };
      } catch (err) {
        return turnFailure('undo', 'error', toTurnView(target), err instanceof Error ? err.message : String(err));
      }
    });
  }

  /** Re-apply the most recently undone turn of `sessionId` (same guards as undo). */
  async redoSessionTurn(sessionId: string): Promise<SessionTurnResult> {
    return this.exclusive(async () => {
      if (!isValidSessionId(sessionId)) return turnFailure('redo', 'invalid-session');
      if (!await this.initialize()) return turnFailure('redo', 'not-git');
      const target = this.redoTargetOf(sessionId);
      if (!target) return turnFailure('redo', 'nothing-to-redo');
      const view = toTurnView(target);
      const blocked = this.guard(target);
      if (blocked) return turnFailure('redo', blocked, view);
      if (!target.after) return turnFailure('redo', 'turn-incomplete', view);
      try {
        if (target.files.length > 0) {
          const current = await this.captureCommit(`[ghost] before redo ${target.description}`);
          const conflicts = await this.changedPaths(target.before, current, target.files);
          if (conflicts.length > 0) return { ok: false, op: 'redo', reason: 'conflict', turn: view, files: conflicts };
          await this.applyFiles(target, current, target.after);
        }
        target.state = 'applied';
        logger.info(`Redid session turn ${target.id} (${target.files.length} file(s))`);
        return { ok: true, op: 'redo', turn: toTurnView(target), files: [...target.files] };
      } catch (err) {
        return turnFailure('redo', 'error', toTurnView(target), err instanceof Error ? err.message : String(err));
      }
    });
  }

  /**
   * Go back to the state before turn `turnId` of `sessionId`, by undoing that session's turns one
   * by one from the last. Stops at the first refusal and reports what was undone.
   */
  async restoreSessionTurn(
    sessionId: string,
    turnId: string,
  ): Promise<{ ok: boolean; undone: SessionTurn[]; failure?: SessionTurnResult }> {
    const undone: SessionTurn[] = [];
    const record = this.turns.find((t) => t.id === turnId && t.sessionId === sessionId);
    if (!record) {
      return { ok: false, undone, failure: turnFailure('undo', isValidSessionId(sessionId) ? 'nothing-to-undo' : 'invalid-session') };
    }
    while (record.state !== 'undone') {
      const result = await this.undoSessionTurn(sessionId);
      if (!result.ok) return { ok: false, undone, failure: result };
      undone.push(result.turn);
    }
    return { ok: true, undone };
  }

  /** Last turn of the session that is not undone (running or applied). */
  private undoTargetOf(sessionId: string): TurnRecord | null {
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const t = this.turns[i]!;
      if (t.sessionId === sessionId && t.state !== 'undone') return t;
    }
    return null;
  }

  /** Earliest undone turn after the session's last non-undone one. */
  private redoTargetOf(sessionId: string): TurnRecord | null {
    const own = this.turns.filter((t) => t.sessionId === sessionId);
    let lastLive = -1;
    own.forEach((t, i) => { if (t.state !== 'undone') lastLive = i; });
    return own.slice(lastLive + 1).find((t) => t.state === 'undone') ?? null;
  }

  /**
   * Turns of OTHER sessions in this workspace — or in any workspace that contains it or lies inside
   * it, whatever repository it belongs to — make the attribution of a turn's files unreliable: one
   * still running (it would absorb the revert), or one that overlapped the turn in time.
   */
  private guard(target: TurnRecord): SessionTurnFailure | null {
    if (this.turns.some(t => t.state === 'recovery-required')) return 'turn-incomplete';
    const others = [..._managers]
      .filter((member) => workspacesOverlap(member.cwd, this.cwd))
      .flatMap((member) => member.turns)
      .filter((t) => t.sessionId !== target.sessionId);
    if (others.some((t) => t.state === 'running')) return 'workspace-busy';
    const end = target.endSeq ?? Number.POSITIVE_INFINITY;
    const overlaps = others.some((t) => t.startSeq < end && (t.endSeq ?? Number.POSITIVE_INFINITY) > target.startSeq);
    return overlaps ? 'concurrent-turn' : null;
  }

  // ==========================================================================
  // Git plumbing (never touches the user's index, HEAD or branch)
  // ==========================================================================

  /** Give this operation its own highest-priority info/attributes, leaving
   * the repository's rules intact. Reuse its object database, config and
   * ignore rules. No checkout or modification of the real index is needed. */
  private async rawIndex<T>(run: (env: NodeJS.ProcessEnv, root: string, head?: string) => Promise<T>): Promise<T> {
    const scratch = await mkdtemp(path.join(tmpdir(), 'codebuddy-ghost-'));
    try {
      // One fresh lookup per operation. --revs-only omits HEAD on unborn
      // branches. No cache survives a checkout, worktree move or repo change.
      const metadata = await this.git(['rev-parse', '--path-format=absolute',
        '--show-toplevel', '--git-common-dir', '--git-path', 'objects', '--revs-only', 'HEAD']);
      const [root, common, objects, head, extra] = metadata.trimEnd().split(/\r?\n/);
      if (!root || !common || !objects || extra || containsHome(root)) {
        throw new Error('Invalid snapshot workspace');
      }
      const info = join(scratch, 'info');
      await mkdir(info);
      await mkdir(join(scratch, 'refs'));
      await writeFile(join(scratch, 'HEAD'), 'ref: refs/heads/ghost\n');
      await writeFile(join(info, 'attributes'), '* -text -crlf -filter -ident !eol !working-tree-encoding\n');
      const exclude = join(common, 'info', 'exclude');
      if (existsSync(exclude)) await copyFile(exclude, join(info, 'exclude'));
      const config = join(common, 'config').replaceAll('\\', '/');
      await writeFile(join(scratch, 'config'), '[include]\npath = ' + JSON.stringify(config) + '\n');
      return await run({
        GIT_DIR: scratch,
        GIT_WORK_TREE: root,
        GIT_INDEX_FILE: join(scratch, 'index'),
        GIT_OBJECT_DIRECTORY: objects,
        GIT_LITERAL_PATHSPECS: '1',
      }, root, head);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /** Commit of the whole worktree (tracked + untracked, minus ignored), built on a temporary index. */
  private async captureCommit(message: string): Promise<string> {
    return this.rawIndex(async (env, root, head) => {
      if (head) await this.git(['read-tree', head], env);
      await this.git(['-C', root, 'add', '--all', '--', '.'], env);
      const tree = (await this.git(['write-tree'], env)).trim();
      const args = ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', message];
      return (await this.git(args, GHOST_IDENTITY_ENV)).trim();
    });
  }

  /** Paths (relative to the workspace, inside it) that differ between two commits. */
  private async changedPaths(from: string, to: string, limit?: string[]): Promise<string[]> {
    const base = ['diff', '--name-only', '--no-renames', '-z', '--relative', from, to];
    if (!limit) return splitNul(await this.git(base));
    const out: string[] = [];
    for (let i = 0; i < limit.length; i += PATH_CHUNK) {
      out.push(...splitNul(await this.git([...base, '--', ...limit.slice(i, i + PATH_CHUNK)], { GIT_LITERAL_PATHSPECS: '1' })));
    }
    return out;
  }

  /** Materialize the destination privately. Journal each rename so that an
   * interrupted checkout can be reversed without another Git operation. */
  private async applyFiles(target: TurnRecord, current: string, commit: string): Promise<void> {
    const { files } = target;
    const paths = new Set(files);
    const remove = new Set<string>();
    const restore = new Set<string>();
    for (let i = 0; i < files.length; i += PATH_CHUNK) {
      const changes = splitNul(await this.git([
        'diff', '--name-status', '--no-renames', '--relative', '-z', current, commit,
        '--', ...files.slice(i, i + PATH_CHUNK),
      ], { GIT_LITERAL_PATHSPECS: '1' }));
      for (let j = 0; j < changes.length; j += 2) {
        const status = changes[j];
        const file = changes[j + 1]!;
        if (!paths.has(file)) continue; // a directory pathspec can match siblings
        if (!isInside(resolve(this.cwd, file), this.cwd) || !status || !/^[ADMT]$/.test(status)) {
          throw new Error('Invalid snapshot change');
        }
        if (status !== 'A') remove.add(file);
        if (status !== 'D') restore.add(file);
      }
    }
    const scratch = await mkdtemp(join(this.cwd, '.codebuddy-restore-'));
    const backup = join(scratch, 'before');
    const staged = join(scratch, 'after');
    const saved: string[] = [];
    const installed: string[] = [];
    let keepBackup = false;
    try {
      if (restore.size) {
        await this.rawIndex(async (env, root) => {
          const prefix = staged.split(sep).join('/') + '/';
          const names = [...restore];
          await this.git(['read-tree', commit], env);
          for (let i = 0; i < names.length; i += PATH_CHUNK) {
            await this.git(['checkout-index', '--prefix=' + prefix, '--', ...names.slice(i, i + PATH_CHUNK)], env);
          }
          // checkout-index prefixes repository-relative paths, even from a subdirectory.
          const source = join(staged, relative(root, this.cwd));
          for (const file of names) {
            if ((await lstat(join(source, file))).isDirectory()) throw new Error('Cannot restore a submodule');
          }
          await this.replaceFiles(remove, restore, source, backup, saved, installed);
        });
      } else {
        await this.replaceFiles(remove, restore, staged, backup, saved, installed);
      }
    } catch (error) {
      try {
        for (const file of installed.reverse()) {
          const dest = join(this.cwd, file);
          await rename(dest, join(scratch, randomUUID()));
          await this.pruneEmptyDirs(dirname(dest));
        }
        for (const file of saved.reverse()) {
          const dest = join(this.cwd, file);
          await mkdir(dirname(dest), { recursive: true });
          await rename(join(backup, file), dest);
        }
      } catch (rollback) {
        keepBackup = true;
        target.state = 'recovery-required';
        throw new Error(`Rollback incomplete. Snapshot backup: ${scratch}. ${String(rollback)}`);
      }
      throw error;
    } finally {
      if (!keepBackup) await rm(scratch, { recursive: true, force: true }).catch(err =>
        logger.warn('Could not clean up snapshot staging directory', { scratch, error: String(err) }));
    }
  }

  private async replaceFiles(
    remove: Set<string>, restore: Set<string>, source: string, backup: string,
    saved: string[], installed: string[],
  ): Promise<void> {
    for (const file of remove) {
      const dest = join(this.cwd, file);
      if ((await lstat(dest)).isDirectory()) throw new Error('Cannot move a workspace directory');
      await mkdir(dirname(join(backup, file)), { recursive: true });
      await rename(dest, join(backup, file));
      saved.push(file);
      await this.pruneEmptyDirs(dirname(dest));
    }
    for (const file of restore) {
      const dest = join(this.cwd, file);
      // A file ignored by Git can still obstruct the destination. Never
      // overwrite it or follow a directory symlink outside the workspace.
      if (canonicalWorkspace(dirname(dest)) !== dirname(dest)) throw new Error('Unexpected parent link');
      const existing = await lstat(dest).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return undefined;
      });
      if (existing) throw new Error(`Occupied snapshot destination: ${file}`);
      await mkdir(dirname(dest), { recursive: true });
      await rename(join(source, file), dest);
      installed.push(file);
    }
  }

  /** Remove directories left empty by a reverted creation, up to (excluding) the workspace. */
  private async pruneEmptyDirs(dir: string): Promise<void> {
    let current = dir;
    while (isInside(current, this.cwd)) {
      try {
        if ((await readdir(current)).length > 0) return;
        await rmdir(current);
      } catch {
        return;
      }
      current = dirname(current);
    }
  }

  /**
   * Run serialized: snapshots, completions, undo and redo never interleave in one repository, nested
   * repositories included. The group is looked up at each call: a parent repository created after
   * this manager joins the same queue from then on.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const group = workspaceGroupOf(this.cwd);
    const run = group.queue.then(fn, fn);
    group.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Restore workspace to a ghost snapshot.
   */
  async restoreSnapshot(snapshotId: string): Promise<boolean> {
    if (!this.isGitRepo) return false;

    const snapshot = this.snapshots.find(s => s.id === snapshotId);
    if (!snapshot) {
      logger.debug(`Ghost snapshot not found: ${snapshotId}`);
      return false;
    }

    try {
      const args = ['restore', '--source', snapshot.commitHash, '--worktree', '--', '.'];
      if (snapshot.rawBytes) {
        await this.rawIndex(async env => {
          await this.git(['read-tree', snapshot.commitHash], env);
          await this.git(args, env);
        });
      } else {
        await this.git(args);
      }
      logger.info(`Restored ghost snapshot: ${snapshotId} (turn ${snapshot.turn})`);
      return true;
    } catch (err) {
      logger.debug(`Ghost restore failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Undo to the last ghost snapshot (most recent before current turn).
   * Pushes the current snapshot onto the redo stack before restoring.
   */
  async undoLastTurn(): Promise<GhostSnapshot | null> {
    if (this.snapshots.length === 0 || this.currentIndex < 0) return null;

    const current = this.snapshots[this.currentIndex];
    const targetIndex = this.currentIndex - 1;
    if (targetIndex < 0) return null;

    const target = this.snapshots[targetIndex];
    if (current === undefined || target === undefined) return null;
    const restored = await this.restoreSnapshot(target.id);
    if (restored) {
      this.redoStack.push(current);
      this.currentIndex = targetIndex;
      return target;
    }
    return null;
  }

  /**
   * Redo a previously undone change (restore forward in timeline).
   * Pops from the redo stack and restores it.
   */
  async redoLastTurn(): Promise<GhostSnapshot | null> {
    if (this.redoStack.length === 0) return null;

    const snapshot = this.redoStack.pop()!;
    const restored = await this.restoreSnapshot(snapshot.id);
    if (restored) {
      this.currentIndex++;
      return snapshot;
    }
    return null;
  }

  /**
   * Get the full timeline of snapshots with navigation state.
   */
  getTimeline(): { snapshots: GhostSnapshot[]; currentIndex: number; canUndo: boolean; canRedo: boolean } {
    return {
      snapshots: [...this.snapshots],
      currentIndex: this.currentIndex,
      canUndo: this.currentIndex > 0,
      canRedo: this.redoStack.length > 0,
    };
  }

  /**
   * List all ghost snapshots.
   */
  listSnapshots(): GhostSnapshot[] {
    return [...this.snapshots];
  }

  /**
   * Helper: run a git command.
   */
  private async git(args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
    const { stdout } = await execFileAsync('git', withGitSafety(args, this.cwd), {
      cwd: this.cwd,
      timeout: SNAPSHOT_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env },
    });
    return stdout;
  }

  /** Same as `git`, `null` instead of throwing. */
  private async tryGit(args: string[]): Promise<string | null> {
    try {
      return await this.git(args);
    } catch {
      return null;
    }
  }
}

function toTurnView(record: TurnRecord): SessionTurn {
  return {
    id: record.id,
    sessionId: record.sessionId,
    description: record.description,
    turn: record.ordinal,
    startedAt: record.startedAt,
    ...(record.endedAt !== undefined ? { endedAt: record.endedAt } : {}),
    state: record.state,
    files: [...record.files],
    beforeCommit: record.before,
    ...(record.after ? { afterCommit: record.after } : {}),
  };
}

function turnFailure(
  op: 'undo' | 'redo',
  reason: SessionTurnFailure,
  turn?: SessionTurn,
  message?: string,
): SessionTurnResult {
  return { ok: false, op, reason, ...(turn ? { turn } : {}), ...(message ? { message } : {}) };
}

export function isValidSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && sessionId.trim().length > 0 && sessionId.length <= 256;
}

function splitNul(out: string): string[] {
  return out.split('\0').filter((p) => p.length > 0);
}

/**
 * `true` when `target` is strictly inside `root`. Only the PARENT SEGMENT `..` leaves `root`: a name
 * that merely starts with two dots (`..inner`, `..result.txt`) is inside (E8, reprise 3).
 */
function isInside(target: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

interface WorkspaceGroup {
  /** Physical root of the OUTERMOST git repository containing the workspace (else the workspace). */
  key: string;
  queue: Promise<unknown>;
}

const _groups = new Map<string, WorkspaceGroup>();
/** Every manager ever created (until reset): the guard filters them by physical overlap. */
const _managers = new Set<GhostSnapshotManager>();
/** One event counter for all managers: turn windows are comparable across repositories. */
let _seq = 0;

/**
 * Physical identity of a workspace path, as the operating system resolves it: symbolic links are
 * followed BEFORE `..` (`link/..` is the parent of the link's target, not of the link), so the raw
 * string goes to `realpath` without lexical normalization first. `/d/`, `/d/.` and `/d/x/..` (no
 * link) give `/d`. A path that does not exist yet is resolved component by component: its existing
 * part physically, the rest lexically — the identity stays the same once the folder is created.
 */
/** True when `root` is the HOME or one of its ancestors (lexical and real paths, case-insensitive on Windows). */
function containsHome(root: string): boolean {
  if (!root) return false;
  const home = homedir();
  if (!home) return false;
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const forms = (p: string) => {
    const lexical = resolve(p);
    try {
      return [lexical, realpathSync.native(lexical)];
    } catch {
      return [lexical];
    }
  };
  for (const r of forms(root).map(fold)) {
    for (const h of forms(home).map(fold)) {
      if (h === r || h.startsWith(r.endsWith(sep) ? r : `${r}${sep}`)) return true;
    }
  }
  return false;
}

export function canonicalWorkspace(cwd: string): string {
  // Win32 collapses parent components before resolving junctions, including
  // for nonexistent descendants. POSIX follows the link first.
  const raw = process.platform === 'win32' ? resolve(cwd) : isAbsolute(cwd) ? cwd : `${process.cwd()}${sep}${cwd}`;
  try {
    return realpathSync.native(raw);
  } catch {
    // Not existing (yet): walk it like the system would, as long as the components exist.
  }
  const { root } = parse(raw);
  let current = root;
  let physical = true;
  // POSIX permits a backslash in a name; only Windows treats both slashes as separators.
  const components = raw.slice(root.length).split(sep === '\\' ? /[\\/]+/ : /\/+/);
  for (const part of components) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    current = join(current, part);
    if (physical) {
      try {
        current = realpathSync.native(current);
      } catch {
        physical = false;
      }
    }
  }
  return current;
}

/**
 * Outermost ancestor (or the path itself) holding a `.git` entry — directory or worktree file. A
 * repository nested in another shares its parent's group; independent repositories do not.
 */
function outermostRepositoryRoot(canonical: string): string {
  let found: string | null = null;
  let dir = canonical;
  for (;;) {
    if (existsSync(join(dir, '.git'))) found = dir;
    const parent = dirname(dir);
    if (parent === dir) return found ?? canonical;
    dir = parent;
  }
}

function workspaceGroupOf(canonical: string): WorkspaceGroup {
  const key = outermostRepositoryRoot(canonical);
  let group = _groups.get(key);
  if (!group) {
    group = { key, queue: Promise.resolve() };
    _groups.set(key, group);
  }
  return group;
}

/** Same folder, or one inside the other. */
function workspacesOverlap(a: string, b: string): boolean {
  return a === b || isInside(a, b) || isInside(b, a);
}

/** One manager per PHYSICAL workspace; Cowork can keep several projects open at once. */
const _instances = new Map<string, GhostSnapshotManager>();

export function getGhostSnapshotManager(cwd?: string): GhostSnapshotManager {
  const key = canonicalWorkspace(cwd ?? process.cwd());
  let instance = _instances.get(key);
  if (!instance) {
    instance = new GhostSnapshotManager(key);
    _instances.set(key, instance);
  }
  return instance;
}

/**
 * Manager holding the turns of `sessionId`: the workspace of its most recent turn (its working
 * directory may have changed since), else the manager of `cwd`. Never `process.cwd()`.
 */
export function getSessionGhostSnapshotManager(sessionId: string, cwd: string): GhostSnapshotManager {
  let best: { manager: GhostSnapshotManager; at: number } | null = null;
  for (const manager of _instances.values()) {
    const at = manager.lastTurnStartedAt(sessionId);
    if (at !== null && (!best || at > best.at)) best = { manager, at };
  }
  return best?.manager ?? getGhostSnapshotManager(cwd);
}

export function resetGhostSnapshotManager(): void {
  _instances.clear();
  _groups.clear();
  _managers.clear();
}
