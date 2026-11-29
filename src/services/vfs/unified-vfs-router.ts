import { AsyncLocalStorage } from "node:async_hooks";
import fs from "fs-extra";
import * as path from "path";
import { measureLatency } from "../../optimization/latency-optimizer.js";
import { getWorkspaceIsolation, type PathValidationResult } from "../../workspace/workspace-isolation.js";
import {
  checkSecretFileAccess,
  formatSecretRefusal,
  type SecretFileAccess,
} from "../../security/secret-files.js";
import { writeGuardRefusal } from "../../security/write-guard.js";

export interface IFileStat {
  isDirectory(): boolean;
  isFile(): boolean;
  size: number;
  mtime: Date;
}

export interface VfsEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
}

export interface IVfsProvider {
  readFile(path: string, encoding?: string): Promise<string>;
  readFileBuffer(path: string): Promise<Buffer>;
  writeFile(path: string, content: string, encoding?: string): Promise<void>;
  writeFileBuffer(path: string, content: Buffer): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<IFileStat>;
  readdir(path: string): Promise<string[]>;
  readDirectory(path: string): Promise<VfsEntry[]>;
  ensureDir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  /** `access` defaults to 'read'; writers pass 'write' (read-only whitelist, credential stores). */
  resolvePath(
    filePath: string,
    baseDir: string,
    access?: SecretFileAccess
  ): { valid: boolean; resolved: string; error?: string };
}

/**
 * Text file I/O delegated to another surface for one async flow — an ACP
 * editor (`fs/read_text_file` / `fs/write_text_file`) so the agent reads
 * unsaved buffers and its edits land in the editor. A missing method keeps the
 * disk path for that operation.
 */
export interface TextFileDelegate {
  readTextFile?(absolutePath: string): Promise<string>;
  writeTextFile?(absolutePath: string, content: string): Promise<void>;
}

const UTF8_ENCODINGS = new Set(["utf-8", "utf8"]);

/**
 * Unified Virtual File System Router
 * Centralizes all file operations to prevent "Split Brain" scenarios and enable
 * virtual file systems (e.g. for testing, archives, or remote sync).
 */
export class UnifiedVfsRouter implements IVfsProvider {
  private static instance: UnifiedVfsRouter;
  private providers: Map<string, IVfsProvider> = new Map();
  private readonly textFileDelegate = new AsyncLocalStorage<TextFileDelegate>();

  private constructor() {}

  /** Route utf-8 text reads/writes of `fn`'s async flow through `delegate`. */
  withTextFileDelegate<T>(delegate: TextFileDelegate, fn: () => Promise<T>): Promise<T> {
    return this.textFileDelegate.run(delegate, fn);
  }

  static get Instance(): UnifiedVfsRouter {
    if (!UnifiedVfsRouter.instance) {
      UnifiedVfsRouter.instance = new UnifiedVfsRouter();
    }
    return UnifiedVfsRouter.instance;
  }

  /**
   * Default implementation using physical file system (fs-extra)
   * File operations are wrapped with latency measurement for performance tracking.
   */
  async readFile(filePath: string, encoding: string = "utf-8"): Promise<string> {
    const verdict = checkSecretFileAccess(filePath, 'read');
    if (verdict.secret) throw new Error(formatSecretRefusal(filePath, verdict));
    const delegate = this.textFileDelegate.getStore();
    if (delegate?.readTextFile && UTF8_ENCODINGS.has(encoding.toLowerCase())) {
      return measureLatency('file_read', () => delegate.readTextFile!(path.resolve(filePath)));
    }
    return measureLatency('file_read', () =>
      fs.readFile(filePath, encoding as BufferEncoding)
    );
  }

  async readFileBuffer(filePath: string): Promise<Buffer> {
    const verdict = checkSecretFileAccess(filePath, 'read');
    if (verdict.secret) throw new Error(formatSecretRefusal(filePath, verdict));
    return measureLatency('file_read_buffer', () =>
      fs.readFile(filePath)
    );
  }

  async writeFile(filePath: string, content: string, encoding: string = "utf-8"): Promise<void> {
    filePath = this.resolveWritePath(filePath);
    const delegate = this.textFileDelegate.getStore();
    if (delegate?.writeTextFile && UTF8_ENCODINGS.has(encoding.toLowerCase())) {
      await measureLatency('file_write', () => delegate.writeTextFile!(path.resolve(filePath), content));
      return;
    }
    await measureLatency('file_write', () =>
      fs.writeFile(filePath, content, encoding as BufferEncoding)
    );
  }

  async writeFileBuffer(filePath: string, content: Buffer): Promise<void> {
    filePath = this.resolveWritePath(filePath);
    await measureLatency('file_write_buffer', () =>
      fs.writeFile(filePath, content)
    );
  }

  async exists(filePath: string): Promise<boolean> {
    return fs.pathExists(filePath);
  }

  async stat(filePath: string): Promise<IFileStat> {
    return fs.stat(filePath);
  }

  async readdir(dirPath: string): Promise<string[]> {
    return fs.readdir(dirPath);
  }

  async readDirectory(dirPath: string): Promise<VfsEntry[]> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.map(entry => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile()
    }));
  }

  async ensureDir(dirPath: string): Promise<void> {
    return fs.ensureDir(this.resolveWritePath(dirPath));
  }

  /** Enforce the editor's destination policy at the effect, including delegates. */
  private resolveWritePath(filePath: string): string {
    const result = this.resolvePath(
      path.resolve(filePath),
      getWorkspaceIsolation().getConfig().workspaceRoot,
      'write'
    );
    if (!result.valid) {
      throw new Error(result.error ?? `Write access denied: ${filePath}`);
    }
    return result.resolved;
  }

  async remove(filePath: string): Promise<void> {
    return fs.remove(filePath);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    return fs.rename(oldPath, newPath);
  }

  /**
   * Validates path traversal prevention using workspace isolation.
   * Delegates to WorkspaceIsolation for comprehensive security checks:
   * - Workspace boundary validation
   * - Path traversal prevention
   * - Symlink escape detection
   * - Blocked path enforcement
   * - System whitelist support
   */
  resolvePath(
    filePath: string,
    baseDir: string,
    access: SecretFileAccess = 'read'
  ): { valid: boolean; resolved: string; error?: string } {
    const isolation = getWorkspaceIsolation();

    // If isolation is disabled, fall back to basic path validation (which
    // still refuses credential files).
    if (!isolation.getConfig().enabled) {
      return this.basicResolvePath(filePath, baseDir, access);
    }

    // Use workspace isolation for comprehensive validation
    const target = typeof filePath === 'string' && filePath
      ? path.resolve(baseDir, filePath)
      : filePath;
    const result = isolation.validatePath(target, 'vfs_resolve', access);

    return {
      valid: result.valid,
      resolved: result.resolved,
      error: result.error,
    };
  }

  /**
   * Basic path resolution without workspace isolation.
   * Used as fallback when isolation is disabled.
   */
  private basicResolvePath(
    filePath: string,
    baseDir: string,
    access: SecretFileAccess = 'read'
  ): { valid: boolean; resolved: string; error?: string } {
    const resolved = path.resolve(baseDir, filePath);

    const secret = checkSecretFileAccess(resolved, access);
    if (secret.secret) {
      return { valid: false, resolved, error: formatSecretRefusal(filePath, secret) };
    }
    const normalizedBase = path.normalize(baseDir);
    const normalizedResolved = path.normalize(resolved);

    // First check: normalized path must be within base directory
    if (!normalizedResolved.startsWith(normalizedBase + path.sep) &&
        normalizedResolved !== normalizedBase) {
      return {
        valid: false,
        resolved,
        error: `Path traversal not allowed: ${filePath} resolves outside project directory`
      };
    }

    // Second check: resolve symlinks through the nearest EXISTING ancestor, so
    // `link/new-file` (where `link` points outside) is caught before a create,
    // not only when the final file already exists.
    // Note: We use fs directly here because realpath is a physical FS concept
    let realBase: string;
    try {
      realBase = fs.realpathSync(baseDir);
    } catch (_err) {
      return {
        valid: false,
        resolved,
        error: `Project directory cannot be resolved: ${baseDir}`
      };
    }
    let ancestor = resolved;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    let realPath: string;
    try {
      const realAncestor = fs.realpathSync(ancestor);
      const suffix = path.relative(ancestor, resolved);
      realPath = suffix ? path.resolve(realAncestor, suffix) : realAncestor;
    } catch (_err) {
      // Fail closed: an ancestor exists but cannot be resolved (permissions,
      // symlink loop) — we cannot prove where the path lands.
      return {
        valid: false,
        resolved,
        error: `Path cannot be resolved safely: ${filePath}`
      };
    }
    if (!realPath.startsWith(realBase + path.sep) && realPath !== realBase) {
      return {
        valid: false,
        resolved,
        error: `Symlink traversal not allowed: ${filePath} points outside project directory`
      };
    }

    if (access === 'write') {
      const guard = writeGuardRefusal({
        resolvedPath: resolved,
        workspaceRoots: [path.resolve(baseDir), realBase],
        access,
        displayPath: filePath,
      });
      if (guard) {
        return { valid: false, resolved, error: guard.error };
      }
    }

    return { valid: true, resolved };
  }

  /**
   * Validate a path using workspace isolation
   * Returns the full PathValidationResult for detailed error handling
   */
  validateWithIsolation(
    filePath: string,
    operation?: string,
    access: SecretFileAccess = 'read'
  ): PathValidationResult {
    return getWorkspaceIsolation().validatePath(filePath, operation, access);
  }
}
