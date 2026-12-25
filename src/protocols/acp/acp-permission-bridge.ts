/**
 * ACP permission bridge — routes Code Buddy's ConfirmationService to the
 * editor's `session/request_permission`.
 *
 * Under an editor the agent process has no TTY, so without a bridge every
 * confirmation fails closed ("requires an interactive terminal"). The bridge
 * is registered once with `ConfirmationService.setInteractiveBridge()`: the
 * service still runs its whole chain first (policy deny, permission mode,
 * declarative rules, session grants) and only the requests that genuinely need
 * a human reach the editor. Nothing here approves anything by itself.
 *
 * The service is a process singleton while one editor can drive several
 * sessions, so each prompt turn runs inside an AsyncLocalStorage scope that
 * carries its session, its client channel and its in-flight tool calls. A
 * confirmation raised outside any turn is refused.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'path';
import type { ConfirmationOptions, ConfirmationResult } from '../../utils/confirmation-service.js';
import type { AcpSessionUpdate } from './acp-stdio-server.js';

export type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'other';

interface TrackedToolCall {
  name: string;
  args: Record<string, unknown>;
  done: boolean;
}

const READ_ONLY_TOOL_KINDS: Record<string, AcpToolKind> = {
  view_file: 'read',
  read_file: 'read',
  list_directory: 'read',
  list_files: 'read',
  tree: 'read',
  get_file_info: 'read',
  search: 'search',
  grep: 'search',
  glob: 'search',
  search_files: 'search',
  find_references: 'search',
  web_search: 'fetch',
  web_fetch: 'fetch',
};

const EDIT_TOOLS = new Set([
  'create_file',
  'write_file',
  'str_replace',
  'str_replace_editor',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'insert_lines',
  'replace_lines',
]);

const PATH_ARG_KEYS = ['file_path', 'path', 'target_file', 'filename', 'filepath', 'directory'];

/** Map a Code Buddy tool name to an ACP tool kind (drives the editor's icon). */
export function acpToolKind(name: string): AcpToolKind {
  if (READ_ONLY_TOOL_KINDS[name]) return READ_ONLY_TOOL_KINDS[name];
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (name === 'bash' || name === 'shell_exec' || name === 'code_exec' || name === 'run_command')
    return 'execute';
  if (name === 'delete_file') return 'delete';
  if (name === 'move_file' || name === 'rename_file') return 'move';
  if (name === 'reason' || name === 'think') return 'think';
  return 'other';
}

/** The first path-like argument of a tool call, resolved against `cwd`. */
export function toolCallPath(args: Record<string, unknown>, cwd: string): string | undefined {
  for (const key of PATH_ARG_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return path.isAbsolute(value) ? path.normalize(value) : path.resolve(cwd, value);
    }
  }
  return undefined;
}

/**
 * Tracks the tool calls announced to the editor during one turn, so a
 * confirmation can reference the call it belongs to (`toolCall.toolCallId` is
 * required by the schema). Read-only tools of a batch run in parallel, writes
 * run in order, hence matching by path / command first.
 */
export class AcpToolCallTracker {
  private readonly calls = new Map<string, TrackedToolCall>();
  private readonly approvedOnce = new Set<string>();
  private syntheticSeq = 0;

  constructor(private readonly cwd: string) {}

  has(id: string): boolean {
    return this.calls.has(id);
  }

  upsert(id: string, name: string, args: Record<string, unknown>): void {
    const existing = this.calls.get(id);
    this.calls.set(id, { name, args, done: existing?.done ?? false });
  }

  complete(id: string): void {
    const call = this.calls.get(id);
    if (call) call.done = true;
  }

  /** Ids announced but never completed (e.g. a cancelled turn). */
  pendingIds(): string[] {
    return [...this.calls.entries()].filter(([, call]) => !call.done).map(([id]) => id);
  }

  /**
   * The engine gates one write twice (tool metadata, then the file edit with
   * its diff). Once the user explicitly allowed an announced call, the second
   * gate of that same call reuses the answer instead of asking again.
   */
  markApproved(id: string): void {
    this.approvedOnce.add(id);
  }

  wasApproved(id: string): boolean {
    return this.approvedOnce.has(id);
  }

  nextSyntheticId(): string {
    return `codebuddy-permission-${++this.syntheticSeq}`;
  }

  correlate(options: ConfirmationOptions): string | undefined {
    const pending = [...this.calls.entries()].filter(([, call]) => !call.done);
    if (pending.length === 0) return undefined;
    const target = options.filename?.trim();
    if (target) {
      const targetPath = path.isAbsolute(target)
        ? path.normalize(target)
        : path.resolve(this.cwd, target);
      const byPath = pending.filter(([, call]) => toolCallPath(call.args, this.cwd) === targetPath);
      if (byPath.length === 1) return byPath[0]![0];
      const byCommand = pending.filter(
        ([, call]) => typeof call.args.command === 'string' && call.args.command.trim() === target
      );
      if (byCommand.length === 1) return byCommand[0]![0];
    }
    if (options.toolName) {
      const byName = pending.filter(([, call]) => call.name === options.toolName);
      if (byName.length === 1) return byName[0]![0];
    }
    const mutating = pending.filter(([, call]) => !READ_ONLY_TOOL_KINDS[call.name]);
    return mutating.length === 1 ? mutating[0]![0] : undefined;
  }
}

export interface AcpTurnScope {
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
  tracker: AcpToolCallTracker;
  sendUpdate: (update: AcpSessionUpdate) => void;
  /** `session/request_permission` round-trip to the editor. */
  requestPermission: (params: Record<string, unknown>) => Promise<unknown>;
}

const turnScope = new AsyncLocalStorage<AcpTurnScope>();

/** Run one prompt turn so confirmations raised inside it reach its editor session. */
export function runInAcpTurn<T>(scope: AcpTurnScope, fn: () => Promise<T>): Promise<T> {
  return turnScope.run(scope, fn);
}

export const ACP_PERMISSION_OPTIONS = [
  { optionId: 'allow_once', name: 'Autoriser', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Toujours autoriser', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Refuser', kind: 'reject_once' },
] as const;

function inferKind(options: ConfirmationOptions): AcpToolKind {
  if (options.toolName) {
    const kind = acpToolKind(options.toolName);
    if (kind !== 'other') return kind;
  }
  const operation = options.operation.toLowerCase();
  if (/\b(bash|shell|command|exec|run)\b/.test(operation)) return 'execute';
  if (/\b(delete|remove)\b/.test(operation)) return 'delete';
  if (/\b(write|edit|create|patch|replace|modif)/.test(operation)) return 'edit';
  return 'other';
}

function permissionContent(options: ConfirmationOptions): Array<Record<string, unknown>> {
  const text =
    options.diffPreview && !options.content?.includes(options.diffPreview)
      ? `${options.content ? `${options.content}\n\n` : ''}\`\`\`diff\n${options.diffPreview}\n\`\`\``
      : options.content;
  if (!text) return [];
  const bounded = text.length > 20_000 ? `${text.slice(0, 20_000)}\n… (tronqué)` : text;
  return [{ type: 'content', content: { type: 'text', text: bounded } }];
}

/**
 * Interactive bridge for `ConfirmationService.setInteractiveBridge()`. Any
 * failure (no turn, cancelled turn, client error, unexpected answer) refuses.
 */
export function createAcpConfirmationBridge(): (
  options: ConfirmationOptions
) => Promise<ConfirmationResult> {
  return async (options) => {
    const scope = turnScope.getStore();
    if (!scope) {
      return {
        confirmed: false,
        feedback: 'No ACP prompt turn is active to ask the editor for permission.',
      };
    }
    if (scope.signal.aborted) {
      return { confirmed: false, feedback: 'The prompt turn was cancelled.' };
    }

    const kind = inferKind(options);
    const title = options.filename
      ? `${options.operation}: ${options.filename}`
      : options.operation;
    const filePath =
      kind === 'execute' || !options.filename
        ? undefined
        : path.isAbsolute(options.filename)
          ? options.filename
          : path.resolve(scope.cwd, options.filename);
    const locations = filePath ? [{ path: filePath }] : undefined;

    let toolCallId = scope.tracker.correlate(options);
    const announced = toolCallId !== undefined;
    if (!toolCallId) {
      // No announced call matches: announce one so the editor can show it.
      toolCallId = scope.tracker.nextSyntheticId();
      scope.tracker.upsert(toolCallId, options.toolName ?? options.operation, {});
      scope.sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId,
        title,
        kind,
        status: 'pending',
        ...(locations ? { locations } : {}),
      });
    }

    if (announced && scope.tracker.wasApproved(toolCallId)) {
      return { confirmed: true };
    }

    let response: unknown;
    try {
      response = await scope.requestPermission({
        sessionId: scope.sessionId,
        // A correlated call keeps the title/kind/locations it was announced
        // with; only the confirmation details are added.
        toolCall: {
          toolCallId,
          ...(announced ? {} : { title, kind, ...(locations ? { locations } : {}) }),
          status: 'pending',
          content: permissionContent(options),
        },
        options: ACP_PERMISSION_OPTIONS.map((option) => ({ ...option })),
      });
    } catch (err) {
      return {
        confirmed: false,
        feedback: `Permission request to the editor failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const outcome = (response as { outcome?: { outcome?: unknown; optionId?: unknown } } | null)
      ?.outcome;
    if (outcome?.outcome === 'selected') {
      if (outcome.optionId === 'allow_once' || outcome.optionId === 'allow_always') {
        if (announced) scope.tracker.markApproved(toolCallId);
        return outcome.optionId === 'allow_always'
          ? { confirmed: true, dontAskAgain: true }
          : { confirmed: true };
      }
      return { confirmed: false, feedback: 'Refused by the user in the editor.' };
    }
    if (outcome?.outcome === 'cancelled') {
      return {
        confirmed: false,
        feedback: 'The prompt turn was cancelled before the user answered.',
      };
    }
    return { confirmed: false, feedback: 'The editor returned no usable permission outcome.' };
  };
}
