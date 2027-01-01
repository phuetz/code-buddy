/**
 * Permission Modes
 *
 * Five-tier permission system: default, plan, acceptEdits, dontAsk, bypassPermissions.
 * With managed setting to disable bypass, subagent-specific modes, and pattern-based allowlists.
 */

import { isPermissionBypassDisabled } from '../config/managed-settings.js';
import { HOST_EXECUTION_POLICY } from '../config/host-execution-policy.js';
import path from 'node:path';
import { parsePatch } from '../tools/patch-parser.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '../utils/logger.js';
import { isPlanPostureTool } from '../config/plan-posture-tools.js';
import { TOOL_METADATA } from '../tools/metadata.js';
import { TOOL_ALIASES } from '../tools/registry/tool-alias-map.js';
import { SafeBinariesChecker } from './safe-binaries.js';
import { classifySecretPath } from './secret-files.js';
import { canonicalViaExistingAncestor, pathSpelling } from './protected-project-paths.js';
import { exactPath } from './path-comparison.js';

// ============================================================================
// Types
// ============================================================================

export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'dontAsk' | 'bypassPermissions';

export interface PermissionModeConfig {
  mode: PermissionMode;
  disableBypass: boolean;
  subagentMode?: PermissionMode;
}

export interface PermissionDecision {
  allowed: boolean;
  reason: string;
  prompted: boolean;
  /**
   * Set when a filesystem argument is classified secret or resolves outside
   * the workspace. `fleetSafe` does not approve that call.
   */
  pathBoundary?: 'secret' | 'outside';
}

/**
 * Argument names that may carry a filesystem path. `file` and `root` are
 * included: the trust check used to stop at `path` / `file_path`.
 */
export const TOOL_CALL_PATH_KEYS = [
  'path',
  'file_path',
  'target_file',
  'filename',
  'file',
  'root',
  'outputPath',
  'output_path',
  'output_dir',
  'exportAuditPath',
  'left',
  'right',
] as const;

/**
 * Arguments that share a path-shaped name but are not filesystem paths.
 * `json_query`'s `path` is a dotted query inside the file.
 */
export const NON_FILESYSTEM_PATH_ARGS: Readonly<Record<string, readonly string[]>> = {
  json_query: ['path'],
};

export interface ToolPermissionContext {
  paths?: readonly string[];
  workspaceRoot?: string;
}

/** Filesystem paths named by one tool call. One list for permission and trust. */
export function pathsOfToolCall(
  args: Record<string, unknown> | undefined | null,
  toolName?: string,
): string[] {
  if (!args || typeof args !== 'object') return [];
  const skipped = new Set(toolName ? NON_FILESYSTEM_PATH_ARGS[toolName] ?? [] : []);
  const found: string[] = [];
  if (toolName === 'apply_patch' && typeof args.patch === 'string') {
    for (const op of parsePatch(args.patch)) {
      found.push(op.path);
      if (op.moveTo) found.push(op.moveTo);
    }
  }
  for (const key of TOOL_CALL_PATH_KEYS) {
    if (skipped.has(key)) continue;
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      // diff_files resolves each operand against its own root before reading.
      // Feed the same effective paths to permission and trust checks.
      const isDiffOperand = toolName === 'diff_files' && (key === 'left' || key === 'right');
      const root = args.root;
      found.push(isDiffOperand && typeof root === 'string' && root.trim().length > 0
        ? path.resolve(root, value)
        : value);
    }
  }
  return found;
}

/**
 * First sensitive filesystem path: a classified secret, otherwise a path
 * that resolves outside `workspaceRoot` (cwd when the caller has no root).
 */
export function pathBoundaryOf(
  paths: readonly string[] | undefined,
  workspaceRoot: string | undefined,
): 'secret' | 'outside' | null {
  if (!paths || paths.length === 0) return null;
  const root = workspaceRoot && workspaceRoot.trim().length > 0
    ? path.resolve(workspaceRoot)
    : process.cwd();
  const lexicalRoot = pathSpelling(root);
  const realRoot = canonicalViaExistingAncestor(root);
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    if (classifySecretPath(raw, root).secret) return 'secret';
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    const real = canonicalViaExistingAncestor(resolved);
    if (!exactPath(pathSpelling(resolved)).inside(lexicalRoot) || !real || !realRoot || !exactPath(real).inside(realRoot)) return 'outside';
  }
  return null;
}

// ============================================================================
// Tool Classifications
// ============================================================================

const READ_ONLY_TOOLS = new Set([
  'view_file',
  'read_file',
  'search',
  'list_files',
  'grep',
  'glob',
  'git_log',
  'git_status',
  'git_diff',
  // Session-scoped recovery of an already observed tool result. This remains
  // deliberately separate from `fleetSafe`: peers must not restore local
  // session transcripts.
  'restore_context',
  // Exact recovery of archived conversation segments is a read-only operation.
  'context_expand',
]);

// Only catalog entries with both `fleetSafe: true` and `effect === 'read'`
// count as read-only for permission posture (`fleetSafe` remains the fleet
// exposure flag, not a blanket approval). Bounded emission/reversible tools
// (loopback probes, web queries, reversible stores) keep their confirmation or
// plan-mode gate, and any secret or out-of-workspace path still asks (or is
// refused in plan) via `readBoundaryDecision`.
let fleetSafeReadOnlyNames: Set<string> | null = null;
function isFleetSafeReadOnlyTool(toolName: string): boolean {
  if (!fleetSafeReadOnlyNames) {
    fleetSafeReadOnlyNames = new Set(
      TOOL_METADATA
        .filter((t) => t.fleetSafe === true && t.effect === 'read')
        .map((t) => t.name),
    );
  }
  return fleetSafeReadOnlyNames.has(toolName);
}

const EDIT_TOOLS = new Set([
  // File confirmations use this normalized sentinel for the editor path.
  'edit',
  'str_replace_editor',
  'create_file',
  'write_file',
  'edit_file',
  'apply_patch',
  'multi_edit',
  // `remind` writes only the bounded private reminders store, like an edit.
  'remind',
  // Bounded local stores: same class as a file edit under acceptEdits.
  'replace_memory',
  'remember',
  'memory_propose',
  // Journal-only signal. Same bounded local store as `remind`.
  'flag_inconsistent_test',
]);

const DESTRUCTIVE_TOOLS = new Set([
  ...Object.keys(HOST_EXECUTION_POLICY),
  'bash',
  'delete_file',
  'rm',
  'git_reset',
  'git_checkout',
]);

function normalizeToolName(toolName: string): string {
  const lower = toolName.toLowerCase();
  return TOOL_ALIASES[lower] ?? lower;
}

// ============================================================================
// Permission Mode Manager
// ============================================================================

export class PermissionModeManager {
  private config: PermissionModeConfig;
  private allowedPatterns: string[] = [];
  /**
   * Per-async-flow override used by embedded actors (voice, background jobs).
   * A process-global temporary mutation lets one session silently change the
   * permissions of every concurrent session; AsyncLocalStorage keeps the
   * override attached to the turn that requested it.
   */
  private readonly modeContext = new AsyncLocalStorage<PermissionMode>();

  constructor(config?: Partial<PermissionModeConfig>) {
    this.config = {
      mode: config?.mode || 'default',
      disableBypass: config?.disableBypass ?? false,
      subagentMode: config?.subagentMode,
    };
  }

  private blocked(mode: PermissionMode): boolean {
    return (mode === 'bypassPermissions' && this.isBypassDisabled()) ||
      (mode === 'dontAsk' && isPermissionBypassDisabled());
  }

  /**
   * Set the permission mode
   * Returns false if trying to set bypassPermissions when it's disabled
   */
  setMode(mode: PermissionMode): boolean {
    if (this.blocked(mode)) {
      logger.warn(`Cannot enable ${mode}: disabled by managed setting`);
      return false;
    }
    const previous = this.config.mode;
    this.config.mode = mode;
    if (mode === 'bypassPermissions' && previous !== 'bypassPermissions') {
      // Escalate visibility: bypass auto-approves ordinary operations. A read
      // that names a secret or a path outside the workspace still prompts.
      logger.warn(
        'Permission mode set to bypassPermissions — operations are auto-approved without confirmation, ' +
          'except a read that names a secret or a path outside the workspace. ' +
          'Switch back to a safer mode (e.g. default) as soon as the unattended task completes.',
      );
    } else {
      logger.info(`Permission mode set to: ${mode}`);
    }
    return true;
  }

  getMode(): PermissionMode {
    const mode = this.modeContext.getStore() ?? this.config.mode;
    return this.blocked(mode) ? 'default' : mode;
  }

  /** Run one synchronous operation under a session-local permission posture. */
  withMode<T>(mode: PermissionMode, fn: () => T): T {
    if (this.blocked(mode)) {
      return this.modeContext.run(this.getMode() === 'plan' ? 'plan' : 'default', fn);
    }
    return this.modeContext.run(mode, fn);
  }

  /** Run one asynchronous operation under a session-local permission posture. */
  withModeAsync<T>(mode: PermissionMode, fn: () => Promise<T>): Promise<T> {
    if (this.blocked(mode)) {
      return this.modeContext.run(this.getMode() === 'plan' ? 'plan' : 'default', fn);
    }
    return this.modeContext.run(mode, fn);
  }

  /**
   * Check permission for an action
   */
  checkPermission(
    action: string,
    toolName: string,
    context?: ToolPermissionContext,
  ): PermissionDecision {
    // A secret or out-of-workspace read is decided before every shortcut.
    // Patterns, dontAsk and bypassPermissions must not skip pathBoundary.
    const mode = this.getMode();
    const boundary = this.readBoundaryDecision(
      toolName,
      context,
      mode === 'plan' ? 'plan' : mode === 'acceptEdits' ? 'acceptEdits' : 'default',
    );
    if (boundary) return boundary;

    // A matched pattern must not widen a non-read action outside the workspace
    // in plan mode. The path boundary is decided before the pattern grant.
    if (this.isPatternAllowed(action)) {
      const planBoundary = this.nonReadPlanBoundary(toolName, context);
      if (planBoundary) return planBoundary;
      return { allowed: true, reason: 'Matched allowed pattern', prompted: false };
    }

    switch (this.getMode()) {
      case 'default':
        return this.checkDefault(action, toolName, context);
      case 'plan':
        return this.checkPlan(action, toolName, context);
      case 'acceptEdits':
        return this.checkAcceptEdits(action, toolName, context);
      case 'dontAsk':
        return this.checkDontAsk(action, toolName);
      case 'bypassPermissions':
        return this.checkBypass(action, toolName);
      default:
        return this.checkDefault(action, toolName, context);
    }
  }

  /**
   * Plan mode stays read-only outside the workspace even when a pattern matches.
   * Read-only tools are already decided by `readBoundaryDecision`.
   */
  private nonReadPlanBoundary(
    toolName: string,
    context: ToolPermissionContext | undefined,
  ): PermissionDecision | null {
    if (this.getMode() !== 'plan' || this.isReadOnlyTool(toolName)) return null;
    const boundary = pathBoundaryOf(context?.paths, context?.workspaceRoot);
    if (!boundary) return null;
    return {
      allowed: false,
      prompted: false,
      pathBoundary: boundary,
      reason: boundary === 'secret'
        ? 'Secret path refused in plan mode'
        : 'Path outside the workspace refused in plan mode',
    };
  }

  /**
   * A fleetSafe / read-only tool stays quiet only when every filesystem
   * path is inside the workspace and not classified secret.
   */
  private readBoundaryDecision(
    toolName: string,
    context: ToolPermissionContext | undefined,
    mode: 'default' | 'plan' | 'acceptEdits',
  ): PermissionDecision | null {
    if (!this.isReadOnlyTool(toolName)) return null;
    const boundary = pathBoundaryOf(context?.paths, context?.workspaceRoot);
    if (!boundary) return null;
    if (mode === 'plan') {
      return {
        allowed: false,
        prompted: false,
        pathBoundary: boundary,
        reason: boundary === 'secret'
          ? 'Secret path refused in plan mode'
          : 'Path outside the workspace refused in plan mode',
      };
    }
    return {
      allowed: true,
      prompted: true,
      pathBoundary: boundary,
      reason: boundary === 'secret'
        ? 'Secret path requires confirmation'
        : 'Path outside the workspace requires confirmation',
    };
  }

  /**
   * Default mode: prompt for everything except an in-workspace non-secret read
   */
  private checkDefault(
    _action: string,
    toolName: string,
    context?: ToolPermissionContext,
  ): PermissionDecision {
    const boundary = this.readBoundaryDecision(toolName, context, 'default');
    if (boundary) return boundary;
    if (this.isReadOnlyTool(toolName)) {
      return { allowed: true, reason: 'Read-only tool auto-approved', prompted: false };
    }
    return { allowed: true, reason: 'Requires user confirmation', prompted: true };
  }

  /**
   * Plan mode: read-only tools and the closed posture list. Edits stay blocked.
   */
  private checkPlan(
    action: string,
    toolName: string,
    context?: ToolPermissionContext,
  ): PermissionDecision {
    // The tool owns its approval dialog; reaching it does not leave plan mode.
    if (normalizeToolName(toolName) === 'exit_plan_mode') {
      return { allowed: true, reason: 'Plan approval dialog allowed', prompted: false };
    }
    const boundary = this.readBoundaryDecision(toolName, context, 'plan');
    if (boundary) return boundary;
    if (this.isPlanCatalogueTool(toolName)) {
      // A named posture tool is not read-only; it gets the same workspace
      // boundary as any other non-read action in plan mode.
      const planBoundary = this.nonReadPlanBoundary(toolName, context);
      if (planBoundary) return planBoundary;
      return {
        allowed: true,
        reason: this.isReadOnlyTool(toolName)
          ? 'Read-only tool allowed in plan mode'
          : 'Named plan posture tool allowed in plan mode',
        prompted: false,
      };
    }
    if (
      normalizeToolName(toolName) === 'bash' &&
      SafeBinariesChecker.getInstance().isSafeChain(action)
    ) {
      return {
        allowed: true,
        reason: 'Read-only shell expression allowed in plan mode',
        prompted: false,
      };
    }
    return { allowed: false, reason: 'Only read-only tools allowed in plan mode', prompted: false };
  }

  /**
   * Accept edits mode: auto-approve read and edit tools, prompt for destructive
   */
  private checkAcceptEdits(
    _action: string,
    toolName: string,
    context?: ToolPermissionContext,
  ): PermissionDecision {
    const boundary = this.readBoundaryDecision(toolName, context, 'acceptEdits');
    if (boundary) return boundary;
    if (this.isReadOnlyTool(toolName)) {
      return { allowed: true, reason: 'Read-only tool auto-approved', prompted: false };
    }
    if (this.isEditTool(toolName)) {
      return { allowed: true, reason: 'Edit tool auto-approved in acceptEdits mode', prompted: false };
    }
    if (this.isDestructiveTool(toolName)) {
      return { allowed: true, reason: 'Destructive tool requires confirmation', prompted: true };
    }
    return { allowed: true, reason: 'Requires confirmation', prompted: true };
  }

  /**
   * Don't ask mode: auto-approve everything except destructive
   */
  private checkDontAsk(action: string, toolName: string): PermissionDecision {
    // Narrow grammar: no shell operators, expansions, Git global options,
    // pathspec magic, broad staging or traversal. Other commands still prompt.
    // Execution keeps its normal workspace, secret and protected-path guards.
    const namedAdd = action.match(/^git[ \t]+add[ \t]+(?:--[ \t]+)?([A-Za-z0-9_][A-Za-z0-9_./-]*(?:[ \t]+[A-Za-z0-9_][A-Za-z0-9_./-]*)*)[ \t]*$/);
    if (normalizeToolName(toolName) === 'bash' && namedAdd?.[1] &&
      namedAdd[1].trim().split(/[ \t]+/).every((operand) =>
        operand.split('/').every((segment) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment)))) {
      return { allowed: true, reason: 'Named git add auto-approved in dontAsk mode', prompted: false };
    }
    if (this.isDestructiveTool(toolName)) {
      return { allowed: true, reason: 'Destructive tool requires confirmation in dontAsk mode', prompted: true };
    }
    return { allowed: true, reason: 'Auto-approved in dontAsk mode', prompted: false };
  }

  /**
   * Bypass mode: auto-approve everything
   */
  private checkBypass(_action: string, _toolName: string): PermissionDecision {
    return { allowed: true, reason: 'All operations auto-approved in bypass mode', prompted: false };
  }

  /**
   * Tool classification.
   *
   * Read-only stays `effect === 'read'` (plus the legacy read set). The plan
   * posture list is not folded in here: checkDefault and checkAcceptEdits use
   * this method to skip confirmation, and the fleet / peer surfaces do not
   * read it. Plan mode calls `isPlanCatalogueTool` instead.
   */
  isReadOnlyTool(toolName: string): boolean {
    const normalized = normalizeToolName(toolName);
    return READ_ONLY_TOOLS.has(normalized) || isFleetSafeReadOnlyTool(normalized);
  }

  /**
   * Tools the plan catalogue may advertise and plan mode may run.
   * Read-only tools, or a name on the closed plan posture list.
   */
  isPlanCatalogueTool(toolName: string): boolean {
    return this.isReadOnlyTool(toolName) || isPlanPostureTool(normalizeToolName(toolName));
  }

  isEditTool(toolName: string): boolean {
    return EDIT_TOOLS.has(normalizeToolName(toolName));
  }

  isDestructiveTool(toolName: string): boolean {
    return DESTRUCTIVE_TOOLS.has(normalizeToolName(toolName));
  }

  /**
   * Add an allowed pattern
   */
  addAllowedPattern(pattern: string): void {
    if (!this.allowedPatterns.includes(pattern)) {
      this.allowedPatterns.push(pattern);
    }
  }

  /**
   * Check if an action matches any allowed pattern
   */
  isPatternAllowed(action: string): boolean {
    return this.allowedPatterns.some(pattern => {
      // Convert glob-like pattern to regex
      const regex = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*');
      return new RegExp(`^${regex}$`).test(action);
    });
  }

  /**
   * Set subagent mode
   */
  setSubagentMode(mode: PermissionMode): void {
    if (this.blocked(mode)) return;
    this.config.subagentMode = mode;
    logger.info(`Subagent permission mode set to: ${mode}`);
  }

  getSubagentMode(): PermissionMode {
    const mode = this.config.subagentMode;
    return mode && !this.blocked(mode) ? mode : this.getMode();
  }

  /**
   * Set bypass disabled (managed setting)
   */
  setBypassDisabled(disabled: boolean): void {
    this.config.disableBypass = disabled;
    // If bypass was active and we're disabling it, revert to default
    if (disabled && this.config.mode === 'bypassPermissions') {
      this.config.mode = 'default';
      logger.warn('Bypass was active but has been disabled, reverting to default mode');
    }
    logger.info(`Bypass disabled: ${disabled}`);
  }

  isBypassDisabled(): boolean {
    return this.config.disableBypass || isPermissionBypassDisabled();
  }
}

// ============================================================================
// Singleton
// ============================================================================

let permissionModeManagerInstance: PermissionModeManager | null = null;

export function getPermissionModeManager(): PermissionModeManager {
  if (!permissionModeManagerInstance) {
    permissionModeManagerInstance = new PermissionModeManager();
  }
  return permissionModeManagerInstance;
}

export function resetPermissionModeManager(): void {
  permissionModeManagerInstance = null;
}
