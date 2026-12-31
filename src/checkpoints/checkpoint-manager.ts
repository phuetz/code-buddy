import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { getErrorMessage } from '../types/index.js';
import {
  captureFileStateSync,
  describeConflictReason,
  assessFileRestore,
  getRecordedAgentFileState,
  hashBytesSha256,
  onAgentFileRecorded,
  recordAgentFileModification,
  type RecordedFileState,
  type RestoreConflict,
} from './agent-write-ledger.js';

export { describeConflictReason, type RestoreConflict };

export interface FileSnapshot {
  path: string;
  content: string;
  existed: boolean;
  /** `base64` when the file was not valid UTF-8 (binary); absent means UTF-8 text. */
  encoding?: 'base64';
  /** Permission bits of the file when it was captured. */
  mode?: number;
}

export interface Checkpoint {
  id: string;
  timestamp: Date;
  description: string;
  files: FileSnapshot[];
  workingDirectory: string;
}

/**
 * - `files` (default): restore only the files captured by the chosen checkpoint.
 * - `instant`: put EVERY file tracked by the chosen and later checkpoints back
 *   in the state it had at the chosen instant, then drop the later history
 *   (only after full success; any failure rolls everything back).
 */
export type RewindMode = 'files' | 'instant';

export interface RewindOptions {
  mode?: RewindMode;
  operationLabel?: 'undo' | 'redo' | 'restore';
}

export interface RewindResult {
  success: boolean;
  restored: string[];
  errors: string[];
  conflicts?: RestoreConflict[];
  safetyCheckpointId?: string;
  safetyCheckpoint?: Checkpoint;
}

export interface CheckpointManagerOptions {
  maxCheckpoints?: number;
  autoCheckpoint?: boolean;
}

/**
 * Checkpoint Manager for saving and restoring file states
 */
export class CheckpointManager extends EventEmitter {
  private checkpoints: Checkpoint[] = [];
  private safetyCheckpoints: Checkpoint[] = [];
  private expectedStates = new Map<string, RecordedFileState>();
  private unsubscribeLedger: (() => void) | null = null;
  private redoEntries: Array<{ checkpoint: Checkpoint; files: FileSnapshot[] }> = [];
  private previousRedoByCheckpoint = new Map<string, Array<{ checkpoint: Checkpoint; files: FileSnapshot[] }>>();
  private maxCheckpoints: number;
  private autoCheckpoint: boolean;
  private workingDirectory: string;

  constructor(options: CheckpointManagerOptions = {}) {
    super();
    this.maxCheckpoints = options.maxCheckpoints || 50;
    this.autoCheckpoint = options.autoCheckpoint ?? true;
    this.workingDirectory = process.cwd();
    this.unsubscribeLedger = onAgentFileRecorded((filePath, state) => {
      this.expectedStates.set(path.resolve(filePath), state);
    });
  }

  /**
   * Create a new checkpoint
   */
  createCheckpoint(description: string, files?: string[]): Checkpoint {
    const priorRedo = this.redoEntries;
    this.redoEntries = [];
    const checkpoint: Checkpoint = {
      id: this.generateId(),
      timestamp: new Date(),
      description,
      files: [],
      workingDirectory: this.workingDirectory
    };
    if (priorRedo.length > 0) {
      this.previousRedoByCheckpoint.set(checkpoint.id, priorRedo);
    }

    if (files && files.length > 0) {
      checkpoint.files = this.snapshotFiles(files);
    }

    this.checkpoints.push(checkpoint);

    // Trim old checkpoints if exceeding max
    while (this.checkpoints.length > this.maxCheckpoints) {
      const evicted = this.checkpoints.shift();
      if (evicted) {
        this.previousRedoByCheckpoint.delete(evicted.id);
      }
    }

    this.emit('checkpoint-created', checkpoint);
    return checkpoint;
  }

  /**
   * Create a checkpoint before modifying a file
   */
  checkpointBeforeEdit(filePath: string, description?: string): Checkpoint {
    const resolvedPath = path.resolve(this.workingDirectory, filePath);
    const desc = description || `Before editing: ${path.basename(filePath)}`;

    const checkpoint = this.createCheckpoint(desc, [resolvedPath]);
    return checkpoint;
  }

  /**
   * Record the post-action file state produced by an agent tool edit.
   */
  recordAfterEdit(filePath: string): RecordedFileState | null {
    const resolvedPath = path.resolve(this.workingDirectory, filePath);
    const state = recordAgentFileModification(resolvedPath) ?? captureFileStateSync(resolvedPath);
    this.expectedStates.set(resolvedPath, state);
    return state;
  }

  /**
   * Discard a pre-edit checkpoint when the tool failed without mutating any
   * snapshotted file, preserving prior ledger entries and redo state.
   */
  discardCheckpointIfUnchanged(checkpointId: string): boolean {
    const index = this.checkpoints.findIndex(cp => cp.id === checkpointId);
    const checkpoint = index >= 0 ? this.checkpoints[index] : undefined;
    if (!checkpoint) {
      this.previousRedoByCheckpoint.delete(checkpointId);
      return false;
    }

    for (const snapshot of checkpoint.files) {
      const actual = captureFileStateSync(snapshot.path);
      if (snapshot.existed !== actual.exists) {
        return false;
      }
      if (snapshot.existed) {
        const expectedBytes = snapshot.encoding === 'base64'
          ? Buffer.from(snapshot.content, 'base64')
          : Buffer.from(snapshot.content, 'utf8');
        if (actual.size !== expectedBytes.length || actual.hash !== hashBytesSha256(expectedBytes)) {
          return false;
        }
        if (
          process.platform !== 'win32' &&
          snapshot.mode !== undefined &&
          (actual.mode & 0o7777) !== (snapshot.mode & 0o7777)
        ) {
          return false;
        }
      }
    }

    const wasLatest = index === this.checkpoints.length - 1;
    this.checkpoints.splice(index, 1);
    const savedRedo = this.previousRedoByCheckpoint.get(checkpointId);
    this.previousRedoByCheckpoint.delete(checkpointId);
    if (wasLatest && savedRedo && this.redoEntries.length === 0) {
      this.redoEntries = savedRedo;
    }
    return true;
  }

  getSafetyCheckpoints(): Checkpoint[] {
    return [...this.safetyCheckpoints];
  }

  private createSafetyCheckpoint(description: string, filePaths: string[]): Checkpoint {
    const safety: Checkpoint = {
      id: this.generateId(),
      timestamp: new Date(),
      description,
      files: this.snapshotFiles(filePaths),
      workingDirectory: this.workingDirectory,
    };
    this.safetyCheckpoints.push(safety);
    while (this.safetyCheckpoints.length > this.maxCheckpoints) {
      this.safetyCheckpoints.shift();
    }
    return safety;
  }

  private snapshotFingerprint(snapshot: FileSnapshot) {
    const bytes = Buffer.from(snapshot.content, snapshot.encoding ?? 'utf8');
    return {
      exists: snapshot.existed,
      hash: snapshot.existed ? hashBytesSha256(bytes) : '',
      size: bytes.length,
      mode: snapshot.mode,
    };
  }

  private planRestore(targets: Iterable<FileSnapshot>, safety: Checkpoint) {
    const before = new Map(safety.files.map(file => [file.path, file]));
    const pending: FileSnapshot[] = [];
    const conflicts: RestoreConflict[] = [];
    const errors: string[] = [];
    for (const target of targets) {
      const current = before.get(target.path);
      if (!current) {
        errors.push(`Cannot capture current state of ${target.path}`);
        continue;
      }
      const disposition = assessFileRestore({
        fullPath: target.path,
        relativePath: path.relative(this.workingDirectory, target.path) || target.path,
        expected: getRecordedAgentFileState(target.path) ?? this.expectedStates.get(target.path),
        actual: this.snapshotFingerprint(current),
        target: this.snapshotFingerprint(target),
      });
      if (disposition === 'restore') pending.push(target);
      else if (disposition !== 'unchanged') conflicts.push(disposition);
    }
    return { before, pending, conflicts, errors };
  }

  /**
   * Create a checkpoint before creating a file
   */
  checkpointBeforeCreate(filePath: string, description?: string): Checkpoint {
    const resolvedPath = path.resolve(this.workingDirectory, filePath);
    const desc = description || `Before creating: ${path.basename(filePath)}`;

    // Snapshot the file (will mark it as non-existent if it doesn't exist)
    const checkpoint = this.createCheckpoint(desc, [resolvedPath]);
    return checkpoint;
  }

  /**
   * Snapshot multiple files
   */
  private snapshotFiles(filePaths: string[]): FileSnapshot[] {
    const snapshots: FileSnapshot[] = [];

    for (const filePath of filePaths) {
      try {
        const resolvedPath = path.resolve(this.workingDirectory, filePath);

        if (fs.existsSync(resolvedPath)) {
          const stat = fs.statSync(resolvedPath);
          if (stat.isFile()) {
            // Read bytes: decoding a binary file as UTF-8 replaced its invalid
            // bytes with U+FFFD, and the rewind wrote that corruption back.
            const bytes = fs.readFileSync(resolvedPath);
            const text = bytes.toString('utf-8');
            const isText = Buffer.from(text, 'utf-8').equals(bytes);
            snapshots.push({
              path: resolvedPath,
              content: isText ? text : bytes.toString('base64'),
              existed: true,
              ...(isText ? {} : { encoding: 'base64' as const }),
              mode: stat.mode & 0o7777,
            });
          }
        } else {
          // File doesn't exist yet
          snapshots.push({
            path: resolvedPath,
            content: '',
            existed: false
          });
        }
      } catch (_error) {
        // Skip files that can't be read
      }
    }

    return snapshots;
  }

  /**
   * Restore the files captured by a specific checkpoint (not a global timeline).
   *
   * Two-phase atomic restore (F30):
   *
   *   Phase 1 — Stage
   *     For every snapshot, write its content to a sibling temp file
   *     (`<target>.restore-<uuid>.tmp`) or pre-check that the target
   *     can be deleted. We do NOT touch the real project files yet.
   *     If any stage step throws, we abort BEFORE any destructive
   *     change lands, and the repo is left exactly as it was before
   *     the call.
   *
   *   Phase 2 — Commit
   *     Rename every staged temp file into place (near-atomic on POSIX,
   *     best-effort atomic on Windows) and delete the "did-not-exist"
   *     targets. Errors here are reported but no longer abort, because
   *     the project is already in a mixed state.
   *
   * This replaces the previous implementation which iterated through
   * the snapshots and wrote them one by one, so a write failure at
   * file 10/30 left the project in a half-restored state AND truncated
   * `this.checkpoints` in memory, making any manual recovery impossible.
   *
   * The in-memory `this.checkpoints` slice is now only applied when the
   * restore is fully successful.
   */
  rewindTo(checkpointId: string, options: RewindOptions = {}): RewindResult {
    if (options.mode === 'instant') return this.rewindToInstant(checkpointId);
    const isRegularCheckpoint = this.checkpoints.some(cp => cp.id === checkpointId);
    const checkpoint =
      this.checkpoints.find(cp => cp.id === checkpointId) ??
      this.safetyCheckpoints.find(cp => cp.id === checkpointId);

    if (!checkpoint) {
      return {
        success: false,
        restored: [],
        errors: [`Checkpoint not found: ${checkpointId}`]
      };
    }

    const restored: string[] = [];
    const safety = this.createSafetyCheckpoint(
      `Before ${options.operationLabel ?? 'restore'}: ${checkpoint.description}`,
      checkpoint.files.map(f => f.path),
    );

    const { pending, conflicts, errors } = this.planRestore(checkpoint.files, safety);

    // ------------------------------------------------------------------
    // Phase 1 — Stage every write/delete into a temp file or a plan.
    // ------------------------------------------------------------------
    type Staged =
      | { kind: 'write'; target: string; tmpPath: string }
      | { kind: 'delete'; target: string };

    const staged: Staged[] = [];
    const stagingErrors: string[] = [];

    for (const snapshot of pending) {
      try {
        if (snapshot.existed) {
          const dir = path.dirname(snapshot.path);
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          // Stage content in a sibling temp file so Phase 2 only has
          // to do a rename — much harder to fail partway through.
          const tmpPath = `${snapshot.path}.restore-${this.generateId()}.tmp`;
          fs.writeFileSync(
            tmpPath,
            snapshot.encoding === 'base64' ? Buffer.from(snapshot.content, 'base64') : snapshot.content,
          );
          // The rename replaces the inode: carry the captured mode over
          // (an executable script otherwise came back as 0644/0664).
          if (snapshot.mode !== undefined) fs.chmodSync(tmpPath, snapshot.mode);
          staged.push({ kind: 'write', target: snapshot.path, tmpPath });
        } else {
          // Nothing to stage for a delete; we only need to know the target.
          staged.push({ kind: 'delete', target: snapshot.path });
        }
      } catch (error) {
        stagingErrors.push(`Failed to stage ${snapshot.path}: ${getErrorMessage(error)}`);
      }
    }

    if (stagingErrors.length > 0) {
      // Abort: clean up any temp files we managed to create so we
      // don't leave `.restore-*.tmp` litter in the working tree.
      for (const op of staged) {
        if (op.kind === 'write') {
          try { fs.unlinkSync(op.tmpPath); } catch { /* ignore */ }
        }
      }
      this.emit('rewind', checkpoint, [], stagingErrors);
      return {
        success: false,
        restored: [],
        errors: stagingErrors,
        conflicts,
        safetyCheckpointId: safety.id,
        safetyCheckpoint: safety,
      };
    }

    // ------------------------------------------------------------------
    // Phase 2 — Commit every staged change. Errors here do not abort
    // (the project is already being modified) but are reported so the
    // caller knows the final state is mixed.
    // ------------------------------------------------------------------
    const committedTargets: string[] = [];
    for (const op of staged) {
      try {
        if (op.kind === 'write') {
          fs.renameSync(op.tmpPath, op.target);
          restored.push(op.target);
          committedTargets.push(op.target);
        } else {
          if (fs.existsSync(op.target)) {
            fs.unlinkSync(op.target);
            restored.push(`Deleted: ${op.target}`);
          }
          committedTargets.push(op.target);
        }
      } catch (error) {
        errors.push(`Failed to commit ${op.target}: ${getErrorMessage(error)}`);
        // If the commit rename failed, the temp file is still on disk —
        // try to clean it so we don't leave half-staged artifacts.
        if (op.kind === 'write') {
          try { fs.unlinkSync(op.tmpPath); } catch { /* ignore */ }
        }
      }
    }

    for (const target of committedTargets) {
      const postState = recordAgentFileModification(target) ?? captureFileStateSync(target);
      this.expectedStates.set(target, postState);
    }

    // Only discard the newer checkpoints when the restore was fully
    // successful (no I/O errors and no conflicts).
    if (errors.length === 0 && conflicts.length === 0 && isRegularCheckpoint) {
      this.redoEntries = [];
      const checkpointIndex = this.checkpoints.indexOf(checkpoint);
      const restoredPaths = new Set(checkpoint.files.map(file => file.path));
      const newer = this.checkpoints.slice(checkpointIndex + 1);
      // A checkpoint is a partial snapshot. Keep the history if any newer
      // snapshot covers a file that this operation did not restore.
      if (checkpointIndex >= 0 && newer.every(cp => cp.files.every(file => restoredPaths.has(file.path)))) {
        this.checkpoints = this.checkpoints.slice(0, checkpointIndex + 1);
      }
    }

    this.emit('rewind', checkpoint, restored, errors);

    return {
      success: errors.length === 0 && conflicts.length === 0,
      restored,
      errors,
      conflicts,
      safetyCheckpointId: safety.id,
      safetyCheckpoint: safety,
    };
  }

  /**
   * "Revert to this instant". A checkpoint holds the state of its files BEFORE
   * the edit that followed it, so the state at instant N of a file is the
   * snapshot in the earliest checkpoint >= N that mentions it (a file no later
   * checkpoint mentions was not touched). Transactional: current bytes of every
   * target are captured first; if a stage or commit step fails, files already
   * changed are put back and the history is left intact.
   */
  private rewindToInstant(checkpointId: string): RewindResult {
    const index = this.checkpoints.findIndex(cp => cp.id === checkpointId);
    const checkpoint = this.checkpoints[index];
    if (!checkpoint) {
      return { success: false, restored: [], errors: [`Checkpoint not found: ${checkpointId}`] };
    }

    const targets = new Map<string, FileSnapshot>();
    for (const cp of this.checkpoints.slice(index)) {
      for (const snapshot of cp.files) {
        if (!targets.has(snapshot.path)) targets.set(snapshot.path, snapshot);
      }
    }

    const safety = this.createSafetyCheckpoint(
      `Before instant restore: ${checkpoint.description}`,
      [...targets.keys()],
    );

    const { before, pending, conflicts, errors } = this.planRestore(targets.values(), safety);
    if (errors.length || conflicts.length) {
      this.emit('rewind', checkpoint, [], errors);
      return {
        success: false,
        restored: [],
        errors,
        conflicts,
        safetyCheckpointId: safety.id,
        safetyCheckpoint: safety,
      };
    }

    const fail = (errors: string[]): RewindResult => {
      this.emit('rewind', checkpoint, [], errors);
      return {
        success: false,
        restored: [] as string[],
        errors,
        conflicts: [],
        safetyCheckpointId: safety.id,
        safetyCheckpoint: safety,
      };
    };

    const staged: Array<{ snapshot: FileSnapshot; tmpPath?: string }> = [];
    // Directories this restore created: removed again if it has to abort.
    const createdDirs: string[] = [];
    const dropCreatedDirs = () => {
      for (const dir of createdDirs.reverse()) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    };
    const cleanTmp = () => {
      for (const op of staged) if (op.tmpPath) { try { fs.unlinkSync(op.tmpPath); } catch { /* ignore */ } }
    };
    const stagingErrors: string[] = [];
    for (const snapshot of pending) {
      try {
        if (snapshot.existed) {
          const firstCreated = fs.mkdirSync(path.dirname(snapshot.path), { recursive: true });
          if (firstCreated) createdDirs.push(firstCreated);
          const tmpPath = `${snapshot.path}.restore-${this.generateId()}.tmp`;
          staged.push({ snapshot, tmpPath });
          fs.writeFileSync(tmpPath, this.snapshotBytes(snapshot));
          if (snapshot.mode !== undefined) fs.chmodSync(tmpPath, snapshot.mode);
        } else {
          staged.push({ snapshot });
        }
      } catch (error) {
        stagingErrors.push(`Failed to stage ${snapshot.path}: ${getErrorMessage(error)}`);
      }
    }
    if (stagingErrors.length > 0) {
      cleanTmp();
      dropCreatedDirs();
      return fail(stagingErrors);
    }

    const restored: string[] = [];
    const applied: string[] = [];
    for (const op of staged) {
      const target = op.snapshot.path;
      try {
        applied.push(target);
        if (op.tmpPath) {
          fs.renameSync(op.tmpPath, target);
          restored.push(target);
        } else if (fs.existsSync(target)) {
          fs.unlinkSync(target);
          restored.push(`Deleted: ${target}`);
        }
      } catch (error) {
        errors.push(`Failed to commit ${target}: ${getErrorMessage(error)}`);
        break;
      }
    }

    if (errors.length > 0) {
      cleanTmp();
      for (const target of applied.reverse()) {
        const previous = before.get(target);
        if (!previous) continue;
        try {
          if (previous.existed) {
            const tmpPath = `${target}.rollback-${this.generateId()}.tmp`;
            fs.writeFileSync(tmpPath, this.snapshotBytes(previous));
            if (previous.mode !== undefined) fs.chmodSync(tmpPath, previous.mode);
            fs.renameSync(tmpPath, target);
          } else if (fs.existsSync(target)) {
            fs.unlinkSync(target);
          }
        } catch (error) {
          errors.push(`Rollback failed for ${target}: ${getErrorMessage(error)}`);
        }
      }
      dropCreatedDirs();
      this.emit('rewind', checkpoint, [], errors);
      return { success: false, restored: [], errors };
    }

    for (const target of applied) {
      const postState = recordAgentFileModification(target) ?? captureFileStateSync(target);
      this.expectedStates.set(target, postState);
    }
    this.redoEntries = [];
    this.checkpoints = this.checkpoints.slice(0, index + 1);
    this.emit('rewind', checkpoint, restored, errors);
    return {
      success: true,
      restored,
      errors,
      conflicts: [],
      safetyCheckpointId: safety.id,
      safetyCheckpoint: safety,
    };
  }

  private snapshotBytes(snapshot: FileSnapshot): Buffer | string {
    return snapshot.encoding === 'base64' ? Buffer.from(snapshot.content, 'base64') : snapshot.content;
  }

  /**
   * Rewind to the last checkpoint
   */
  rewindToLast(): { success: boolean; restored: string[]; errors: string[]; checkpoint?: Checkpoint } {
    if (this.checkpoints.length === 0) {
      return {
        success: false,
        restored: [],
        errors: ['No checkpoints available']
      };
    }

    const lastCheckpoint = this.checkpoints[this.checkpoints.length - 1];
    if (lastCheckpoint === undefined) {
      return {
        success: false,
        restored: [],
        errors: ['No checkpoints available']
      };
    }
    const result = this.rewindTo(lastCheckpoint.id);

    return {
      ...result,
      checkpoint: lastCheckpoint
    };
  }

  /**
   * Get all checkpoints
   */
  getCheckpoints(): Checkpoint[] {
    return [...this.checkpoints];
  }

  /** Undo an edit while retaining its current bytes for the matching /redo. */
  undoLast(): RewindResult {
    const checkpoint = this.checkpoints.at(-1);
    if (!checkpoint) return { success: false, restored: [], errors: ['No checkpoints available'] };
    const files = this.snapshotFiles(checkpoint.files.map(file => file.path));
    if (files.length !== checkpoint.files.length) {
      return { success: false, restored: [], errors: ['Cannot capture all files for redo'] };
    }
    const previous = this.redoEntries;
    const result = this.rewindTo(checkpoint.id, { operationLabel: 'undo' });
    if (result.success) {
      this.deleteCheckpoint(checkpoint.id);
      this.redoEntries = [...previous, { checkpoint, files }];
    }
    return result;
  }

  canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  /** Reapply the last undone tool edit through the same staged restore path. */
  redoLast(): RewindResult {
    const entry = this.redoEntries.at(-1);
    if (!entry) return { success: false, restored: [], errors: ['Nothing to redo'] };
    const previous = this.redoEntries;
    const restore = { ...entry.checkpoint, id: this.generateId(), files: entry.files };
    this.checkpoints.push(restore);
    const result = this.rewindTo(restore.id, { operationLabel: 'redo' });
    this.deleteCheckpoint(restore.id);
    if (result.success) {
      this.checkpoints.push(entry.checkpoint);
      this.redoEntries = previous.slice(0, -1);
    }
    return result;
  }

  /**
   * Get a specific checkpoint by ID
   */
  getCheckpoint(id: string): Checkpoint | undefined {
    return this.checkpoints.find(cp => cp.id === id) ?? this.safetyCheckpoints.find(cp => cp.id === id);
  }

  /**
   * Get the last N checkpoints
   */
  getRecentCheckpoints(count: number = 10): Checkpoint[] {
    return this.checkpoints.slice(-count);
  }

  /**
   * Clear all checkpoints
   */
  clearCheckpoints(): void {
    this.checkpoints = [];
    this.safetyCheckpoints = [];
    this.expectedStates.clear();
    this.redoEntries = [];
    this.previousRedoByCheckpoint.clear();
    this.emit('checkpoints-cleared');
  }

  /**
   * Delete a specific checkpoint
   */
  deleteCheckpoint(id: string): boolean {
    this.previousRedoByCheckpoint.delete(id);
    const index = this.checkpoints.findIndex(cp => cp.id === id);
    if (index >= 0) {
      this.checkpoints.splice(index, 1);
      return true;
    }
    return false;
  }

  /**
   * Check if auto-checkpoint is enabled
   */
  isAutoCheckpointEnabled(): boolean {
    return this.autoCheckpoint;
  }

  /**
   * Enable or disable auto-checkpoint
   */
  setAutoCheckpoint(enabled: boolean): void {
    this.autoCheckpoint = enabled;
  }

  /**
   * Format checkpoint for display
   */
  formatCheckpoint(checkpoint: Checkpoint): string {
    const time = checkpoint.timestamp.toLocaleTimeString();
    const filesCount = checkpoint.files.length;
    return `[${checkpoint.id.slice(0, 8)}] ${time} - ${checkpoint.description} (${filesCount} file${filesCount !== 1 ? 's' : ''})`;
  }

  /**
   * Format all checkpoints for display
   */
  formatCheckpointList(): string {
    if (this.checkpoints.length === 0) {
      return 'No checkpoints available.';
    }

    const header = 'Checkpoints:\n' + '─'.repeat(50) + '\n';
    const list = this.checkpoints
      .map((cp, index) => `${index + 1}. ${this.formatCheckpoint(cp)}`)
      .join('\n');

    return header + list;
  }

  /**
   * Generate a unique checkpoint ID
   */
  private generateId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 8);
    return `cp_${timestamp}_${random}`;
  }

  /**
   * Get statistics about checkpoints
   */
  getStats(): { count: number; totalFiles: number; oldestTimestamp?: Date; newestTimestamp?: Date } {
    const totalFiles = this.checkpoints.reduce((sum, cp) => sum + cp.files.length, 0);

    return {
      count: this.checkpoints.length,
      totalFiles,
      oldestTimestamp: this.checkpoints[0]?.timestamp,
      newestTimestamp: this.checkpoints[this.checkpoints.length - 1]?.timestamp
    };
  }

  /**
   * Dispose and cleanup resources
   */
  dispose(): void {
    this.unsubscribeLedger?.();
    this.unsubscribeLedger = null;
    this.checkpoints = [];
    this.safetyCheckpoints = [];
    this.expectedStates.clear();
    this.previousRedoByCheckpoint.clear();
    this.removeAllListeners();
  }
}

// Singleton instance
let checkpointManagerInstance: CheckpointManager | null = null;

export function getCheckpointManager(options?: CheckpointManagerOptions): CheckpointManager {
  if (!checkpointManagerInstance) {
    checkpointManagerInstance = new CheckpointManager(options);
  }
  return checkpointManagerInstance;
}

export function resetCheckpointManager(): void {
  if (checkpointManagerInstance) {
    checkpointManagerInstance.dispose();
  }
  checkpointManagerInstance = null;
}
