import { withGitSafety } from '../utils/git-safety.js';
/**
 * Undo/Checkpoint System
 *
 * Features:
 * - File state checkpoints
 * - Undo/redo operations
 * - Checkpoint naming and tagging
 * - Diff viewing between checkpoints
 * - Automatic checkpoints before dangerous operations
 * - Git integration for version control
 *
 * Allows reverting changes made by Code Buddy.
 */

import fs from 'fs-extra';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawn } from 'child_process';
import { diff_match_patch } from 'diff-match-patch';
import { getErrorMessage } from '../types/index.js';
import { TypedEventEmitter, CheckpointEvents } from '../events/index.js';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';
import { buildExcludeMatcher } from '../tools/archive-exclude.js';
import { preserveDamagedFile } from '../utils/preserve-damaged-file.js';
import { logger } from '../utils/logger.js';
import {
  assessFileRestore,
  describeConflictReason,
  getRecordedAgentFileState,
  recordAgentFileModification,
  type RecordedFileState,
  type RestoreConflict,
} from '../checkpoints/agent-write-ledger.js';

export { describeConflictReason, type RestoreConflict };

export interface Checkpoint {
  id: string;
  name: string;
  description?: string;
  timestamp: Date;
  files: CheckpointFile[];
  metadata: CheckpointMetadata;
  tags: string[];
  parentId?: string;
}

export interface CheckpointFile {
  path: string;
  relativePath: string;
  hash: string;
  size: number;
  mode: number;
  exists: boolean;
  isNew: boolean;
  isDeleted: boolean;
}

export interface CheckpointMetadata {
  workingDirectory: string;
  gitBranch?: string;
  gitCommit?: string;
  sessionId?: string;
  operation: string;
  tool?: string;
  automatic: boolean;
  safety?: boolean;
}

export interface FileChange {
  path: string;
  type: 'created' | 'modified' | 'deleted';
  oldContent?: string;
  newContent?: string;
  diff?: string;
}

export interface UndoResult {
  success: boolean;
  checkpoint: Checkpoint;
  safetyCheckpoint?: Checkpoint;
  safetyCheckpointId?: string;
  restoredFiles: string[];
  conflicts: RestoreConflict[];
  errors: Array<{ path: string; error: string }>;
}

export interface CheckpointConfig {
  enabled: boolean;
  maxCheckpoints: number;
  autoCheckpoint: boolean;
  autoCheckpointInterval: number;
  checkpointOnDangerousOps: boolean;
  excludePatterns: string[];
  maxFileSize: number; // bytes
  compressCheckpoints: boolean;
}

const DEFAULT_CONFIG: CheckpointConfig = {
  enabled: true,
  maxCheckpoints: 100,
  autoCheckpoint: true,
  autoCheckpointInterval: 300000, // 5 minutes
  checkpointOnDangerousOps: true,
  excludePatterns: [
    'node_modules/**',
    '.git/**',
    '*.log',
    '.env*',
    '*.lock',
    'dist/**',
    'build/**',
    '.next/**',
    '__pycache__/**',
    '*.pyc',
  ],
  maxFileSize: 10 * 1024 * 1024, // 10 MB
  compressCheckpoints: true,
};

// Secrets, logs and dependencies are left out wherever they sit, not only at the root.
const ANY_DEPTH_EXCLUDES = ['node_modules/**', '*.log', '.env*'];

const DANGEROUS_OPERATIONS = [
  'delete',
  'remove',
  'rm',
  'mv',
  'rename',
  'overwrite',
  'replace',
  'refactor',
  'rewrite',
];

/**
 * Checkpoint Manager
 *
 * Uses TypedEventEmitter for type-safe event handling.
 * Emits events: checkpoint:created, checkpoint:deleted, undo:noop, redo:noop,
 * undo:complete, redo:complete, restore:complete
 */
export class CheckpointManager extends TypedEventEmitter<CheckpointEvents> {
  private config: CheckpointConfig;
  private dataDir: string;
  private checkpointsDir: string;
  private checkpoints: Checkpoint[] = [];
  private currentIndex: number = -1;
  private workingDirectory: string;
  private autoCheckpointTimer: NodeJS.Timeout | null = null;
  private dmp: InstanceType<typeof diff_match_patch>;
  private readonly initialization: Promise<void>;
  /** Separator of the paths given to the exclude patterns (a `\` is a plain character on POSIX). */
  private pathSeparator: string = path.sep;
  /** False until the index on disk has been read: nothing is flushed before that. */
  private indexLoaded = false;
  private closed = false;
  /** Set when a damaged index could not be copied aside: it must not be replaced. */
  private indexWriteBlocked = false;

  constructor(workingDirectory: string, config: Partial<CheckpointConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.workingDirectory = workingDirectory;
    this.dataDir = getCodeBuddyProfilePath('checkpoints');
    this.checkpointsDir = path.join(
      this.dataDir,
      this.hashPath(workingDirectory)
    );
    this.dmp = new diff_match_patch();
    this.initialization = this.initialize();
  }

  /** Wait until persisted checkpoints are available to a command handler. */
  async waitUntilReady(): Promise<void> {
    await this.initialization;
  }

  /**
   * Initialize checkpoint manager
   */
  private async initialize(): Promise<void> {
    await fs.ensureDir(this.dataDir);
    await fs.ensureDir(this.checkpointsDir);
    await fs.ensureDir(path.join(this.checkpointsDir, 'files'));

    await this.loadCheckpoints();

    if (this.config.autoCheckpoint && !this.closed) {
      this.startAutoCheckpoint();
    }
  }

  /**
   * Hash a path for storage
   */
  private hashPath(p: string): string {
    return crypto.createHash('sha256').update(p).digest('hex').slice(0, 16);
  }

  /**
   * Load checkpoints from disk
   */
  private async loadCheckpoints(): Promise<void> {
    const indexPath = path.join(this.checkpointsDir, 'index.json');

    if (await fs.pathExists(indexPath)) {
      try {
        const data = await fs.readJSON(indexPath);
        const checkpoints: unknown = data.checkpoints;
        if (!Array.isArray(checkpoints)) throw new Error('checkpoints is not a list');
        this.checkpoints = checkpoints as Checkpoint[];
        this.currentIndex = data.currentIndex ?? (this.checkpoints.length - 1);
      } catch {
        this.checkpoints = [];
        this.currentIndex = -1;
        const copy = preserveDamagedFile(indexPath);
        this.indexWriteBlocked = copy === null;
        logger.warn(
          copy
            ? `Checkpoint index is unreadable; original kept as ${copy}`
            : `Checkpoint index is unreadable and could not be copied; it is left untouched and this history is not saved: ${indexPath}`,
        );
      }
    }
    this.indexLoaded = true;
  }

  /**
   * Save checkpoints index
   */
  private async saveIndex(): Promise<void> {
    if (this.indexWriteBlocked) return;
    const indexPath = path.join(this.checkpointsDir, 'index.json');
    await fs.writeJSON(indexPath, this.indexDocument(), { spaces: 2 });
  }

  /**
   * Same bytes as saveIndex, finished before the caller continues.
   * dispose() used to fire writeJSON and return: the next manager then saved
   * over that in-flight write, or was overwritten by it, and names disappeared.
   */
  private saveIndexSync(): void {
    if (!this.indexLoaded || this.indexWriteBlocked) return;
    const indexPath = path.join(this.checkpointsDir, 'index.json');
    try {
      fs.writeJSONSync(indexPath, this.indexDocument(), { spaces: 2 });
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
      // Init never created the directory: there is no index to race over.
      if (code !== 'ENOENT') {
        throw error;
      }
    }
  }

  private indexDocument(): {
    workingDirectory: string;
    checkpoints: Checkpoint[];
    currentIndex: number;
    updatedAt: string;
  } {
    return {
      workingDirectory: this.workingDirectory,
      checkpoints: this.checkpoints,
      currentIndex: this.currentIndex,
      updatedAt: new Date().toISOString(),
    };
  }

  /**
   * Create a new checkpoint
   */
  async createCheckpoint(options: {
    name?: string;
    description?: string;
    operation: string;
    tool?: string;
    files?: string[];
    tags?: string[];
    automatic?: boolean;
    preserveCheckpointId?: string;
    isSafetyCheckpoint?: boolean;
  }): Promise<Checkpoint> {
    if (!this.config.enabled) {
      throw new Error('Checkpoint system is disabled. Enable it in settings with: codebuddy config set checkpoints.enabled true');
    }

    // A save made before the index is read would replace the whole history.
    await this.initialization;

    const id = crypto.randomBytes(8).toString('hex');
    const timestamp = new Date();

    // Get files to checkpoint
    const filesToCheckpoint = options.files || await this.getTrackedFiles();

    // Create file snapshots in parallel for better performance
    const snapshotResults = await Promise.allSettled(
      filesToCheckpoint.map(filePath => this.snapshotFile(filePath, id))
    );

    const files: CheckpointFile[] = snapshotResults
      .filter((result): result is PromiseFulfilledResult<CheckpointFile | null> =>
        result.status === 'fulfilled' && result.value !== null
      )
      .map(result => result.value as CheckpointFile);

    // Get git info (async)
    const gitInfo = await this.getGitInfoAsync();

    const checkpoint: Checkpoint = {
      id,
      name: options.name || `Checkpoint ${this.checkpoints.length + 1}`,
      description: options.description,
      timestamp,
      files,
      metadata: {
        workingDirectory: this.workingDirectory,
        gitBranch: gitInfo.branch,
        gitCommit: gitInfo.commit,
        operation: options.operation,
        tool: options.tool,
        automatic: options.automatic || false,
        ...(options.isSafetyCheckpoint ? { safety: true } : {}),
      },
      tags: options.tags || [],
      parentId: this.checkpoints.length > 0
        ? this.checkpoints[this.currentIndex]?.id
        : undefined,
    };

    if (options.isSafetyCheckpoint) {
      this.checkpoints.push(checkpoint);
    } else {
      // Clear abandoned non-safety redo checkpoints after currentIndex while preserving safety checkpoints.
      if (!options.preserveCheckpointId && this.currentIndex < this.checkpoints.length - 1) {
        const head = this.checkpoints.slice(0, this.currentIndex + 1);
        const tail = this.checkpoints.slice(this.currentIndex + 1);
        const removed = tail.filter(cp => !this.isSafetyCheckpoint(cp));
        const preservedSafety = tail.filter(cp => this.isSafetyCheckpoint(cp));
        if (removed.length > 0) {
          await Promise.allSettled(
            removed.map(cp => this.deleteCheckpointFiles(cp))
          );
        }
        this.checkpoints = [...head, ...preservedSafety];
      }

      this.checkpoints.push(checkpoint);
      this.currentIndex = this.checkpoints.length - 1;
    }

    // Enforce max checkpoints
    await this.enforceMaxCheckpoints(options.preserveCheckpointId);

    await this.saveIndex();
    this.emit('checkpoint:created', {
      checkpoint: {
        id: checkpoint.id,
        name: checkpoint.name,
        timestamp: checkpoint.timestamp,
        files: checkpoint.files.map(f => ({ relativePath: f.relativePath })),
      },
    });

    return checkpoint;
  }

  /**
   * Snapshot a single file
   */
  private async snapshotFile(filePath: string, checkpointId: string): Promise<CheckpointFile | null> {
    const fullPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.workingDirectory, filePath);

    const relativePath = path.relative(this.workingDirectory, fullPath);

    // Check exclude patterns
    if (this.isExcluded(relativePath)) {
      return null;
    }

    const exists = await fs.pathExists(fullPath);

    if (!exists) {
      return {
        path: fullPath,
        relativePath,
        hash: '',
        size: 0,
        mode: 0,
        exists: false,
        isNew: false,
        isDeleted: true,
      };
    }

    const stats = await fs.stat(fullPath);

    // Skip large files
    if (stats.size > this.config.maxFileSize) {
      return null;
    }

    // Read and hash content
    const content = await fs.readFile(fullPath);
    const hash = crypto.createHash('sha256').update(content).digest('hex');

    // Save file content
    const storagePath = path.join(
      this.checkpointsDir,
      'files',
      checkpointId,
      relativePath
    );
    await fs.ensureDir(path.dirname(storagePath));
    await fs.writeFile(storagePath, content);

    // Check if this is a new file
    const isNew = !this.checkpoints.some(cp =>
      cp.files.some(f => f.relativePath === relativePath && f.exists)
    );

    return {
      path: fullPath,
      relativePath,
      hash,
      size: stats.size,
      mode: stats.mode,
      exists: true,
      isNew,
      isDeleted: false,
    };
  }

  /**
   * Check if a path matches exclude patterns
   */
  private isExcluded(relativePath: string): boolean {
    // Patterns are written with `/`; Windows relative paths use `\`.
    const candidate = this.pathSeparator === '\\' ? relativePath.replace(/\\/g, '/') : relativePath;
    const anyDepth = this.config.excludePatterns.filter((p) => ANY_DEPTH_EXCLUDES.includes(p));
    if (buildExcludeMatcher(anyDepth, false)(candidate)) return true;
    return this.config.excludePatterns.some((pattern) => this.matchGlob(candidate, pattern));
  }

  /**
   * Simple glob matching
   */
  private matchGlob(path: string, pattern: string): boolean {
    const regexPattern = pattern
      .replace(/(?<!\\)\./g, '\\.')
      .replace(/\*\*/g, '{{GLOBSTAR}}')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/{{GLOBSTAR}}/g, '.*');

    return new RegExp(`^${regexPattern}$`).test(path);
  }

  /**
   * Get tracked files in working directory
   */
  private async getTrackedFiles(): Promise<string[]> {
    const files: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relativePath = path.relative(this.workingDirectory, fullPath);

        if (this.isExcluded(relativePath)) {
          continue;
        }

        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          files.push(fullPath);
        }
      }
    };

    await walk(this.workingDirectory);
    return files;
  }

  /**
   * Execute a git command asynchronously using spawn (secure)
   */
  private execGitCommand(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const proc = spawn('git', withGitSafety(args, this.workingDirectory), { cwd: this.workingDirectory });
      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => { stdout += data.toString(); });
      proc.stderr.on('data', (data) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(new Error(stderr || `git command failed with code ${code}`));
        }
      });

      proc.on('error', reject);
    });
  }

  /**
   * Get git info (async version)
   */
  private async getGitInfoAsync(): Promise<{ branch?: string; commit?: string }> {
    // Even on failure, both Git processes must release their working directory on Windows.
    const [branch, commit] = await Promise.allSettled([
      this.execGitCommand(['rev-parse', '--abbrev-ref', 'HEAD']),
      this.execGitCommand(['rev-parse', '--short', 'HEAD']),
    ]);
    if (branch.status === 'rejected' || commit.status === 'rejected') return {};
    return { branch: branch.value, commit: commit.value };
  }

  /**
   * Get git info (sync wrapper for compatibility - prefers cached value)
   */
  private getGitInfo(): { branch?: string; commit?: string } {
    // Return empty object synchronously, actual git info is fetched async in createCheckpoint
    return {};
  }

  private isSafetyCheckpoint(checkpoint: Checkpoint): boolean {
    return checkpoint.metadata.safety === true;
  }

  private findPreviousUndoIndex(): number {
    for (let i = this.currentIndex - 1; i >= 0; i--) {
      const candidate = this.checkpoints[i];
      if (candidate && !this.isSafetyCheckpoint(candidate)) {
        return i;
      }
    }
    return -1;
  }

  private findNextRedoIndex(): number {
    for (let i = this.currentIndex + 1; i < this.checkpoints.length; i++) {
      const candidate = this.checkpoints[i];
      if (candidate && !this.isSafetyCheckpoint(candidate)) {
        return i;
      }
    }
    return -1;
  }

  /**
   * Undo to previous checkpoint
   */
  async undo(): Promise<UndoResult | null> {
    await this.initialization;
    const targetIndex = this.findPreviousUndoIndex();
    if (targetIndex < 0) {
      this.emit('undo:noop', { reason: 'No previous checkpoint' });
      return null;
    }

    const targetCheckpoint = this.checkpoints[targetIndex];
    if (!targetCheckpoint) {
      this.emit('undo:noop', { reason: 'No previous checkpoint' });
      return null;
    }
    return this.restoreCheckpoint(targetCheckpoint, 'undo');
  }

  /**
   * Redo to next checkpoint
   */
  async redo(): Promise<UndoResult | null> {
    await this.initialization;
    const targetIndex = this.findNextRedoIndex();
    if (targetIndex < 0) {
      this.emit('redo:noop', { reason: 'No next checkpoint' });
      return null;
    }

    const targetCheckpoint = this.checkpoints[targetIndex];
    if (!targetCheckpoint) {
      this.emit('redo:noop', { reason: 'No next checkpoint' });
      return null;
    }
    return this.restoreCheckpoint(targetCheckpoint, 'redo');
  }

  /**
   * Record the post-action file state produced by an agent modification.
   */
  recordAgentWrite(filePath: string): RecordedFileState | null {
    const fullPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.workingDirectory, filePath);
    return recordAgentFileModification(fullPath);
  }

  private async captureActualFileState(fullPath: string): Promise<RecordedFileState> {
    const updatedAt = new Date().toISOString();
    const exists = await fs.pathExists(fullPath);
    if (!exists) {
      return { path: fullPath, exists: false, hash: '', size: 0, mode: 0, updatedAt };
    }
    const stats = await fs.stat(fullPath);
    const raw = await fs.readFile(fullPath);
    const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    return {
      path: fullPath,
      exists: true,
      hash,
      size: bytes.length,
      mode: stats.mode & 0o7777,
      updatedAt,
    };
  }

  /**
   * Restore a specific checkpoint
   */
  async restoreCheckpoint(checkpoint: Checkpoint, operation: 'undo' | 'redo' | 'restore'): Promise<UndoResult> {
    await this.initialization;
    const restoredFiles: string[] = [];
    const conflicts: RestoreConflict[] = [];
    const errors: Array<{ path: string; error: string }> = [];

    const priorCheckpoint = this.getCurrentCheckpoint();
    const priorCheckpointId = priorCheckpoint?.id;
    const priorIndex = this.currentIndex;

    // Create a safety checkpoint before restore so current state (including any external edit) is preserved
    const safetyCheckpoint = await this.createCheckpoint({
      name: `Before ${operation}`,
      preserveCheckpointId: checkpoint.id,
      operation: operation,
      automatic: true,
      isSafetyCheckpoint: true,
    });

    for (const file of checkpoint.files) {
      const targetPath = path.join(this.workingDirectory, file.relativePath);
      try {
        let expected: RecordedFileState | undefined = getRecordedAgentFileState(targetPath);

        if (!expected && priorCheckpoint && priorCheckpoint.id !== checkpoint.id) {
          const priorFile = priorCheckpoint.files.find(f => f.relativePath === file.relativePath);
          if (priorFile) {
            expected = {
              path: targetPath,
              exists: priorFile.exists && !priorFile.isDeleted,
              hash: priorFile.hash,
              size: priorFile.size,
              mode: priorFile.mode & 0o7777,
              updatedAt: new Date(priorCheckpoint.timestamp).toISOString(),
            };
          }
        }

        const disposition = assessFileRestore({
          fullPath: targetPath,
          relativePath: file.relativePath,
          expected,
          actual: await this.captureActualFileState(targetPath),
          target: { ...file, exists: file.exists && !file.isDeleted, mode: file.mode & 0o7777 },
        });
        if (disposition === 'unchanged') continue;
        if (disposition !== 'restore') {
          conflicts.push(disposition);
          continue;
        }

        const storagePath = path.join(
          this.checkpointsDir,
          'files',
          checkpoint.id,
          file.relativePath
        );

        if (file.isDeleted || !file.exists) {
          await fs.remove(targetPath);
        } else {
          if (!(await fs.pathExists(storagePath))) {
            throw new Error('Stored checkpoint content is missing');
          }
          await fs.ensureDir(path.dirname(targetPath));
          await fs.copy(storagePath, targetPath);
          await fs.chmod(targetPath, file.mode & 0o7777);
        }
        restoredFiles.push(file.relativePath);
        recordAgentFileModification(targetPath);
      } catch (error) {
        errors.push({
          path: file.relativePath,
          error: getErrorMessage(error),
        });
      }
    }

    if (conflicts.length > 0 || errors.length > 0) {
      // Keep the prior active checkpoint index so retrying restore still detects unresolved conflicts.
      if (priorCheckpointId) {
        const keptPriorIndex = this.checkpoints.findIndex(c => c.id === priorCheckpointId);
        if (keptPriorIndex !== -1) {
          this.currentIndex = keptPriorIndex;
        }
      } else if (priorIndex >= 0 && priorIndex < this.checkpoints.length) {
        this.currentIndex = priorIndex;
      }
    } else {
      const checkpointIndex = this.checkpoints.findIndex(c => c.id === checkpoint.id);
      if (checkpointIndex !== -1) {
        this.currentIndex = checkpointIndex;
      } else {
        errors.push({ path: checkpoint.id, error: 'Checkpoint is no longer in history' });
      }
    }

    await this.saveIndex();

    const result: UndoResult = {
      success: errors.length === 0 && conflicts.length === 0,
      checkpoint,
      safetyCheckpoint,
      safetyCheckpointId: safetyCheckpoint.id,
      restoredFiles,
      conflicts,
      errors,
    };

    // Emit typed event based on operation
    const eventPayload = {
      success: result.success,
      checkpoint: { id: checkpoint.id, name: checkpoint.name },
      safetyCheckpointId: safetyCheckpoint.id,
      restoredFiles: result.restoredFiles,
      conflicts: result.conflicts,
      errors: result.errors,
    };

    if (operation === 'undo') {
      this.emit('undo:complete', eventPayload);
    } else if (operation === 'redo') {
      this.emit('redo:complete', eventPayload);
    } else {
      this.emit('restore:complete', eventPayload);
    }

    return result;
  }

  /**
   * Get diff between two checkpoints
   */
  async getDiff(fromId: string, toId: string): Promise<FileChange[]> {
    await this.initialization;
    const fromCheckpoint = this.checkpoints.find(c => c.id === fromId);
    const toCheckpoint = this.checkpoints.find(c => c.id === toId);

    if (!fromCheckpoint || !toCheckpoint) {
      throw new Error('Checkpoint not found. Use listCheckpoints() to see available checkpoints.');
    }

    const changes: FileChange[] = [];

    // Create maps for easier lookup
    const fromFiles = new Map(fromCheckpoint.files.map(f => [f.relativePath, f]));
    const toFiles = new Map(toCheckpoint.files.map(f => [f.relativePath, f]));

    // Find all unique paths
    const allPaths = new Set([
      ...fromFiles.keys(),
      ...toFiles.keys(),
    ]);

    for (const relativePath of allPaths) {
      const fromFile = fromFiles.get(relativePath);
      const toFile = toFiles.get(relativePath);

      let change: FileChange | null = null;

      if (!fromFile && toFile && toFile.exists) {
        // File was created
        const content = await this.getCheckpointFileContent(toCheckpoint.id, relativePath);
        change = {
          path: relativePath,
          type: 'created',
          newContent: content,
        };
      } else if (fromFile && fromFile.exists && (!toFile || !toFile.exists)) {
        // File was deleted
        const content = await this.getCheckpointFileContent(fromCheckpoint.id, relativePath);
        change = {
          path: relativePath,
          type: 'deleted',
          oldContent: content,
        };
      } else if (fromFile && toFile && fromFile.hash !== toFile.hash) {
        // File was modified
        const oldContent = await this.getCheckpointFileContent(fromCheckpoint.id, relativePath);
        const newContent = await this.getCheckpointFileContent(toCheckpoint.id, relativePath);

        const diffs = this.dmp.diff_main(oldContent || '', newContent || '');
        this.dmp.diff_cleanupSemantic(diffs);
        const patchText = this.dmp.patch_toText(
          this.dmp.patch_make(oldContent || '', diffs)
        );

        change = {
          path: relativePath,
          type: 'modified',
          oldContent,
          newContent,
          diff: patchText,
        };
      }

      if (change) {
        changes.push(change);
      }
    }

    return changes;
  }

  /**
   * Get file content from checkpoint
   */
  private async getCheckpointFileContent(checkpointId: string, relativePath: string): Promise<string | undefined> {
    const storagePath = path.join(
      this.checkpointsDir,
      'files',
      checkpointId,
      relativePath
    );

    try {
      return await fs.readFile(storagePath, 'utf-8');
    } catch {
      return undefined;
    }
  }

  /**
   * Delete checkpoint files
   */
  private async deleteCheckpointFiles(checkpoint: Checkpoint): Promise<void> {
    const filesDir = path.join(this.checkpointsDir, 'files', checkpoint.id);
    await fs.remove(filesDir);
  }

  /**
   * Enforce maximum checkpoints
   */
  private async enforceMaxCheckpoints(preserveCheckpointId?: string): Promise<void> {
    while (this.checkpoints.length > this.config.maxCheckpoints) {
      let index = this.checkpoints.findIndex(
        cp => cp.id !== preserveCheckpointId && !this.isSafetyCheckpoint(cp),
      );
      if (index === -1) {
        index = this.checkpoints.findIndex(cp => cp.id !== preserveCheckpointId);
      }
      if (index === -1) break;
      const [oldest] = this.checkpoints.splice(index, 1);
      if (oldest) await this.deleteCheckpointFiles(oldest);
      if (this.currentIndex >= index && this.currentIndex > 0) {
        this.currentIndex--;
      }
    }
    // Ensure index stays within bounds
    if (this.currentIndex >= this.checkpoints.length) {
      this.currentIndex = Math.max(0, this.checkpoints.length - 1);
    }
  }

  /**
   * Check if operation should trigger auto-checkpoint
   */
  shouldAutoCheckpoint(operation: string): boolean {
    if (!this.config.checkpointOnDangerousOps) return false;

    const lowerOp = operation.toLowerCase();
    return DANGEROUS_OPERATIONS.some(op => lowerOp.includes(op));
  }

  /**
   * Start auto-checkpoint timer
   */
  private startAutoCheckpoint(): void {
    this.autoCheckpointTimer = setInterval(async () => {
      try {
        await this.createCheckpoint({
          name: 'Auto checkpoint',
          operation: 'auto',
          automatic: true,
        });
      } catch {
        // Ignore auto-checkpoint errors
      }
    }, this.config.autoCheckpointInterval);
  }

  /**
   * Stop auto-checkpoint timer
   */
  private stopAutoCheckpoint(): void {
    if (this.autoCheckpointTimer) {
      clearInterval(this.autoCheckpointTimer);
      this.autoCheckpointTimer = null;
    }
  }

  /**
   * Get all checkpoints
   */
  getCheckpoints(): Checkpoint[] {
    return [...this.checkpoints];
  }

  /**
   * Get current checkpoint
   */
  getCurrentCheckpoint(): Checkpoint | null {
    return this.checkpoints[this.currentIndex] || null;
  }

  /**
   * Get checkpoint by ID
   */
  getCheckpoint(id: string): Checkpoint | undefined {
    return this.checkpoints.find(c => c.id === id);
  }

  /**
   * Search checkpoints by tag or name
   */
  searchCheckpoints(query: string): Checkpoint[] {
    const lowerQuery = query.toLowerCase();
    return this.checkpoints.filter(c =>
      c.name.toLowerCase().includes(lowerQuery) ||
      c.tags.some(t => t.toLowerCase().includes(lowerQuery)) ||
      c.description?.toLowerCase().includes(lowerQuery)
    );
  }

  /**
   * Tag a checkpoint
   */
  async tagCheckpoint(id: string, tag: string): Promise<void> {
    await this.initialization;
    const checkpoint = this.checkpoints.find(c => c.id === id);
    if (!checkpoint) {
      throw new Error('Checkpoint not found. Use listCheckpoints() to see available checkpoints.');
    }

    if (!checkpoint.tags.includes(tag)) {
      checkpoint.tags.push(tag);
      await this.saveIndex();
    }
  }

  /**
   * Rename a checkpoint
   */
  async renameCheckpoint(id: string, name: string): Promise<void> {
    await this.initialization;
    const checkpoint = this.checkpoints.find(c => c.id === id);
    if (!checkpoint) {
      throw new Error('Checkpoint not found. Use listCheckpoints() to see available checkpoints.');
    }

    checkpoint.name = name;
    await this.saveIndex();
  }

  /**
   * Delete a checkpoint
   */
  async deleteCheckpoint(id: string): Promise<void> {
    await this.initialization;
    const index = this.checkpoints.findIndex(c => c.id === id);
    if (index === -1) {
      throw new Error('Checkpoint not found. Use listCheckpoints() to see available checkpoints.');
    }

    const checkpoint = this.checkpoints[index];
    if (!checkpoint) {
      throw new Error('Checkpoint not found. Use listCheckpoints() to see available checkpoints.');
    }
    await this.deleteCheckpointFiles(checkpoint);
    this.checkpoints.splice(index, 1);

    if (this.currentIndex >= index) {
      this.currentIndex = this.checkpoints.length === 0 ? -1 : Math.max(0, this.currentIndex - 1);
    }

    await this.saveIndex();
    this.emit('checkpoint:deleted', { id });
  }

  /**
   * Can undo
   */
  canUndo(): boolean {
    return this.findPreviousUndoIndex() >= 0;
  }

  /**
   * Can redo
   */
  canRedo(): boolean {
    return this.findNextRedoIndex() >= 0;
  }

  /**
   * Format status
   */
  formatStatus(): string {
    const current = this.getCurrentCheckpoint();

    const lines = [
      '╔══════════════════════════════════════════════════════════════╗',
      '║                    ↩️  CHECKPOINT MANAGER                     ║',
      '╠══════════════════════════════════════════════════════════════╣',
      `║ Total Checkpoints: ${this.checkpoints.length.toString().padEnd(40)}║`,
      `║ Current Position:  ${(this.currentIndex + 1)}/${this.checkpoints.length}${''.padEnd(37)}║`,
      `║ Can Undo:          ${this.canUndo() ? '✅ Yes' : '❌ No'}${''.padEnd(35)}║`,
      `║ Can Redo:          ${this.canRedo() ? '✅ Yes' : '❌ No'}${''.padEnd(35)}║`,
      '╠══════════════════════════════════════════════════════════════╣',
    ];

    if (current) {
      lines.push('║ CURRENT CHECKPOINT                                           ║');
      lines.push(`║ Name: ${current.name.slice(0, 50).padEnd(53)}║`);
      lines.push(`║ Time: ${new Date(current.timestamp).toLocaleString().padEnd(53)}║`);
      lines.push(`║ Files: ${current.files.length.toString().padEnd(52)}║`);
    }

    lines.push('╠══════════════════════════════════════════════════════════════╣');

    // Show recent checkpoints
    const recent = this.checkpoints.slice(-5).reverse();
    if (recent.length > 0) {
      lines.push('║ RECENT CHECKPOINTS                                           ║');
      for (const cp of recent) {
        const marker = cp.id === current?.id ? '→' : ' ';
        const auto = cp.metadata.automatic ? '🤖' : '👤';
        lines.push(`║ ${marker} ${auto} ${cp.name.slice(0, 45).padEnd(45)} ${cp.files.length} files ║`);
      }
    }

    lines.push('╠══════════════════════════════════════════════════════════════╣');
    lines.push('║ /undo | /redo | /checkpoint create <name>                    ║');
    lines.push('║ /checkpoint list | /checkpoint restore <id>                  ║');
    lines.push('╚══════════════════════════════════════════════════════════════╝');

    return lines.join('\n');
  }

  /**
   * Dispose and clean up resources
   */
  dispose(): void {
    this.closed = true;
    this.stopAutoCheckpoint();
    try {
      this.saveIndexSync();
    } finally {
      // Use TypedEventEmitter's dispose method to clean up listeners and history
      super.dispose();
    }
  }
}

// Factory function
export function createCheckpointManager(
  workingDirectory: string,
  config?: Partial<CheckpointConfig>
): CheckpointManager {
  return new CheckpointManager(workingDirectory, config);
}
