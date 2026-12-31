import { isPermissionBypassDisabled } from '../config/managed-settings.js';
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getTurnOrigin } from '../security/turn-origin.js';
import { randomUUID } from 'node:crypto';
import type { RemoteApprovalService } from '../security/remote-approval.js';
import { checkDeclarativePermission } from '../security/declarative-rules.js';
import { auditLogger } from '../security/audit-logger.js';
import {
  getPermissionModeManager,
  pathsOfToolCall,
  type ToolPermissionContext,
} from '../security/permission-modes.js';
import { PolicyEngine, Capability } from '../security/policy-engine.js';
import { commandExists } from './command-exists.js';
import { getWorkspaceIsolation } from '../workspace/workspace-isolation.js';
import { logger } from './logger.js';
import { buildToolApprovalKey } from '../security/tool-policy/approval-scope.js';
import type { ActionDecision } from '../security/action-decision.js';
import { pauseLaneTimeoutWhile } from '../concurrency/task-timeout-clock.js';
import { currentTurnSignal, TURN_CANCELLED_FEEDBACK } from './turn-cancellation.js';
import { gitCommandHint } from './git-tool-guidance.js';

export interface ConfirmationOptions {
  /** Unique correlation ID. Callers supplying one must never reuse it. */
  requestId?: string;
  operation: string;
  filename: string;
  /** Canonical tool identity for generic (non-file/non-shell) action gates. */
  toolName?: string;
  /** Original JSON arguments used by declarative rules for a generic tool. */
  toolArgs?: Record<string, unknown>;
  showVSCodeOpen?: boolean;
  content?: string; // Content to show in confirmation dialog
  /** Unified diff preview of changes (shown to user before approval) */
  diffPreview?: string;
  /** Number of lines changed (triggers enhanced confirmation if > threshold) */
  linesChanged?: number;
  /**
   * Require a fresh human decision even when the current permission mode,
   * environment or session flags would normally auto-approve. Deterministic
   * policy denials still win. Use for one-shot, externally visible effects.
   */
  forcePrompt?: boolean;
  localTerminalOnly?: boolean;
  /** A tool policy explicitly requires approval. Convenience allows cannot
   * replace it; an exact, unchanged session grant may still be reused.
   */
  policyRequiresApproval?: boolean;
  /** Risk supplied by the action-policy evaluator (avoids untyped side channels). */
  riskLevel?: 'low' | 'medium' | 'high' | 'critical';
  /** Trusted caller classification for the shared Android/Alexa surface.
   * Arbitrary shell/network tools without a class stay phone-only.
   */
  questionClass?: 'confirmation' | 'irreversible' | 'argent';
  /**
   * Exact session grant key (typically canonical argv + cwd + sandbox profile).
   * When present, "don't ask again" never widens to every Bash/file operation.
   */
  approvalKey?: string;
  /** Structured policy detail retained for compatibility with PolicyEngine. */
  detail?: Record<string, unknown>;
}

export interface ConfirmationResult {
  requestId?: string;
  confirmed: boolean;
  dontAskAgain?: boolean;
  feedback?: string;
  actionDecision?: ActionDecision;
}

export type ConfirmationOperationType = 'file' | 'bash' | 'tool';

function normalizePermissionToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

/**
 * Execute a command safely using spawn with separate arguments
 * This prevents command injection attacks
 */
function spawnAsync(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: 'ignore',
      detached: true,
    });

    proc.on('error', (error) => {
      reject(error);
    });

    // Don't wait for VS Code to close
    proc.unref();

    // Give it a moment to start
    setTimeout(() => resolve(), 100);
  });
}

/**
 * Validate and sanitize a filename for safe use
 */
function sanitizeFilename(filename: string): string {
  // Resolve to absolute path to prevent path traversal
  const resolved = path.resolve(filename);

  // Check for null bytes
  if (resolved.includes('\0')) {
    throw new Error('Invalid filename: contains null bytes');
  }

  return resolved;
}

export class ConfirmationService extends EventEmitter {
  private static instance: ConfirmationService;
  private confirmationQueue: Array<{
    options: ConfirmationOptions;
    resolve: (result: ConfirmationResult) => void;
  }> = [];
  private displayedConfirmation: (typeof this.confirmationQueue)[number] | null = null;
  private sessionGeneration = 0;
  private pendingReviews = new Map<string, (result: ConfirmationResult) => void>();
  // Retain IDs for the service lifetime: a late answer must never target a later request.
  private usedRequestIds = new Set<string>();

  // Session flags for different operation types
  private sessionFlags = {
    fileOperations: false,
    bashCommands: false,
    allOperations: false,
  };
  private scopedSessionApprovals = new Set<string>();
  /** Operations already refused because no approval UI exists (headless / no TTY). */
  private noInteractiveRefusals = new Set<string>();
  // A scoped reviewer never becomes a session grant, even if it returns dontAskAgain.
  private readonly actionReviewer = new AsyncLocalStorage<(
    options: ConfirmationOptions, type: ConfirmationOperationType,
  ) => Promise<ConfirmationResult | undefined>>();

  withActionReviewer<T>(
    review: (options: ConfirmationOptions, type: ConfirmationOperationType) => Promise<ConfirmationResult | undefined>,
    run: () => Promise<T>,
  ): Promise<T> {
    let active = true;
    return this.actionReviewer.run(async (options, type) => active ? review(options, type) : undefined,
      async () => {
        try { return await run(); }
        finally { active = false; }
      });
  }

  private readonly approvalContext = new AsyncLocalStorage<string>();

  // Dry-run mode - preview changes without applying
  private dryRunMode: boolean = false;
  private dryRunLog: Array<{ operation: string; content: string; timestamp: Date }> = [];

  // Remote approval service (for non-interactive fallback)
  private remoteApproval: RemoteApprovalService | null = null;
  private interactiveBridge: ((options: ConfirmationOptions) => Promise<ConfirmationResult>) | null = null;
  private mcpApprovalBridge: ((options: ConfirmationOptions, operationType?: ConfirmationOperationType) => Promise<ConfirmationResult>) | null = null;
  private wsApprovalBridge: ((options: ConfirmationOptions) => Promise<ConfirmationResult | null>) | null = null;
  /** Reinstalls the process-owned mobile bridge after a conversation change. */
  private wsBridgeRestorer: (() => void) | null = null;

  static getInstance(): ConfirmationService {
    if (!ConfirmationService.instance) {
      ConfirmationService.instance = new ConfirmationService();
    }
    return ConfirmationService.instance;
  }

  constructor() {
    super();
  }

  /**
   * Set remote approval service for non-interactive fallback
   */
  setRemoteApprovalService(service: RemoteApprovalService): void {
    this.remoteApproval = service;
  }

  /**
   * Register an interactive GUI bridge (e.g. Cowork's permission dialog).
   * When set, non-TTY confirmation requests are routed to it INSTEAD of the
   * fail-closed "requires an interactive terminal" path — the desktop app IS
   * the interactive surface. The bridge returns a full ConfirmationResult so
   * a user denial can carry a reason (surfaced to the agent as feedback).
   */
  setInteractiveBridge(
    bridge: ((options: ConfirmationOptions) => Promise<ConfirmationResult>) | null
  ): void {
    this.interactiveBridge = bridge;
  }

  getInteractiveBridge(): ((options: ConfirmationOptions) => Promise<ConfirmationResult>) | null {
    return this.interactiveBridge;
  }

  /**
   * Register an MCP server approval bridge. When Code Buddy operates as an
   * MCP server, confirmation requests are routed to the connected MCP client
   * via structured elicitation (`elicitation/create`).
   */
  setMcpApprovalBridge(
    bridge: ((options: ConfirmationOptions, operationType?: ConfirmationOperationType) => Promise<ConfirmationResult>) | null
  ): void {
    this.mcpApprovalBridge = bridge;
  }

  getMcpApprovalBridge(): ((options: ConfirmationOptions, operationType?: ConfirmationOperationType) => Promise<ConfirmationResult>) | null {
    return this.mcpApprovalBridge;
  }

  /**
   * Register a WebSocket approval bridge (mobile PWA).
   * Returning null means "no mobile client, fall through".
   */
  setWsApprovalBridge(
    bridge: ((options: ConfirmationOptions) => Promise<ConfirmationResult | null>) | null,
  ): void {
    this.wsApprovalBridge = bridge;
  }

  getWsApprovalBridge(): ((options: ConfirmationOptions) => Promise<ConfirmationResult | null>) | null {
    return this.wsApprovalBridge;
  }

  /** Owner of the real mobile bridge. A stray test bridge is not restored. */
  setWsBridgeRestorer(restorer: (() => void) | null): void {
    this.wsBridgeRestorer = restorer;
  }

  /** Isolate exact grants between concurrent desktop/voice/CLI sessions. */
  withApprovalContextAsync<T>(contextId: string, fn: () => Promise<T>): Promise<T> {
    return this.approvalContext.run(contextId, fn);
  }

  private scopedApprovalKey(key: string): string {
    return `${this.approvalContext.getStore() ?? 'global'}:${key}`;
  }

  /**
   * Enable or disable dry-run mode
   */
  setDryRunMode(enabled: boolean): void {
    this.dryRunMode = enabled;
    if (enabled) {
      this.dryRunLog = [];
    }
  }

  /**
   * Check if dry-run mode is enabled
   */
  isDryRunMode(): boolean {
    return this.dryRunMode;
  }

  /**
   * Get dry-run log
   */
  getDryRunLog(): Array<{ operation: string; content: string; timestamp: Date }> {
    return [...this.dryRunLog];
  }

  /**
   * Clear dry-run log
   */
  clearDryRunLog(): void {
    this.dryRunLog = [];
  }

  /**
   * Format dry-run log for display
   */
  formatDryRunLog(): string {
    if (this.dryRunLog.length === 0) {
      return '🔍 Dry-run log is empty. No operations would have been executed.';
    }

    const lines = ['🔍 Dry-run Summary:', '═'.repeat(50)];

    for (const [i, entry] of this.dryRunLog.entries()) {
      lines.push(`\n${i + 1}. ${entry.operation}`);
      lines.push(`   Time: ${entry.timestamp.toLocaleTimeString()}`);
      if (entry.content) {
        const preview = entry.content.length > 200
          ? entry.content.slice(0, 200) + '...'
          : entry.content;
        lines.push(`   Content: ${preview}`);
      }
    }

    lines.push('\n' + '═'.repeat(50));
    lines.push(`Total operations that would execute: ${this.dryRunLog.length}`);

    return lines.join('\n');
  }

  /** Threshold for large change confirmation (lines) */
  private largeChangeThreshold: number = 100;

  /**
   * Set the threshold for large change enhanced confirmation.
   */
  setLargeChangeThreshold(lines: number): void {
    // Guard against pathological values: <1 over-triggers every edit; a very large
    // value silently disables the large-change re-confirmation gate. Clamp to a sane range.
    if (!Number.isFinite(lines) || lines < 1 || lines > 10000) {
      logger.warn(
        `setLargeChangeThreshold: ignoring out-of-range value ${lines} (allowed 1-10000); keeping ${this.largeChangeThreshold}`,
      );
      return;
    }
    this.largeChangeThreshold = lines;
  }

  /**
   * Ventilated audit (jarvis-OS gate concept): record WHICH check in the
   * confirmation chain produced this decision, and whether it is a
   * DETERMINISTIC refusal that no interactive prompt can override (policy deny,
   * declarative deny, a permission-mode block) versus a negotiable one. Pure
   * side-effect — returns the result unchanged, never throws (audit logging is
   * itself fail-safe). This is what lets you always answer "why was this
   * allowed/blocked?" from the audit trail alone.
   */
  private auditGate(
    provenance: string,
    deterministic: boolean,
    options: ConfirmationOptions,
    result: ConfirmationResult,
  ): ConfirmationResult {
    result = {
      ...result,
      actionDecision: result.actionDecision ?? {
        outcome: result.confirmed ? 'allow' : 'deny', source: provenance,
        scope: options.approvalKey ?? '', reason: result.feedback ?? (result.confirmed ? 'Approved' : 'Refused'),
      },
    };
    try {
      auditLogger.log({
        action: result.confirmed ? 'confirmation_granted' : 'confirmation_denied',
        decision: result.confirmed ? 'allow' : 'block',
        source: `gate:${provenance}`,
        target: options.filename,
        details: JSON.stringify({
          provenance,
          deterministic,
          operation: options.operation,
          ...(result.actionDecision ? { actionDecision: result.actionDecision } : {}),
          ...(result.feedback ? { feedback: result.feedback } : {}),
        }),
      });
    } catch {
      /* audit is best-effort — never let it affect the gate decision */
    }
    return result;
  }

  async requestConfirmation(
    options: ConfirmationOptions,
    operationType: ConfirmationOperationType = 'file'
  ): Promise<ConfirmationResult> {
    const requestId = options.requestId ?? randomUUID();
    if (this.usedRequestIds.has(requestId)) {
      return { requestId, confirmed: false, feedback: 'Duplicate confirmation request ID' };
    }
    this.usedRequestIds.add(requestId);
    const signal = currentTurnSignal();
    if (signal?.aborted) return this.cancelledByTurn(options, requestId);
    const generation = this.sessionGeneration;
    const cancelled = new Promise<ConfirmationResult>(resolve => this.pendingReviews.set(requestId, resolve));
    // A question nobody waits for any more must close: its late answer would
    // otherwise approve an action of a cancelled turn.
    const onAbort = (): void => this.rejectOperation(TURN_CANCELLED_FEEDBACK, requestId);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await pauseLaneTimeoutWhile(() => Promise.race([
        this.reviewConfirmation(options, operationType, requestId, generation), cancelled,
      ]));
      return signal?.aborted ? this.cancelledByTurn(options, requestId) : { ...result, requestId };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.pendingReviews.delete(requestId);
    }
  }

  private cancelledByTurn(options: ConfirmationOptions, requestId: string): ConfirmationResult {
    return { ...this.auditGate('turn-cancelled', true, options, {
      confirmed: false,
      feedback: TURN_CANCELLED_FEEDBACK,
      actionDecision: { outcome: 'invalidated', source: 'turn-cancelled', scope: options.approvalKey ?? '', reason: TURN_CANCELLED_FEEDBACK },
    }), requestId };
  }

  private async reviewConfirmation(
    options: ConfirmationOptions,
    operationType: ConfirmationOperationType,
    requestId: string,
    generation: number,
  ): Promise<ConfirmationResult> {
    const cwd = typeof options.detail?.cwd === 'string' ? options.detail.cwd : process.cwd();
    const scopeOf = (value: ConfirmationOptions) => {
      const { requestId: _requestId, ...action } = value;
      return buildToolApprovalKey(value.toolName ?? value.operation, { ...action, operationType }, cwd);
    };
    const scope = scopeOf(options);
    // Bridges see a separate action description. A bridge cannot change the
    // action it is approving while retaining the original authorization.
    const reviewed = structuredClone(options);
    reviewed.requestId = requestId;
    reviewed.approvalKey = `${options.approvalKey ?? 'action'}:${scope}`;
    // Enrich content with diff preview if available
    if (reviewed.diffPreview && !reviewed.content?.includes(reviewed.diffPreview)) {
      const preview = reviewed.diffPreview.length > 2000
        ? reviewed.diffPreview.slice(0, 2000) + '\n... (diff truncated)'
        : reviewed.diffPreview;
      const magnitude = (reviewed.linesChanged ?? 0) > this.largeChangeThreshold ? `\n⚠ LARGE CHANGE: ${reviewed.linesChanged} lines affected` : '';
      reviewed.content = (reviewed.content ? reviewed.content + '\n\n' : '') +
        `Diff preview:${magnitude}\n${preview}`;
    }

    const reviewedScope = scopeOf(reviewed);
    let result: ConfirmationResult;
    try {
      result = await this.requestActionConfirmation(reviewed, operationType, options.approvalKey === undefined, generation);
    } catch {
      result = this.auditGate('review-unavailable', false, options, { confirmed: false, feedback: 'Action review unavailable', actionDecision: {
        outcome: 'review_unavailable', source: 'approval-channel', scope, reason: 'Action review unavailable',
      } });
    }
    if (generation !== this.sessionGeneration) {
      return this.invalidatedSession(options);
    }
    // Display enrichment was bound before asking. Any later mutation of the
    // action or its preview invalidates the response and the cached grant.
    if (scopeOf(options) !== scope || scopeOf(reviewed) !== reviewedScope) {
      this.scopedSessionApprovals.delete(this.scopedApprovalKey(`${options.approvalKey ?? 'action'}:${scope}`));
      return this.auditGate('approval-binding', true, options, { confirmed: false, feedback: 'Action changed during approval; authorization invalidated', actionDecision: {
        outcome: 'invalidated', source: 'approval-binding', scope, reason: 'Action changed during approval; authorization invalidated',
      } });
    }
    return {
      ...result,
      actionDecision: result.actionDecision ? { ...result.actionDecision, scope } : {
        outcome: result.confirmed ? 'allow' : 'deny', source: 'confirmation', scope,
        reason: result.feedback ?? (result.confirmed ? 'Approved' : 'Refused'),
      },
    };
  }

  /** A review that ended early: audited as a session reset when the session changed. */
  private inactiveReview(options: ConfirmationOptions, generation: number): ConfirmationResult {
    return generation === this.sessionGeneration ? { confirmed: false } : this.invalidatedSession(options);
  }

  private invalidatedSession(options: ConfirmationOptions): ConfirmationResult {
    return this.auditGate('session-reset', true, options, {
      confirmed: false,
      feedback: 'Approval invalidated by session reset',
      actionDecision: { outcome: 'invalidated', source: 'session-reset', scope: options.approvalKey ?? '', reason: 'Approval invalidated by session reset' },
    });
  }

  private async requestActionConfirmation(
    options: ConfirmationOptions,
    operationType: ConfirmationOperationType = 'file',
    allowLegacyFlags = false,
    generation = this.sessionGeneration,
  ): Promise<ConfirmationResult> {
    // In dry-run mode, log the operation but don't execute
    if (this.dryRunMode) {
      this.dryRunLog.push({
        operation: `[${operationType.toUpperCase()}] ${options.operation}: ${options.filename}`,
        content: options.content || '',
        timestamp: new Date(),
      });

      // Emit event for UI to show what would happen
      setImmediate(() => {
        this.emit('dry-run-logged', {
          ...options,
          operationType,
          logIndex: this.dryRunLog.length,
        });
      });

      // In dry-run mode, return as if rejected (operation won't execute)
      return {
        confirmed: false,
        feedback: `[DRY-RUN] Operation logged but not executed: ${options.operation}`,
      };
    }

    // Policy Engine Check
    const capability: Capability = process.env.CODEBUDDY_SELF_IMPROVEMENT === 'true' || options.operation === 'self_improvement'
      ? 'self_improvement'
      : operationType === 'bash'
        ? 'shell:safe'
        : operationType === 'tool'
          ? 'net:listed'
          : 'fs:write:scoped';
    let risk: 'low' | 'medium' | 'high' = 'medium';
    const rawRisk = (options.riskLevel || process.env.CODEBUDDY_RISK_LEVEL || '').toLowerCase();
    if (rawRisk === 'low') {
      risk = 'low';
    } else if (rawRisk === 'high' || rawRisk === 'critical') {
      risk = 'high';
    }

    const detail: Record<string, unknown> = {
      path: options.filename,
      command: operationType === 'bash' ? options.filename : undefined,
      ...options.detail,
    };

    const policyResult = PolicyEngine.getInstance().evaluate({
      capability,
      risk,
      detail,
    });

    if (policyResult.decision === 'deny') {
      return this.auditGate('policy-engine', true, options, {
        confirmed: false,
        feedback: policyResult.reason,
      });
    }

    const isSelfImprovement = capability === 'self_improvement';
    const forcePrompt = options.forcePrompt === true || options.localTerminalOnly === true;
    if (options.localTerminalOnly && (!process.stdin.isTTY || !process.stdout.isTTY ||
        !this.listenerCount('confirmation-requested') || getTurnOrigin() || this.approvalContext.getStore() !== undefined ||
        this.mcpApprovalBridge || this.interactiveBridge || process.env.NO_TTY || process.env.CODEBUDDY_TOOL_SUBPROCESS ||
        process.env.CODEBUDDY_HEADLESS === 'true' || process.env.CODEBUDDY_HEADLESS_ONESHOT === 'true' ||
        process.env.CODEBUDDY_AUTONOMY_EXECUTOR === 'agent' || process.env.CODEBUDDY_SELF_IMPROVEMENT === 'true')) {
      return this.auditGate('no-interactive-terminal', true, options, { confirmed: false });
    }
    const requiresDecision = forcePrompt || options.policyRequiresApproval === true;

    // SECURITY (CC18 hardening): an explicit permission-mode denial — e.g. `plan`
    // mode blocking writes, or a declarative deny rule surfaced through the mode —
    // must NEVER be overridden by the AUTO_CONFIRM / PolicyEngine-`allow` convenience
    // short-circuits below. Without this, `CODEBUDDY_AUTO_CONFIRM=true` (or the fact
    // that `shell:safe` always evaluates to `allow`) would silently bypass a
    // restrictive mode. We only short-circuit to BLOCKED here; the permissive path
    // (mode allows) falls through unchanged, so normal UX is preserved.
    const modeToolName = normalizePermissionToolName(
      operationType === 'bash'
        ? 'bash'
        : operationType === 'tool'
          ? options.toolName ?? options.operation
          : 'edit',
    );
    const permissionAction = operationType === 'bash' ? options.filename
      : modeToolName === 'bash' && typeof options.toolArgs?.command === 'string'
        ? options.toolArgs.command : options.operation;
    const modeContext: ToolPermissionContext | undefined = operationType === 'tool' && options.toolArgs
      ? {
          paths: pathsOfToolCall(options.toolArgs, modeToolName),
          workspaceRoot: typeof options.detail?.cwd === 'string' ? options.detail.cwd : process.cwd(),
        }
      : undefined;
    const earlyModeDecision = getPermissionModeManager().checkPermission(
      permissionAction,
      modeToolName,
      modeContext,
    );
    if (!isSelfImprovement && !earlyModeDecision.allowed) {
      return this.auditGate('permission-mode', true, options, {
        confirmed: false,
        feedback: earlyModeDecision.reason,
      });
    }

    const toolName = operationType === 'bash'
      ? 'Bash'
      : operationType === 'tool'
        ? options.toolName ?? options.operation
        : 'Edit';
    const normalizedToolName = normalizePermissionToolName(toolName);
    // Denials are evaluated before every convenience allow. Previously the
    // PolicyEngine's broad `shell:safe` allow returned before project deny
    // rules were even consulted.
    const toolArgs = operationType === 'bash'
      ? { command: options.filename }
      : operationType === 'tool'
        ? options.toolArgs ?? {}
        : { file_path: options.filename };
    const declarativeRoot = typeof options.detail?.cwd === 'string'
      ? options.detail.cwd
      : process.cwd();
    const declarativeDecision = checkDeclarativePermission(toolName, toolArgs, declarativeRoot);
    if (declarativeDecision === 'deny') {
      return this.auditGate('declarative-rule', true, options, {
        confirmed: false,
        feedback: 'Blocked by declarative permission rule',
      });
    }

    // An integrator can supply the human channel for one ordinary action.
    // Always check policy, permission mode and declarative denials first.
    const reviewer = this.actionReviewer.getStore();
    if (reviewer && !isSelfImprovement && !forcePrompt && !earlyModeDecision.pathBoundary &&
        operationType !== 'bash' && (operationType !== 'file' || getWorkspaceIsolation().isWorkspaceWrite(options.filename))) {
      const decision = await reviewer(options, operationType);
      if (!this.isReviewActive(options, generation)) return this.inactiveReview(options, generation);
      if (decision) return this.auditGate('approval-callback', false, options, decision);
    }

    if (!isSelfImprovement && !requiresDecision && process.env.CODEBUDDY_AUTO_CONFIRM === 'true' && !isPermissionBypassDisabled()) {
      return this.auditGate('auto-confirm-env', false, options, { confirmed: true });
    }

    if (!isSelfImprovement && !requiresDecision && policyResult.decision === 'allow') {
      return this.auditGate('policy-engine', false, options, { confirmed: true });
    }

    // CC18: Check permission mode before other negotiable checks.
    const permMgr = getPermissionModeManager();
    const modeDecision = permMgr.checkPermission(permissionAction, normalizedToolName, modeContext);
    if (!modeDecision.allowed) {
      return this.auditGate('permission-mode', true, options, {
        confirmed: false,
        feedback: modeDecision.reason,
      });
    }
    if (!isSelfImprovement && !requiresDecision && !modeDecision.prompted) {
      // Mode says auto-approve (e.g., acceptEdits for edits, dontAsk for non-destructive)
      return this.auditGate('permission-mode', false, options, { confirmed: true });
    }

    if (!isSelfImprovement && !requiresDecision && declarativeDecision === 'allow') {
      return this.auditGate('declarative-rule', false, options, { confirmed: true });
    }

    // Check session flags — but require re-confirmation for large changes
    const isLargeChange = (options.linesChanged ?? 0) > this.largeChangeThreshold;
    // Headless mode does not turn a broad legacy flag into a scoped grant.
    // Explicit permission modes and exact approvals above remain authoritative.
    if (
      !isSelfImprovement &&
      !forcePrompt &&
      options.approvalKey &&
      this.scopedSessionApprovals.has(this.scopedApprovalKey(options.approvalKey))
    ) {
      return this.auditGate('scoped-session-grant', false, options, { confirmed: true });
    }
    if (
      !isSelfImprovement &&
      !forcePrompt &&
      allowLegacyFlags &&
      !isPermissionBypassDisabled() &&
      !requiresDecision &&
      !isLargeChange &&
      (operationType !== 'file' || getWorkspaceIsolation().isWorkspaceWrite(options.filename)) && (
        this.sessionFlags.allOperations ||
        (operationType === 'file' && this.sessionFlags.fileOperations) ||
        (operationType === 'bash' && this.sessionFlags.bashCommands)
      )
    ) {
      return this.auditGate('session-flag', false, options, { confirmed: true });
    }

    // Self-improvement is intentionally not covered by CODEBUDDY_AUTO_CONFIRM.
    // In non-interactive contexts, fail closed with a visible reason instead of
    // waiting on a prompt that cannot be answered.
    if (isSelfImprovement) {
      if (!process.stdin.isTTY && !this.remoteApproval?.hasChannels()) {
        return this.auditGate('self-improvement-no-channel', true, options, {
          confirmed: false,
          feedback:
            'Self-improvement requires explicit approval, but no interactive terminal or '
            + 'remote approval channel is available.',
        });
      }
    }

    // MCP Server approval bridge: when running in MCP server mode, route
    // confirmation requests through structured elicitation to the connected client.
    if (this.mcpApprovalBridge) {
      const bridged = await this.mcpApprovalBridge(options, operationType);
      if (!this.isReviewActive(options, generation)) return this.inactiveReview(options, generation);
      if (!forcePrompt && bridged.dontAskAgain && bridged.confirmed) {
        if (options.approvalKey) {
          this.scopedSessionApprovals.add(this.scopedApprovalKey(options.approvalKey));
        } else if (operationType === 'file') {
          this.setSessionFlag('fileOperations', true);
        } else if (operationType === 'bash') {
          this.setSessionFlag('bashCommands', true);
        }
      }
      return this.auditGate('mcp-elicitation', false, options, bridged);
    }

    // Interactive GUI bridge (Cowork permission dialog): the desktop app is
    // the interactive surface, so it takes precedence over the TTY check.
    if (this.interactiveBridge) {
      const bridged = await this.interactiveBridge(options);
      if (!this.isReviewActive(options, generation)) return this.inactiveReview(options, generation);
      if (!forcePrompt && bridged.dontAskAgain && bridged.confirmed) {
        if (options.approvalKey) {
          this.scopedSessionApprovals.add(this.scopedApprovalKey(options.approvalKey));
        } else if (operationType === 'file') {
          this.setSessionFlag('fileOperations', true);
        } else if (operationType === 'bash') {
          this.setSessionFlag('bashCommands', true);
        }
      }
      return this.auditGate('interactive-bridge', false, options, bridged);
    }

    // Mobile PWA WebSocket bridge: only when an approval-capable tools socket
    // is present. null = no such client, fall through to Telegram / TTY.
    if (!options.localTerminalOnly && this.wsApprovalBridge) {
      const bridged = await this.wsApprovalBridge(options);
      if (!this.isReviewActive(options, generation)) return this.inactiveReview(options, generation);
      if (bridged) {
        return this.auditGate('ws-approval', false, options, bridged);
      }
    }

    // Remote approval fallback: when not in interactive terminal, try channels
    if (!process.stdin.isTTY && this.remoteApproval?.hasChannels()) {
      const approved = await this.remoteApproval.requestApproval({
        toolName: options.operation,
        summary: `${options.operation}: ${options.filename}`,
      });
      if (!this.isReviewActive(options, generation)) return this.inactiveReview(options, generation);
      return this.auditGate('remote-approval', false, options, { confirmed: approved });
    }

    // If VS Code should be opened, try to open it
    if (options.showVSCodeOpen) {
      try {
        await this.openInVSCode(options.filename);
      } catch {
        // If VS Code opening fails, continue without it
        options.showVSCodeOpen = false;
      }
    }

    if (generation !== this.sessionGeneration) return this.invalidatedSession(options);

    // `buddy -p` can have a TTY without mounting the interactive confirmation
    // UI. Forced approvals must fail closed instead of waiting forever for it.
    if (!process.stdin.isTTY || process.env.CODEBUDDY_HEADLESS === 'true') {
      // The model reads this feedback as the tool error. Small local models
      // retried the identical refused command until their budget ran out, so
      // the refusal says it is final and a repeat says it was already refused.
      const refusalKey = `${operationType}\u0000${options.operation}\u0000${options.filename}`;
      const alreadyRefused = this.noInteractiveRefusals.has(refusalKey);
      this.noInteractiveRefusals.add(refusalKey);
      const reason = process.env.CODEBUDDY_HEADLESS === 'true'
        ? 'Approval is unavailable in headless mode. Use an interactive session or a configured approval channel; this operation was not executed.'
        : 'Approval requires an interactive terminal or configured remote approval channel; this operation was not executed.';
      const guidance = alreadyRefused
        ? `This exact operation was already refused in this session and will be refused every time: ${options.operation}: ${options.filename}. ` +
          'Stop requesting it. Change approach (edit files with the file tools, or run a command that needs no approval), or tell the user which command to run themselves.'
        : 'Do not request this same operation again in this session: it will be refused again. ' +
          'Continue without it (edit files with the file tools, or run a command that needs no approval), or tell the user which command to run themselves.';
      const command = operationType === 'bash' ? options.filename
        : options.toolName === 'bash' && typeof options.toolArgs?.command === 'string' ? options.toolArgs.command : '';
      const gitGuidance = command ? gitCommandHint(command) : undefined;
      return this.auditGate('no-interactive-terminal', true, options, {
        confirmed: false,
        feedback: `${reason} ${guidance}${gitGuidance ? ` ${gitGuidance}` : ''}`,
        actionDecision: { outcome: 'review_unavailable', source: 'approval-channel',
          scope: options.approvalKey ?? '', reason: 'No interactive terminal or configured approval channel' },
      });
    }

    if (!this.isReviewActive(options, generation)) return { confirmed: false };
    const result = await new Promise<ConfirmationResult>((resolve) => {
      this.confirmationQueue.push({ options, resolve });
      this.showNextConfirmation();
    });

    if (generation !== this.sessionGeneration) return this.invalidatedSession(options);
    if (!forcePrompt && result.confirmed && result.dontAskAgain) {
      if (options.approvalKey) {
        this.scopedSessionApprovals.add(this.scopedApprovalKey(options.approvalKey));
      // Set the legacy broad flag only for callers that did not provide an
      // exact scope. New execution paths must always provide approvalKey.
      } else if (operationType === 'file') {
        this.setSessionFlag('fileOperations', true);
      } else if (operationType === 'bash') {
        this.setSessionFlag('bashCommands', true);
      }
      // Could also set allOperations for global skip
    }

    // The human answer is a decision like any gate's: record it so
    // `buddy approvals` can show what was really granted or denied.
    return this.auditGate('interactive-terminal', false, options, result);
  }

  private isReviewActive(options: ConfirmationOptions, generation: number): boolean {
    return generation === this.sessionGeneration && this.pendingReviews.has(options.requestId!);
  }

  private showNextConfirmation(): void {
    if (this.displayedConfirmation) return;
    const next = this.confirmationQueue[0];
    if (!next) return;
    setImmediate(() => {
      // reset/dispose or an earlier scheduled display may have intervened.
      if (this.displayedConfirmation || this.confirmationQueue[0] !== next) return;
      this.displayedConfirmation = next;
      this.emit('confirmation-requested', next.options);
    });
  }

  private settleConfirmation(result: ConfirmationResult, requestId?: string): void {
    const active = requestId === undefined ? this.displayedConfirmation
      : this.confirmationQueue.find(request => request.options.requestId === requestId);
    if (!active) {
      // A request not yet shown is still under review (GUI bridge, gates):
      // this channel may only cancel it. An approval here would bypass
      // reviewConfirmation, so it is ignored and the review keeps running.
      if (requestId !== undefined && !result.confirmed) {
        const resolve = this.pendingReviews.get(requestId);
        this.pendingReviews.delete(requestId);
        resolve?.({ ...result, requestId });
      }
      return;
    }
    if (this.displayedConfirmation === active) this.displayedConfirmation = null;
    this.confirmationQueue.splice(this.confirmationQueue.indexOf(active), 1);
    this.pendingReviews.delete(active.options.requestId!);
    active.resolve({ ...result, requestId: active.options.requestId });
    this.showNextConfirmation();
  }

  private cancelPendingConfirmations(): void {
    this.sessionGeneration++;
    for (const [requestId, resolve] of this.pendingReviews) {
      resolve({ requestId, confirmed: false, feedback: 'Confirmation session closed' });
    }
    const pending = this.confirmationQueue.splice(0);
    this.displayedConfirmation = null;
    for (const request of pending) {
      request.resolve({ confirmed: false, feedback: 'Confirmation session closed' });
    }
  }

  confirmOperation(confirmed: boolean, dontAskAgain?: boolean, requestId?: string): void {
    this.settleConfirmation({ confirmed, dontAskAgain }, requestId);
  }

  rejectOperation(feedback?: string, requestId?: string): void {
    this.settleConfirmation({ confirmed: false, feedback }, requestId);
  }

  /**
   * Open a file in VS Code safely using spawn with separate arguments
   * This prevents command injection by not using shell interpolation
   */
  private async openInVSCode(filename: string): Promise<void> {
    // Sanitize the filename
    const sanitizedPath = sanitizeFilename(filename);

    // Try different VS Code commands
    const commands = ['code', 'code-insiders', 'codium'];

    for (const cmd of commands) {
      try {
        const exists = await commandExists(cmd);
        if (exists) {
          // Use spawn with separate arguments - prevents injection
          await spawnAsync(cmd, [sanitizedPath]);
          return;
        }
      } catch {
        // Continue to next command
        continue;
      }
    }

    throw new Error('VS Code not found');
  }

  isPending(): boolean {
    return this.confirmationQueue.length > 0;
  }

  /** Revoke conversation authority while preserving process-owned transports. */
  clearSessionApprovals(): void {
    this.cancelPendingConfirmations();
    this.sessionFlags = {
      fileOperations: false,
      bashCommands: false,
      allOperations: false,
    };
    this.scopedSessionApprovals.clear();
    this.noInteractiveRefusals.clear();
  }

  resetSession(): void {
    this.clearSessionApprovals();
    this.mcpApprovalBridge = null;
    this.interactiveBridge = null;
    this.wsApprovalBridge = null;
  }

  /**
   * A new conversation drops exact grants, session flags and a stray
   * WebSocket bridge. GUI and MCP channels belong to the process, so they
   * stay. The mobile bridge owner may put its own bridge back.
   */
  beginNewConversation(): void {
    const interactive = this.interactiveBridge;
    const mcp = this.mcpApprovalBridge;
    this.resetSession();
    this.interactiveBridge = interactive;
    this.mcpApprovalBridge = mcp;
    this.wsBridgeRestorer?.();
  }

  getSessionFlags() {
    if (isPermissionBypassDisabled()) {
      return { fileOperations: false, bashCommands: false, allOperations: false };
    }
    return { ...this.sessionFlags };
  }

  setSessionFlag(flagType: 'fileOperations' | 'bashCommands' | 'allOperations', value: boolean) {
    this.sessionFlags[flagType] = value && !isPermissionBypassDisabled();
  }

  /**
   * Dispose and cleanup resources
   */
  dispose(): void {
    this.cancelPendingConfirmations();
    this.scopedSessionApprovals.clear();
    this.mcpApprovalBridge = null;
    this.interactiveBridge = null;
    this.wsApprovalBridge = null;
    this.removeAllListeners();
  }
}
