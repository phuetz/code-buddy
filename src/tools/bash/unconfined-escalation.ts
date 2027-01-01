/**
 * MCP-only refusal of an unconfined shell escalation.
 *
 * The scope is an AsyncLocalStorage frame entered by the MCP server around
 * one tool call. It is not a process-wide flag: the agent loop and headless
 * mode never enter it, so their confirmation path is unchanged.
 */
import { refusalFeedback } from '../../utils/refusal-feedback.js';
import type { ActionDecision } from '../../security/action-decision.js';
import { gitCommandHint } from '../../utils/git-tool-guidance.js';
import { gitMetadataWriteHint, outsideWritableRootsHint } from './failure-diagnostic.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { workspaceSandboxIssue, type RuntimeShellPolicyEvaluation } from './execution-policy.js';
import { hasProtectedUserData, USER_DATA_REFUSAL } from '../../security/user-data-scope.js';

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
  const protectedData = hasProtectedUserData();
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
  const detail = refusalFeedback(reason);
  const unavailable = detail.length === 0
    || /unavailable|no native or docker workspace sandbox is available/i.test(detail);
  if (unavailable) {
    const suffix = detail.length > 0 ? ` ${detail}` : '';
    return `Workspace sandbox unavailable; unconfined escalation refused in MCP mode.${suffix}`;
  }
  return `Unconfined escalation refused in MCP mode. ${detail}`;
}

function sandboxRefusal(error: string) {
  const actionDecision: ActionDecision = { outcome: 'deny', source: 'workspace-sandbox', reason: error, scope: '' };
  return { success: false as const, error, actionDecision };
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
) {
  // `sandbox` is the fallback after a missing backend.
  // `ask` skips the sandbox and would run on the host after approval.
  if (!requiresDirectApproval) return null;
  if (hasProtectedUserData()) return sandboxRefusal(USER_DATA_REFUSAL);
  if (policyAction !== 'sandbox' && policyAction !== 'ask') return null;
  if (!explicitRefusal && !unconfinedEscalationRefusedHere()) return null;
  return sandboxRefusal(refusedUnconfinedEscalationError(reason));
}

export function sandboxPreparationRefusal(command: string, reason?: string) {
  const detail = refusalFeedback(reason) || 'Workspace sandbox refused isolation';
  if (detail.startsWith(USER_DATA_REFUSAL)) return sandboxRefusal(detail);
  return sandboxRefusal([detail, gitCommandHint(command)].filter(Boolean).join('\n'));
}

export interface SandboxAttemptSummary {
  setupCompleted?: boolean;
  brokered?: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  backend: string;
}

const MAX_ATTEMPT_OUTPUT_CHARS = 2_000;

/**
 * Report possible side effects even when a setup failure is ambiguous.
 * Saying "this operation was not executed" can hide the command's output
 * and changes (a model once searched for a test folder its own run had deleted).
 */
export function describeSandboxAttempt(
  attempt: SandboxAttemptSummary | undefined,
  command?: string,
  refusalReason?: string,
  cwd?: string,
): string {
  if (!attempt) {
    const reason = refusalFeedback(refusalReason);
    return reason ? `Workspace sandbox: ${reason}\n` : '';
  }
  const raw = `${attempt.stderr || ''}${attempt.stderr && attempt.stdout ? '\n' : ''}${attempt.stdout || ''}`.trim();
  const output = raw.length > MAX_ATTEMPT_OUTPUT_CHARS
    ? `${raw.slice(0, MAX_ATTEMPT_OUTPUT_CHARS)}\n… (truncated)`
    : raw || '(no output)';
  // The barrier precedes exec. A broker can itself fail before starting the
  // command, so its successful setup alone is not proof of a payload run.
  const linux = attempt.backend === 'bubblewrap' || attempt.backend === 'landlock';
  const ran = !linux || attempt.stdout || (attempt.setupCompleted && !attempt.brokered);
  const summary = ran
    ? `This command already ran once inside the workspace sandbox (${attempt.backend}) and stopped at the sandbox boundary with exit code ${attempt.exitCode}. ` +
      'Changes it made inside the project before stopping are kept. Output of that run:'
    : `Workspace sandbox (${attempt.backend}) exited with code ${attempt.exitCode}. ` +
      (attempt.setupCompleted === false ? 'Setup failed. The command did not start.'
        : 'The command may have run. Check for changes before retrying.');
  const gitHint = gitMetadataWriteHint(raw, attempt.backend, command);
  const outsideHint = !gitHint ? outsideWritableRootsHint(raw, attempt.backend, cwd, command) : undefined;
  return [
    summary,
    output,
    ...(outsideHint ? [outsideHint] : []),
    gitHint ?? 'No host retry is offered.',
  ].join('\n') + '\n';
}
