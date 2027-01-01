/**
 * Workspace Isolation Module
 *
 * Provides security isolation to ensure file operations stay within the workspace.
 * Prevents access to files outside the current workspace directory.
 *
 * Security features:
 * - Validates all paths are under the workspace root
 * - Blocks path traversal attacks (../)
 * - Blocks symlinks pointing outside the workspace
 * - Whitelist for necessary system files
 * - Logs all blocked access attempts
 *
 * Configuration:
 * - Can be disabled with --allow-outside CLI flag
 * - Whitelist can be extended via configuration
 */

import fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';
import { EventEmitter } from 'events';
import { logger } from '../utils/logger.js';
import {
  checkSecretFileAccess,
  formatSecretRefusal,
  type SecretFileAccess,
} from '../security/secret-files.js';
import { exactPath, restrictionPath } from '../security/path-comparison.js';
import { currentWorkspaceScope, runInWorkspaceScope, type WorkspaceScope } from './session-scope.js';
import { canonicalViaExistingAncestor, pathSpelling, realPathOf, rootForms } from '../security/protected-project-paths.js';
import { writeGuardRefusal } from '../security/write-guard.js';

// ============================================================================
// Types
// ============================================================================

export interface WorkspaceIsolationConfig {
  /** Enable workspace isolation (default: true) */
  enabled: boolean;
  /** Workspace root directory */
  workspaceRoot: string;
  /** Additional allowed paths outside workspace */
  additionalAllowedPaths: string[];
  /** Log blocked access attempts (default: true) */
  logBlockedAccess: boolean;
  /** Strict mode - block even whitelisted paths (default: false) */
  strictMode: boolean;
}

export interface PathValidationResult {
  /** Whether the path is valid and allowed */
  valid: boolean;
  /** Resolved absolute path */
  resolved: string;
  /** Error message if invalid */
  error?: string;
  /** Reason for blocking */
  reason?:
    | 'outside_workspace'
    | 'path_traversal'
    | 'symlink_escape'
    | 'blocked_path'
    | 'secret_file'
    | 'read_only_path'
    | 'protected_project_path'
    | 'implementation_test_lock'
    | 'user_data_protected';
}

export interface BlockedAccessLog {
  timestamp: Date;
  requestedPath: string;
  resolvedPath: string;
  reason: string;
  operation: string;
}

// ============================================================================
// System Whitelist - Paths that are always accessible
// ============================================================================

/**
 * System directories that tools may need to access for proper functioning.
 *
 * Every system entry, including shared temporary directories, is READ-ONLY
 * for agent tools (a write under `~/.codebuddy` or a toolchain cache is refused
 * with `read_only_path`). Credential files below them (`codex-auth.json`,
 * `*.env`, `*auth*.json`, keys…) are refused for read too — see
 * `src/security/secret-files.ts`, which is checked BEFORE this list.
 */
const WRITABLE_SYSTEM_WHITELIST: readonly string[] = [];

const SYSTEM_WHITELIST: readonly string[] = [
  // Node.js and package management
  '/usr/lib/node_modules',
  '/usr/local/lib/node_modules',
  // Temporary directories
  os.tmpdir(),
  '/tmp',
  '/var/tmp',
  // Common development tool caches (read-only)
  path.join(os.homedir(), '.npm'),
  path.join(os.homedir(), '.yarn'),
  path.join(os.homedir(), '.pnpm-store'),
  path.join(os.homedir(), '.bun'),
  // Language runtimes
  path.join(os.homedir(), '.nvm'),
  path.join(os.homedir(), '.cargo'),
  path.join(os.homedir(), '.rustup'),
  path.join(os.homedir(), '.pyenv'),
  path.join(os.homedir(), '.local', 'share', 'mise'),
  // CodeBuddy config (for loading settings, sessions, etc.)
  path.join(os.homedir(), '.codebuddy'),
  path.join(os.homedir(), '.grok'),
  // VS Code extensions (for ripgrep, etc.)
  path.join(os.homedir(), '.vscode'),
  path.join(os.homedir(), '.vscode-server'),
];

/**
 * Paths that should never be accessed, even if they would otherwise be allowed.
 * These contain sensitive credentials and secrets.
 */
const BLOCKED_PATHS: readonly string[] = [
  path.join(os.homedir(), '.ssh'),
  path.join(os.homedir(), '.gnupg'),
  path.join(os.homedir(), '.aws', 'credentials'),
  path.join(os.homedir(), '.aws', 'config'),
  path.join(os.homedir(), '.docker', 'config.json'),
  path.join(os.homedir(), '.npmrc'),
  path.join(os.homedir(), '.netrc'),
  path.join(os.homedir(), '.config', 'gh', 'hosts.yml'),
  path.join(os.homedir(), '.config', 'gcloud', 'credentials.db'),
  path.join(os.homedir(), '.kube', 'config'),
  path.join(os.homedir(), '.codebuddy', 'credentials.enc'),
  '/etc/passwd',
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/security',
];

// `canonicalViaExistingAncestor` / `rootForms` live in protected-project-paths
// so the write guard and this isolation layer share one symlink resolution.
// A lexical root alone misses macOS `/tmp` → `/private/tmp` and a repo opened
// through a symlink.

// ============================================================================
// Workspace Isolation Class
// ============================================================================

export class WorkspaceIsolation extends EventEmitter {
  private config: WorkspaceIsolationConfig;
  /** Canonical (realpath) form of the workspace root, when it differs from the lexical one. */
  private canonicalWorkspaceRoot: string | null = null;
  private blockedAccessLog: BlockedAccessLog[] = [];
  private systemWhitelist: Set<string>;
  /** Whitelist entries that also accept writes (tmp dirs + operator-added paths). */
  private writableWhitelist: Set<string>;
  private blockedPaths: Set<string>;

  constructor(config: Partial<WorkspaceIsolationConfig> = {}) {
    super();
    this.config = {
      enabled: true,
      workspaceRoot: process.cwd(),
      additionalAllowedPaths: [],
      logBlockedAccess: true,
      strictMode: false,
      ...config,
    };

    // Normalize workspace root (lexical + canonical so a root reached through a
    // benign symlink, e.g. macOS /var → /private/var, still contains its realpaths)
    this.config.workspaceRoot = path.resolve(this.config.workspaceRoot);
    this.canonicalWorkspaceRoot = this.computeCanonicalRoot(this.config.workspaceRoot);

    // Build whitelist set for fast lookup (both forms of every entry)
    this.systemWhitelist = new Set(
      [...SYSTEM_WHITELIST, ...this.config.additionalAllowedPaths].flatMap(rootForms)
    );
    this.writableWhitelist = new Set(
      [...WRITABLE_SYSTEM_WHITELIST, ...this.config.additionalAllowedPaths].flatMap(rootForms)
    );

    // Build blocked paths set — both forms too, otherwise a secret reached
    // through a symlinked $HOME would be whitelisted canonically (e.g.
    // ~/.codebuddy) while only its lexical path is blocked.
    this.blockedPaths = new Set(BLOCKED_PATHS.flatMap(rootForms));
  }

  /**
   * Get current configuration
   */
  getConfig(): Readonly<WorkspaceIsolationConfig> {
    return { ...this.config };
  }

  /** The current turn's root, without changing the process-wide configuration. */
  getActiveWorkspaceRoot(): string {
    return currentWorkspaceScope()?.workspaceRoot ?? this.config.workspaceRoot;
  }

  /**
   * Update workspace root
   */
  setWorkspaceRoot(root: string): void {
    this.config.workspaceRoot = path.resolve(root);
    this.canonicalWorkspaceRoot = this.computeCanonicalRoot(this.config.workspaceRoot);
    this.emit('workspace:root-changed', this.config.workspaceRoot);
  }

  private computeCanonicalRoot(lexicalRoot: string): string | null {
    const canonical = canonicalViaExistingAncestor(lexicalRoot);
    return canonical && canonical !== lexicalRoot ? canonical : null;
  }

  /**
   * Enable or disable isolation
   */
  setEnabled(enabled: boolean): void {
    this.config.enabled = enabled;
    this.emit('isolation:toggled', enabled);

    if (!enabled) {
      logger.warn('Workspace isolation disabled - file access is unrestricted');
    }
  }

  /**
   * Add an allowed path to the whitelist
   */
  addAllowedPath(allowedPath: string): void {
    const resolved = path.resolve(allowedPath);
    this.config.additionalAllowedPaths.push(resolved);
    for (const form of rootForms(resolved)) {
      this.systemWhitelist.add(form);
      this.writableWhitelist.add(form);
    }
  }

  /**
   * Run an embedded actor against its own workspace without widening the
   * process-global whitelist. The root must already exist as a directory; both
   * its lexical and canonical paths are retained so a benign symlinked workspace
   * works while the normal realpath validation still catches escapes below it.
   */
  withWorkspaceRootAsync<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
    const lexicalRoot = path.resolve(workspaceRoot);
    if (this.isBlockedPath(lexicalRoot)) {
      return Promise.reject(new Error(`Scoped workspace root is protected: ${workspaceRoot}`));
    }

    let canonicalRoot: string;
    try {
      canonicalRoot = realPathOf(lexicalRoot);
      if (!fs.statSync(canonicalRoot).isDirectory()) {
        return Promise.reject(new Error(`Scoped workspace root is not a directory: ${workspaceRoot}`));
      }
    } catch (error) {
      return Promise.reject(
        new Error(
          `Scoped workspace root is unavailable: ${workspaceRoot} (${error instanceof Error ? error.message : String(error)})`
        )
      );
    }
    if (this.isBlockedPath(canonicalRoot)) {
      return Promise.reject(new Error(`Scoped workspace root resolves to a protected path: ${workspaceRoot}`));
    }

    return runInWorkspaceScope(this.scopeFor(lexicalRoot, lexicalRoot), fn);
  }

  /**
   * A scope holds its own root only. Nothing is inherited: work started by one
   * session must not open the files of another.
   */
  private scopeFor(workspaceRoot: string, cwd: string): WorkspaceScope {
    const forms = rootForms(workspaceRoot);
    return {
      workspaceRoot,
      cwd,
      allowedRoots: forms,
      replacesHost: !forms.some((form) => this.hostRoots().some((root) => exactPath(form).same(root))),
    };
  }

  private hostRoots(): string[] {
    return [this.config.workspaceRoot, ...(this.canonicalWorkspaceRoot ? [this.canonicalWorkspaceRoot] : [])];
  }

  /**
   * The one entry into the workspace of a session. `root` is the directory the
   * session was opened on, `cwd` the one it moved to since.
   *
   * - Root is the host directory: the host rules stay, and tools work in `cwd`.
   *   `cd packages/api` then `../web` remains inside the project.
   * - Any other root, a project below the host included, replaces the host: only
   *   that root is reachable, besides the paths granted explicitly (`--add-dir`).
   *
   * Without `root`, the active workspace is kept when it contains `cwd`; else
   * `cwd` is taken for the root, the strict reading. Returns a runner, so that a
   * stream enters the same scope at each step. A missing or protected directory
   * is not an error here: its files are refused one by one.
   */
  sessionScope(root: string | undefined, cwd: string): <T>(run: () => T) => T {
    const directory = path.resolve(cwd);
    const outer = currentWorkspaceScope();
    const contains = (parents: readonly string[]): boolean =>
      rootForms(directory).every((form) => parents.some((parent) => exactPath(form).inside(parent)));
    const base = root !== undefined ? path.resolve(root)
      : outer && contains(outer.allowedRoots) ? outer.workspaceRoot
        : directory;
    const scope = this.scopeFor(contains(rootForms(base)) ? base : directory, directory);
    // The plain CLI, in the directory it was started from: nothing to add.
    if (!outer && !scope.replacesHost && exactPath(directory).same(this.config.workspaceRoot)
      && exactPath(directory).same(process.cwd())) return (run) => run();
    return (run) => runInWorkspaceScope(scope, run);
  }

  /**
   * Check if a path is in the blocked list
   */
  private isBlockedPath(resolvedPath: string): boolean {
    return Array.from(this.blockedPaths).some((blocked) => restrictionPath(resolvedPath).inside(blocked));
  }

  /**
   * Check if a path is in the system whitelist
   */
  private isWhitelisted(resolvedPath: string, access: SecretFileAccess = 'read'): boolean {
    if (this.config.strictMode) {
      return false;
    }

    const list = access === 'write' ? this.writableWhitelist : this.systemWhitelist;

    return Array.from(list).some((allowed) => exactPath(resolvedPath).inside(allowed));
  }

  // Without a session a caller may open the raw relative path from the
  // process cwd. Validate both interpretations when the roots differ.
  private unscopedProcessPath(filePath: string): string | undefined {
    if (currentWorkspaceScope() || path.isAbsolute(filePath) || process.cwd() === this.config.workspaceRoot) return;
    return path.resolve(filePath);
  }

  // Only the lexical check of a relative path can use a cwd alias. Keep
  // checking both spellings for protected names and the real target for escapes.
  private isProcessAlias(resolved: string): boolean {
    const cwd = process.cwd();
    if (!exactPath(resolved).inside(cwd)) return false;
    try {
      return realPathOf(cwd) === (this.canonicalWorkspaceRoot ?? this.config.workspaceRoot);
    } catch {
      return false;
    }
  }

  /** Session-wide file grants apply only inside the workspace, including realpaths. */
  isWorkspaceWrite(filePath: string): boolean {
    const actual = this.unscopedProcessPath(filePath);
    if (actual && !this.isWorkspaceWriteTarget(actual, true)) return false;
    const resolved = path.resolve(currentWorkspaceScope()?.cwd ?? this.config.workspaceRoot, filePath);
    return this.isWorkspaceWriteTarget(resolved, false);
  }

  private isWorkspaceWriteTarget(resolved: string, fromProcess: boolean): boolean {
    const canonical = this.resolveViaExistingAncestor(resolved);
    return (this.isWithinWorkspace(resolved) || (fromProcess && this.isProcessAlias(resolved)))
      && canonical !== null && this.isWithinWorkspace(canonical);
  }

  /**
   * Check if a path is within the workspace
   */
  private isWithinWorkspace(resolvedPath: string): boolean {
    const scope = currentWorkspaceScope();
    const roots = [...(scope?.replacesHost ? [] : this.hostRoots()), ...(scope?.allowedRoots ?? [])];
    if (roots.some(root => exactPath(resolvedPath).inside(root))) return true;
    // A second spelling of the same entry must still pass the independent
    // real-target check. A lexical symlink is never a spelling alias.
    const name = pathSpelling(resolvedPath);
    return roots.some(root => exactPath(name).inside(root));
  }

  /**
   * Resolve the nearest existing ancestor and append the missing suffix.
   * `realpath(target)` cannot protect a create/write when the final file does
   * not exist yet; resolving its parent chain catches `workspace/link/new`
   * where `link` already points outside the workspace.
   */
  private resolveViaExistingAncestor(resolvedPath: string): string | null {
    return canonicalViaExistingAncestor(resolvedPath);
  }

  /**
   * Log a blocked access attempt
   */
  private logBlockedAccess(
    requestedPath: string,
    resolvedPath: string,
    reason: string,
    operation: string
  ): void {
    const logEntry: BlockedAccessLog = {
      timestamp: new Date(),
      requestedPath,
      resolvedPath,
      reason,
      operation,
    };

    this.blockedAccessLog.push(logEntry);

    // Keep only last 100 entries
    if (this.blockedAccessLog.length > 100) {
      this.blockedAccessLog.shift();
    }

    if (this.config.logBlockedAccess) {
      logger.warn('Workspace isolation blocked access', {
        requestedPath,
        resolvedPath,
        reason,
        operation,
        workspaceRoot: this.getActiveWorkspaceRoot(),
      });
    }

    this.emit('access:blocked', logEntry);
  }

  /**
   * Validate a file path against workspace isolation rules
   *
   * @param filePath - Path to validate (can be relative or absolute)
   * @param operation - Description of the operation (for logging)
   * @returns Validation result with resolved path or error
   */
  validatePath(
    filePath: string,
    operation: string = 'file access',
    access: SecretFileAccess = 'read'
  ): PathValidationResult {
    // Handle empty or invalid paths
    if (!filePath || typeof filePath !== 'string') {
      return {
        valid: false,
        resolved: '',
        error: 'Invalid file path: path must be a non-empty string',
        reason: 'path_traversal',
      };
    }

    // Normalize and resolve the path
    const resolved = path.resolve(
      currentWorkspaceScope()?.cwd ?? this.config.workspaceRoot,
      filePath,
    );

    const actual = this.unscopedProcessPath(filePath);
    if (actual) {
      const checked = this.validateResolvedPath(actual, actual, operation, access, true);
      if (!checked.valid) return { ...checked, resolved };
    }

    return this.validateResolvedPath(filePath, resolved, operation, access, false);
  }

  private validateResolvedPath(
    filePath: string, resolved: string, operation: string, access: SecretFileAccess, fromProcess: boolean,
  ): PathValidationResult {
    // Check if path is explicitly blocked (secrets, credentials)
    if (this.config.enabled && this.isBlockedPath(resolved)) {
      this.logBlockedAccess(filePath, resolved, 'blocked_path', operation);
      return {
        valid: false,
        resolved,
        error: `Access to protected path is blocked: ${filePath}`,
        reason: 'blocked_path',
      };
    }

    // Credential files: this deny list wins over the workspace, the system
    // whitelist AND `--allow-outside` (disabled isolation). Checked on the
    // lexical path and on its symlink-resolved form.
    const secret = checkSecretFileAccess(resolved, access);
    if (secret.secret) {
      this.logBlockedAccess(filePath, secret.matchedPath ?? resolved, 'secret_file', operation);
      return {
        valid: false,
        resolved,
        error: formatSecretRefusal(filePath, secret),
        reason: 'secret_file',
      };
    }

    // Project .git / hooks.json / settings.json, and the dev-loop test lock.
    // Runs even when isolation is disabled: `--allow-outside` must not reopen them.
    if (access === 'write') {
      const scoped = currentWorkspaceScope()?.allowedRoots ?? [];
      const guard = writeGuardRefusal({
        resolvedPath: resolved,
        workspaceRoots: [...new Set([
          ...rootForms(this.config.workspaceRoot),
          ...(this.canonicalWorkspaceRoot ? rootForms(this.canonicalWorkspaceRoot) : []),
          ...scoped.flatMap((root) => rootForms(root)),
        ])],
        access,
        displayPath: filePath,
      });
      if (guard) {
        this.logBlockedAccess(filePath, resolved, guard.reason, operation);
        return {
          valid: false,
          resolved,
          error: guard.error,
          reason: guard.reason,
        };
      }
    }

    // If isolation is disabled, allow everything else
    if (!this.config.enabled) {
      return {
        valid: true,
        resolved,
      };
    }

    // Check if path is within workspace
    const isInWorkspace = this.isWithinWorkspace(resolved) || (fromProcess && this.isProcessAlias(resolved));

    // Check if path is in system whitelist
    const isWhitelisted = this.isWhitelisted(resolved);

    // The system whitelist is read-only outside the tmp directories.
    if (!isInWorkspace && isWhitelisted && access === 'write' && !this.isWhitelisted(resolved, 'write')) {
      this.logBlockedAccess(filePath, resolved, 'read_only_path', operation);
      return {
        valid: false,
        resolved,
        error: `Path is read-only for agent tools: ${filePath} (outside the workspace, whitelisted for reading only). Do not try to edit it; write inside the workspace and say so in your final answer.`,
        reason: 'read_only_path',
      };
    }

    // Allow if in workspace or whitelisted
    if (!isInWorkspace && !isWhitelisted) {
      this.logBlockedAccess(filePath, resolved, 'outside_workspace', operation);
      return {
        valid: false,
        resolved,
        error: `Path outside workspace not allowed: ${filePath} (workspace: ${this.getActiveWorkspaceRoot()}). Write the deliverable inside the workspace and name that path in your final answer; do not search the filesystem for a way around this.`,
        reason: 'outside_workspace',
      };
    }

    // Resolve the complete path when it exists, or its nearest existing parent
    // before a create. This closes the missing-target symlink escape.
    const realPath = this.resolveViaExistingAncestor(resolved);
    if (!realPath && access === 'write') {
      // A symlink loop or an unreadable link: the written path cannot be known.
      this.logBlockedAccess(filePath, resolved, 'symlink_escape', operation);
      return {
        valid: false,
        resolved,
        error: `Symlink cannot be resolved for a write: ${filePath}`,
        reason: 'symlink_escape',
      };
    }
    if (realPath) {
      if (this.isBlockedPath(realPath)) {
        this.logBlockedAccess(filePath, realPath, 'blocked_path_via_symlink', operation);
        return {
          valid: false,
          resolved,
          error: `Symlink to protected path is blocked: ${filePath} -> ${realPath}`,
          reason: 'symlink_escape',
        };
      }

      const realIsInWorkspace = this.isWithinWorkspace(realPath);
      const realIsWhitelisted = this.isWhitelisted(realPath, access);

      if (!realIsInWorkspace && !realIsWhitelisted) {
        this.logBlockedAccess(filePath, realPath, 'symlink_escape', operation);
        return {
          valid: false,
          resolved,
          error: `Symlink traversal not allowed: ${filePath} points to ${realPath} (outside workspace)`,
          reason: 'symlink_escape',
        };
      }
    }

    return {
      valid: true,
      resolved,
    };
  }

  /**
   * Validate multiple paths at once
   */
  validatePaths(
    filePaths: string[],
    operation: string = 'file access',
    access: SecretFileAccess = 'read'
  ): {
    valid: boolean;
    results: Map<string, PathValidationResult>;
    errors: string[];
  } {
    const results = new Map<string, PathValidationResult>();
    const errors: string[] = [];

    for (const filePath of filePaths) {
      const result = this.validatePath(filePath, operation, access);
      results.set(filePath, result);
      if (!result.valid && result.error) {
        errors.push(result.error);
      }
    }

    return {
      valid: errors.length === 0,
      results,
      errors,
    };
  }

  /**
   * Quick check if a path is safe (returns boolean only)
   */
  isSafe(filePath: string): boolean {
    return this.validatePath(filePath, 'safety check').valid;
  }

  /**
   * Validate and resolve a path, throwing if invalid
   */
  resolveOrThrow(
    filePath: string,
    operation: string = 'file access',
    access: SecretFileAccess = 'read'
  ): string {
    const result = this.validatePath(filePath, operation, access);
    if (!result.valid) {
      throw new Error(result.error || 'Path validation failed');
    }
    return result.resolved;
  }

  /**
   * Get the blocked access log
   */
  getBlockedAccessLog(): readonly BlockedAccessLog[] {
    return [...this.blockedAccessLog];
  }

  /**
   * Clear the blocked access log
   */
  clearBlockedAccessLog(): void {
    this.blockedAccessLog = [];
  }

  /**
   * Format blocked access log for display
   */
  formatBlockedAccessLog(): string {
    if (this.blockedAccessLog.length === 0) {
      return 'No blocked access attempts.';
    }

    const lines = [
      '',
      'Blocked Access Log:',
      '-'.repeat(60),
    ];

    for (const entry of this.blockedAccessLog.slice(-20)) {
      const time = entry.timestamp.toISOString();
      lines.push(`  [${time}] ${entry.operation}`);
      lines.push(`    Path: ${entry.requestedPath}`);
      lines.push(`    Reason: ${entry.reason}`);
    }

    if (this.blockedAccessLog.length > 20) {
      lines.push(`  ... and ${this.blockedAccessLog.length - 20} more entries`);
    }

    lines.push('');
    return lines.join('\n');
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let workspaceIsolationInstance: WorkspaceIsolation | null = null;

/**
 * Get the workspace isolation singleton
 */
export function getWorkspaceIsolation(
  config?: Partial<WorkspaceIsolationConfig>
): WorkspaceIsolation {
  if (!workspaceIsolationInstance) {
    workspaceIsolationInstance = new WorkspaceIsolation(config);
  } else if (config) {
    // Update configuration
    if (config.workspaceRoot) {
      workspaceIsolationInstance.setWorkspaceRoot(config.workspaceRoot);
    }
    if (config.enabled !== undefined) {
      workspaceIsolationInstance.setEnabled(config.enabled);
    }
    if (config.additionalAllowedPaths) {
      for (const p of config.additionalAllowedPaths) {
        workspaceIsolationInstance.addAllowedPath(p);
      }
    }
  }
  return workspaceIsolationInstance;
}

/**
 * Reset the workspace isolation singleton (for testing)
 */
export function resetWorkspaceIsolation(): void {
  workspaceIsolationInstance = null;
}

/**
 * Initialize workspace isolation from CLI options
 */
export function initializeWorkspaceIsolation(options: {
  allowOutside?: boolean;
  directory?: string;
  additionalPaths?: string[];
}): WorkspaceIsolation {
  return getWorkspaceIsolation({
    enabled: !options.allowOutside,
    workspaceRoot: options.directory || process.cwd(),
    additionalAllowedPaths: options.additionalPaths || [],
  });
}

/**
 * Convenience function to validate a path
 */
export function validateWorkspacePath(
  filePath: string,
  operation?: string,
  access: SecretFileAccess = 'read'
): PathValidationResult {
  return getWorkspaceIsolation().validatePath(filePath, operation, access);
}

/**
 * Resolve tool-chosen defaults at call time, including embedded/concurrent
 * turns. This is not a write grant: callers must still validate the destination.
 */
export function resolveWorkspaceOutputPath(...segments: string[]): string {
  return path.resolve(getWorkspaceIsolation().getActiveWorkspaceRoot(), ...segments);
}

/** Current directory of the session, when a scope is active. */
export function scopedSessionDirectory(): string | undefined {
  return currentWorkspaceScope()?.cwd;
}

/** Directory a tool works in. */
export function sessionDirectory(): string {
  return scopedSessionDirectory() ?? process.cwd();
}

/** Root of the project a tool works for: stable when the session moves below it. */
export function sessionWorkspaceRoot(): string {
  return currentWorkspaceScope()?.workspaceRoot ?? process.cwd();
}

/** True when the host directory is outside the workspace of the session. */
export function sessionReplacesHost(): boolean {
  return currentWorkspaceScope()?.replacesHost === true;
}

function sessionPath(requested: string, operation: string, access: SecretFileAccess): string {
  const resolved = path.resolve(sessionDirectory(), requested);
  return sessionReplacesHost() ? getWorkspaceIsolation().resolveOrThrow(resolved, operation, access) : resolved;
}

/**
 * Resolve a path received by a tool. When the session replaces the host, a path
 * it may not read throws. In the host directory nothing is checked here: a
 * read elsewhere goes through a human approval before the tool starts. This is
 * never a write grant: writers still call `validateWorkspacePath`.
 */
export function resolveSessionPath(requested: string, operation: string): string {
  return sessionPath(requested, operation, 'read');
}

/** Same base for an output path, unchanged without a session. Not validated here. */
export function sessionOutputPath(requested: string): string {
  const session = scopedSessionDirectory();
  return session ? path.resolve(session, requested) : requested;
}

/** Destination of a tool. When the session replaces the host, one it may not write throws. */
export function sessionWritePath(requested: string, operation: string): string {
  return scopedSessionDirectory() ? sessionPath(requested, operation, 'write') : requested;
}

/**
 * Convenience function to check if a path is safe
 */
export function isPathInWorkspace(filePath: string): boolean {
  return getWorkspaceIsolation().isSafe(filePath);
}

export default {
  WorkspaceIsolation,
  getWorkspaceIsolation,
  resetWorkspaceIsolation,
  initializeWorkspaceIsolation,
  validateWorkspacePath,
  isPathInWorkspace,
};
