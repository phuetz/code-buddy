/**
 * MCP-only refusal of an unconfined shell escalation.
 *
 * The scope is an AsyncLocalStorage frame entered by the MCP server around
 * one tool call. It is not a process-wide flag: the agent loop and headless
 * mode never enter it, so their confirmation path is unchanged.
 */
import { gitCommandHint } from '../../utils/git-tool-guidance.js';
import { gitMetadataWriteHint, outsideWritableRootsHint } from './failure-diagnostic.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { workspaceSandboxIssue, type RuntimeShellPolicyEvaluation } from './execution-policy.js';
import { protectedUserDataPaths, USER_DATA_REFUSAL } from '../../security/user-data-scope.js';

interface UnconfinedEscalationScope {
  readonly refuse: true;
}

const storage = new AsyncLocalStorage<UnconfinedEscalationScope>();

export function runWithRefusedUnconfinedEscalation<T>(task: () => Promise<T>): Promise<T> {
  return storage.run({ refuse: true }, task);
}

export function unconfinedEscalationRefusedHere(): boolean {
  return storage.getStore()?.refuse === true;
}

/**
 * Refusal that no answer could change, read by the preview and by both executions before
 * any question. Neither the host nor an engine without read-only mounts may receive
 * protected data, and nobody can tell what a form that is not understood does with it.
 */
export async function refusalBeforeQuestion(
  policy: RuntimeShellPolicyEvaluation, unknown: boolean | undefined, command: string, cwd: string,
  previewIssue?: Awaited<ReturnType<typeof workspaceSandboxIssue>>,
): Promise<{ gate: 'execution-policy' | 'sandbox-availability'; reason: string } | null> {
  const protectedData = protectedUserDataPaths().length > 0;
  if (protectedData) {
    if (policy.action === 'ask' && !policy.reviewOnly) return { gate: 'execution-policy', reason: USER_DATA_REFUSAL };
    if (unknown || policy.reviewOnly) return { gate: 'sandbox-availability', reason: USER_DATA_REFUSAL };
  }
  if (!protectedData && policy.action !== 'sandbox' && !policy.reviewOnly) return null;
  const issue = previewIssue === undefined ? await workspaceSandboxIssue(command, cwd) : previewIssue;
  // A missing backend can still lead to a separate host decision. A refused
  // workspace cannot be repaired by any approval.
  if (!issue || issue.unavailableBackend) return null;
  return { gate: 'sandbox-availability', reason: issue.reason || 'Workspace sandbox refused isolation' };
}

/** One physical line. A command's stderr must not open a second Boundary trailer. */
export function formatBoundaryTrailer(reason: string): string {
  const single = reason.replace(/[\r\n]+/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  return `Boundary: ${single}`;
}

export function refusedUnconfinedEscalationError(reason: string | undefined): string {
  const detail = (reason ?? '').trim();
  const unavailable = detail.length === 0
    || /unavailable|no native or docker workspace sandbox is available/i.test(detail);
  if (unavailable) {
    const suffix = detail.length > 0 ? ` ${detail}` : '';
    return `Workspace sandbox unavailable; unconfined escalation refused in MCP mode.${suffix}`;
  }
  return `Unconfined escalation refused in MCP mode. ${detail}`;
}

/**
 * Returns a refusal when this call would run on the host.
 * Both the sandbox fallback and a policy `ask` are host executions.
 * Outside the MCP call frame the result is null and the old confirmation path stays.
 */
export function refusedUnconfinedEscalationResult(
  policyAction: string,
  requiresDirectApproval: boolean,
  reason: string | undefined,
  explicitRefusal = false,
): { success: false; error: string } | null {
  // `sandbox` is the fallback after a missing backend.
  // `ask` skips the sandbox and would run on the host after approval.
  if (!requiresDirectApproval) return null;
  if (protectedUserDataPaths().length > 0) return { success: false, error: USER_DATA_REFUSAL };
  if (policyAction !== 'sandbox' && policyAction !== 'ask') return null;
  if (!explicitRefusal && !unconfinedEscalationRefusedHere()) return null;
  return { success: false, error: refusedUnconfinedEscalationError(reason) };
}

export function sandboxPreparationRefusal(command: string, reason?: string): { success: false; error: string } {
  const detail = reason || 'Workspace sandbox refused isolation';
  if (detail.startsWith(USER_DATA_REFUSAL)) return { success: false, error: detail };
  return { success: false, error: [detail, gitCommandHint(command)].filter(Boolean).join('\n') };
}

export interface SandboxAttemptSummary {
  exitCode: number;
  stdout: string;
  stderr: string;
  backend: string;
}

const MAX_ATTEMPT_OUTPUT_CHARS = 2_000;

/**
 * Report a boundary refusal: the command DID run once inside the
 * workspace sandbox before hitting its boundary. Without this, a refusal that
 * says "this operation was not executed" hides that run, its side effects and
 * its output (a model then searched for a test folder its own run had deleted).
 */
export function describeSandboxAttempt(
  attempt: SandboxAttemptSummary | undefined,
  command?: string,
  refusalReason?: string,
  cwd?: string,
): string {
  if (!attempt) return refusalReason ? `Workspace sandbox: ${refusalReason}\n` : '';
  const raw = `${attempt.stderr || ''}${attempt.stderr && attempt.stdout ? '\n' : ''}${attempt.stdout || ''}`.trim();
  const output = raw.length > MAX_ATTEMPT_OUTPUT_CHARS
    ? `${raw.slice(0, MAX_ATTEMPT_OUTPUT_CHARS)}\n… (truncated)`
    : raw || '(no output)';
  const gitHint = gitMetadataWriteHint(raw, attempt.backend, command);
  const outsideHint = !gitHint ? outsideWritableRootsHint(raw, attempt.backend, cwd, command) : undefined;
  return [
    `This command already ran once inside the workspace sandbox (${attempt.backend}) and stopped at the sandbox boundary with exit code ${attempt.exitCode}. ` +
      'Changes it made inside the project before stopping are kept. Output of that run:',
    output,
    ...(outsideHint ? [outsideHint] : []),
    gitHint ?? 'No host retry is offered.',
  ].join('\n') + '\n';
}
