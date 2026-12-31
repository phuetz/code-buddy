import { withGitSafety } from '../utils/git-safety.js';
/**
 * Persistent post-turn working-tree snapshots for time-travel restore.
 *
 * In-memory CheckpointManager snapshots cannot survive the agent process,
 * and they only capture the last file edited before a write. Replay restore
 * therefore rematerializes these on-disk trees instead.
 */

import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import type { TimelineTruncation } from './timeline.js';

export interface TimelineFileSnapshot {
  path: string;
  content: string | null;
  encoding?: 'base64';
}

export interface TimelineTurnSnapshot {
  id: string;
  sessionId: string;
  turn: number;
  cwd: string;
  files: TimelineFileSnapshot[];
}

export interface CaptureSnapshotInput {
  sessionId: string;
  turn: number;
  cwd: string;
  directory?: string;
}

/**
 * - omitted: historical behaviour (whole tree, deletions included, not transactional);
 * - `files`: rewrite only the files the snapshot captured, delete nothing;
 * - `instant`: put the whole tree back as it was (files created later are
 *   removed). Both explicit modes are transactional: on any failure the
 *   files already touched are put back.
 */
export type TimelineRestoreMode = 'files' | 'instant';

export interface TimelineRestoreOptions {
  mode?: TimelineRestoreMode;
  /** In instant mode, commit history last, in the same rollback scope as the files. */
  timelineTruncation?: TimelineTruncation;
}

export interface TimelineRestoreResult {
  found: boolean;
  success: boolean;
  restored: string[];
  errors: string[];
}

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);

export function timelineSnapshotDirectory(explicit?: string): string {
  return explicit ?? path.join(os.homedir(), '.codebuddy', 'timelines', 'snapshots');
}

function snapshotId(sessionId: string, turn: number): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return `tlcp_${safe}_t${turn}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function toPosix(relative: string): string {
  return relative.split(path.sep).join('/');
}

function shouldSkip(relative: string): boolean {
  return relative.split('/').some((part) => SKIP_DIR_NAMES.has(part));
}

function walkFiles(root: string, current: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(current, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(current, entry.name);
    const relative = toPosix(path.relative(root, absolute));
    if (!relative || shouldSkip(relative)) continue;
    if (entry.isDirectory()) results.push(...walkFiles(root, absolute));
    else if (entry.isFile()) results.push(relative);
  }
  return results;
}

export function listWorkingTreeFiles(cwd: string): string[] {
  try {
    const root = execFileSync('git', withGitSafety(['-C', cwd, 'rev-parse', '--show-toplevel']), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (path.resolve(root) !== path.resolve(cwd)) {
      return walkFiles(cwd, cwd);
    }
    const listed = execFileSync(
      'git',
      withGitSafety(['-C', cwd, 'ls-files', '-co', '--exclude-standard', '-z']),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return listed.split('\0').filter(Boolean).map(toPosix);
  } catch {
    return walkFiles(cwd, cwd);
  }
}

export function captureWorkingTree(cwd: string): TimelineFileSnapshot[] {
  const files: TimelineFileSnapshot[] = [];
  for (const relative of [...new Set(listWorkingTreeFiles(cwd))].sort()) {
    const absolute = path.join(cwd, relative);
    try {
      if (fs.statSync(absolute).isFile()) {
        const bytes = fs.readFileSync(absolute);
        files.push(isUtf8(bytes)
          ? { path: relative, content: bytes.toString('utf8') }
          : { path: relative, content: bytes.toString('base64'), encoding: 'base64' });
      }
    } catch (error) {
      // Git also lists tracked files that have been deleted from the working tree.
      if (!isMissingConfigFile(absolute, error)) throw error;
    }
  }
  return files;
}

export function captureAndSaveTimelineSnapshot(input: CaptureSnapshotInput): TimelineTurnSnapshot {
  const snapshot: TimelineTurnSnapshot = {
    id: snapshotId(input.sessionId, input.turn),
    sessionId: input.sessionId,
    turn: input.turn,
    cwd: path.resolve(input.cwd),
    files: captureWorkingTree(input.cwd),
  };
  const directory = timelineSnapshotDirectory(input.directory);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${snapshot.id}.json`), `${JSON.stringify(snapshot)}\n`);
  return snapshot;
}

interface RestoreOp {
  label: string;
  target: string;
  /** `null` deletes the target. */
  content: string | Buffer | null;
  history?: boolean;
}

/** Stage every write, commit, and undo what was committed if anything fails. */
function applyRestoreOps(ops: RestoreOp[]): { restored: string[]; errors: string[] } {
  const before = new Map<string, { bytes: Buffer; mode: number } | null>();
  for (const op of ops) {
    try {
      const stat = fs.lstatSync(op.target);
      if (!stat.isFile()) throw new Error('Restore target is not a regular file');
      before.set(op.target, { bytes: fs.readFileSync(op.target), mode: stat.mode & 0o7777 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        before.set(op.target, null);
      } else {
        return {
          restored: [],
          errors: [`Cannot capture current state of ${op.label}; nothing was changed: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    }
  }

  const createdDirs = new Set<string>();
  const tmpFiles = new Map<string, string>();
  const dropTmp = () => {
    for (const tmp of tmpFiles.values()) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
  };
  const dropDirs = () => {
    // Never recursively remove a directory: a failed rollback or another writer
    // may have left data there. Only remove our own, now-empty directories.
    for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dir); } catch { /* keep non-empty or inaccessible directories */ }
    }
  };

  const stagingErrors: string[] = [];
  for (const op of ops) {
    if (op.content === null) continue;
    const tmp = `${op.target}.restore-${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`;
    try {
      const parent = path.dirname(op.target);
      const firstCreated = fs.mkdirSync(parent, { recursive: true });
      if (firstCreated) {
        // Windows mkdir can return a namespaced path. Only claim directories
        // for rollback once we know the returned boundary is an ancestor.
        const first = path.toNamespacedPath(firstCreated);
        const created: string[] = [];
        for (let dir = parent; ; dir = path.dirname(dir)) {
          created.push(dir);
          if (path.toNamespacedPath(dir) === first) break;
          if (dir === path.dirname(dir)) throw new Error('Unexpected mkdir boundary');
        }
        for (const dir of created) createdDirs.add(dir);
      }
      tmpFiles.set(op.target, tmp);
      fs.writeFileSync(tmp, op.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      const previous = before.get(op.target);
      if (previous) fs.chmodSync(tmp, previous.mode);
    } catch (error) {
      stagingErrors.push(`Failed to stage ${op.label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (stagingErrors.length > 0) {
    dropTmp();
    dropDirs();
    return { restored: [], errors: stagingErrors };
  }

  const restored: string[] = [];
  const applied: RestoreOp[] = [];
  const errors: string[] = [];
  for (const op of ops) {
    try {
      const tmp = tmpFiles.get(op.target);
      if (op.content === null) {
        if (before.get(op.target)) fs.unlinkSync(op.target);
      } else if (tmp) {
        fs.renameSync(tmp, op.target);
      }
      applied.push(op);
      if (!op.history) restored.push(op.label);
    } catch (error) {
      errors.push(`Failed to restore ${op.label}: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
  }

  if (errors.length === 0) return { restored, errors };

  dropTmp();
  for (const op of applied.reverse()) {
    const previous = before.get(op.target);
    let tmp: string | undefined;
    try {
      if (previous) {
        tmp = `${op.target}.rollback-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
        fs.writeFileSync(tmp, previous.bytes, { flag: 'wx', mode: 0o600 });
        fs.chmodSync(tmp, previous.mode);
        fs.renameSync(tmp, op.target);
      } else if (fs.existsSync(op.target)) {
        fs.unlinkSync(op.target);
      }
    } catch (rollbackError) {
      errors.push(`Rollback failed for ${op.label}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
    } finally {
      if (tmp) { try { fs.unlinkSync(tmp); } catch { /* renamed or already absent */ } }
    }
  }
  dropDirs();
  return { restored: [], errors };
}

export function restoreTimelineSnapshot(
  id: string,
  directory?: string,
  options: TimelineRestoreOptions = {},
): TimelineRestoreResult {
  const file = path.join(timelineSnapshotDirectory(directory), `${id}.json`);
  let snapshot: TimelineTurnSnapshot;
  const wanted = new Map<string, string | Buffer | null>();
  try {
    const raw = fs.readFileSync(file);
    if (!isUtf8(raw)) throw new Error('Invalid snapshot text');
    snapshot = JSON.parse(raw.toString('utf8')) as TimelineTurnSnapshot;
    if (!Array.isArray(snapshot.files) || !path.isAbsolute(snapshot.cwd)) {
      throw new Error('Invalid snapshot tree');
    }
    for (const { path: relative, content, encoding } of snapshot.files) {
      if (typeof relative !== 'string' || !relative || wanted.has(relative)) {
        throw new Error('Invalid snapshot file name');
      }
      if (encoding === undefined && (typeof content === 'string' || content === null)) {
        // Old snapshots used null for both missing and unreadable files. Preserve those paths.
        wanted.set(relative, content);
      } else if (encoding === 'base64' && typeof content === 'string') {
        const bytes = Buffer.from(content, 'base64');
        if (bytes.toString('base64') !== content) throw new Error('Invalid base64 content');
        wanted.set(relative, bytes);
      } else {
        throw new Error('Invalid snapshot file content');
      }
    }
  } catch (error) {
    if (isMissingConfigFile(file, error)) {
      return { found: false, success: false, restored: [], errors: [`Snapshot not found: ${id}`] };
    }
    return {
      found: true,
      success: false,
      restored: [],
      errors: [`Invalid snapshot ${id}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const cwd = snapshot.cwd;
  let currentFiles: string[] = [];
  if (options.mode !== 'files') {
    try {
      currentFiles = listWorkingTreeFiles(cwd);
    } catch (error) {
      // Only a missing root can be rebuilt from scratch, never a partial listing.
      if (!isMissingConfigFile(cwd, error)) {
        return {
          found: true, success: false, restored: [],
          errors: [`Cannot list working tree: ${error instanceof Error ? error.message : String(error)}`],
        };
      }
    }
  }
  if (options.mode !== undefined) {
    const ops: RestoreOp[] = [];
    if (options.mode === 'instant') {
      for (const current of currentFiles.sort()) {
        if (!wanted.has(current)) {
          ops.push({ label: current, target: path.join(cwd, current), content: null });
        }
      }
    }
    for (const [relative, content] of wanted) {
      if (content !== null) ops.push({ label: relative, target: path.join(cwd, relative), content });
    }
    const truncation = options.timelineTruncation;
    if (options.mode === 'instant' && truncation && truncation.dropped > 0) {
      ops.push({
        label: 'session timeline', target: truncation.filePath, content: truncation.content, history: true,
      });
    }
    const outcome = applyRestoreOps(ops);
    return { found: true, success: outcome.errors.length === 0, ...outcome };
  }

  const restored: string[] = [];
  const errors: string[] = [];

  for (const current of currentFiles) {
    if (!wanted.has(current)) {
      try {
        fs.unlinkSync(path.join(cwd, current));
        restored.push(current);
      } catch (error) {
        errors.push(`Failed to remove ${current}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  for (const [relative, content] of wanted) {
    if (content === null) continue;
    try {
      const absolute = path.join(cwd, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content, 'utf8');
      restored.push(relative);
    } catch (error) {
      logger.warn('[timeline-snapshot] failed to restore file', {
        relative,
        error: error instanceof Error ? error.message : String(error),
      });
      errors.push(`Failed to restore ${relative}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { found: true, success: errors.length === 0, restored, errors };
}
