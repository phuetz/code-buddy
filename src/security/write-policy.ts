/**
 * WritePolicy — enforces diff-first writes at the tool-handler level.
 *
 * Modes:
 *   strict  — blocks any direct file write; the caller must use applyPatch()
 *   confirm — allows writes but records a decision event in RunStore (existing confirmation UX)
 *   off     — no restriction (current default behaviour)
 *
 * The singleton is injectable for tests via WritePolicy.setInstance().
 */

import { logger } from '../utils/logger.js';
import { toLegacyName } from '../tools/registry/tool-aliases.js';
import { RunStore } from '../observability/run-store.js';
import { parseBashCommand } from './bash-parser.js';
import { analyzeShellCommand } from './command-analysis.js';

// ──────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────

export type WritePolicyMode = 'strict' | 'confirm' | 'off';

export interface WriteOperation {
  /** Tool name triggering the write */
  toolName: string;
  /** File path(s) being written */
  paths: string[];
  /** Patch content if already prepared */
  patch?: string;
  /** Short description for decision log */
  description?: string;
}

export interface GateResult {
  allowed: boolean;
  /** True if the caller must route through applyPatch() */
  requiresPatch: boolean;
  reason?: string;
}

// ──────────────────────────────────────────────────────────────────
// Tool names that trigger write-policy gating
// ──────────────────────────────────────────────────────────────────

/** Detect shell commands that write the workspace instead of using apply_patch. */
export function isShellWriteCommand(command: string): boolean {
  const c = command.trim();
  if (!c) return false;
  // Substitutions execute even inside double quotes. Reuse the shell-aware
  // command analysis before ignoring quoted data in the outer command.
  const nested = new Set(analyzeShellCommand(c).commands.map(({ raw }) => raw));
  // cmd treats POSIX substitutions as data. A second reading can only add a write.
  if (process.platform === 'win32' && (c.includes('$(') || c.includes('`'))) {
    for (const { raw } of parseBashCommand(c).commands) nested.add(raw);
  }
  for (const raw of nested) if (raw.length < c.length && isShellWriteCommand(raw)) return true;
  if (/(?:^|\s)(?:tee|install|cp|mv|rm|touch|mkdir|dd|truncate)\b/.test(c)) return true;
  // Only unquoted, unescaped shell operators redirect files. Symbols in
  // inline programs and descriptor duplication are not workspace writes.
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < c.length; i++) {
    const ch = c[i];
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '"') { quote = quote === '"' ? undefined : '"'; continue; }
    if (quote) continue;
    if (ch === "'") { quote = ch; continue; }
    if (ch === '<' && c[i + 1] === '<') return true;
    if (ch !== '>') continue;
    const after = c.slice(i + (c[i + 1] === '>' ? 2 : 1));
    if (/^&(?:\d+|-)(?=$|\s|[;&|])/.test(after)) continue;
    if (c[i - 1] === '2' && (i === 1 || /\s/.test(c[i - 2] ?? '')) &&
        /^\s*\/dev\/null(?=$|\s|[;&|])/.test(after)) {
      if (c[i + 1] === '>') i++;
      continue;
    }
    if (after.trim()) return true;
  }
  return false;
}

export const WRITE_TOOL_NAMES = new Set([
  'str_replace_editor',
  'create_file',
  'multi_edit',
  'apply_patch',
  'edit_file',     // Morph Fast Apply
  'write_file',
  'extension_forge',
  'meeting_notes', // ToolHandler gates this only when output_prefix is present.
  'video',         // ToolHandler gates only the writing operations (frames, thumbnail, audio).
]);

// ──────────────────────────────────────────────────────────────────
// WritePolicy
// ──────────────────────────────────────────────────────────────────

export class WritePolicy {
  private static _instance: WritePolicy | null = null;

  private mode: WritePolicyMode = 'confirm';
  private listeners: Array<(op: WriteOperation, result: GateResult) => void> = [];

  // ── Singleton ────────────────────────────────────────────────

  static getInstance(): WritePolicy {
    if (!WritePolicy._instance) {
      WritePolicy._instance = new WritePolicy();
    }
    return WritePolicy._instance;
  }

  /** Replace the singleton (for testing). */
  static setInstance(instance: WritePolicy): void {
    WritePolicy._instance = instance;
  }

  static resetInstance(): void {
    WritePolicy._instance = null;
  }

  // ── Configuration ─────────────────────────────────────────────

  setMode(mode: WritePolicyMode): void {
    this.mode = mode;
    logger.debug(`WritePolicy: mode set to ${mode}`);
  }

  getMode(): WritePolicyMode {
    return this.mode;
  }

  // ── Gating ────────────────────────────────────────────────────

  /**
   * Check whether the operation is allowed under the current policy.
   *
   * Called by tool-handler before executing str_replace_editor / create_file / multi_edit.
   *
   * @param operation - The write operation being attempted
   * @param runId - Active run ID for decision logging (optional)
   */
  async gate(operation: WriteOperation, _runId?: string): Promise<GateResult> {
    const { toolName } = operation;

    // apply_patch is always allowed — it IS the diff-first path
    if (toolName === 'apply_patch') {
      return { allowed: true, requiresPatch: false };
    }

    switch (this.mode) {
      case 'off':
        return { allowed: true, requiresPatch: false };

      case 'confirm': {
        // In confirm mode, direct writes are allowed but we log the decision
        const result: GateResult = { allowed: true, requiresPatch: false };
        this.recordDecision(_runId, operation, result);
        this.notifyListeners(operation, result);
        return result;
      }

      case 'strict': {
        // In strict mode, block direct writes if no patch is provided
        if (operation.patch) {
          // Caller has already produced a patch — allow it
          return { allowed: true, requiresPatch: false };
        }

        const result: GateResult = {
          allowed: false,
          requiresPatch: true,
          reason: `WritePolicy (strict): tool "${toolName}" attempted a direct file write. Use apply_patch with a unified diff instead.`,
        };
        this.notifyListeners(operation, result);
        logger.info(`WritePolicy blocked: ${toolName}`, { paths: operation.paths });
        return result;
      }
    }
  }

  /**
   * Returns true if the tool name is subject to write-policy gating.
   */
  isWriteTool(toolName: string): boolean {
    return WRITE_TOOL_NAMES.has(toLegacyName(toolName));
  }

  /**
   * Strict mode also blocks bash/shell redirects so agents cannot bypass
   * apply_patch with `echo x > file`.
   */
  async gateShell(command: string): Promise<GateResult> {
    if (this.mode !== 'strict') {
      return { allowed: true, requiresPatch: false };
    }
    if (!isShellWriteCommand(command)) {
      return { allowed: true, requiresPatch: false };
    }
    const result: GateResult = {
      allowed: false,
      requiresPatch: true,
      reason: 'WritePolicy (strict): shell write blocked. Use apply_patch with a unified diff instead.',
    };
    this.notifyListeners({ toolName: 'bash', paths: [], description: command }, result);
    logger.info('WritePolicy blocked: bash shell write');
    return result;
  }

  // ── Observability ─────────────────────────────────────────────

  /**
   * Subscribe to gate decisions (for RunStore integration).
   */
  onGate(listener: (op: WriteOperation, result: GateResult) => void): void {
    this.listeners.push(listener);
  }

  private notifyListeners(op: WriteOperation, result: GateResult): void {
    for (const l of this.listeners) {
      try {
        l(op, result);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private recordDecision(runId: string | undefined, operation: WriteOperation, result: GateResult): void {
    if (!runId) return;

    RunStore.getInstance().emit(runId, {
      type: 'decision',
      data: {
        kind: 'write_policy',
        mode: this.mode,
        allowed: result.allowed,
        requiresPatch: result.requiresPatch,
        toolName: operation.toolName,
        paths: [...operation.paths],
        ...(operation.description ? { description: operation.description } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
      },
    });
  }
}
