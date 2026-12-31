import { spawnTimed, stopTimedOutChild } from '../../utils/child-timeout.js';
import { trackedSecretShellRefusal } from '../../security/tracked-secret-shell.js';
import { checkpointDestructiveTargets } from './destructive-checkpoints.js';
import { captureShellOutput, ShellOutputCapture, SHELL_INLINE_BYTES } from './output-capture.js';
/**
 * Streaming execution for BashTool.
 *
 * Contains the executeStreaming AsyncGenerator that yields output chunks
 * as they arrive from the spawned process.
 */

import { StringDecoder } from 'node:string_decoder';
import { BoundedOutput } from '../../utils/bounded-output.js';
import { ToolResult } from '../../types/index.js';
import { ConfirmationService } from '../../utils/confirmation-service.js';
import { getFilteredEnv } from './command-validator.js';
import { getShellEnvPolicy } from '../../security/shell-env-policy.js';
import { CONTROLLED_SUBPROCESS_ENV } from './env-overrides.js';
import { getShellConfiguration } from '../../utils/shell-configuration.js';
import { checkCommand, checkedRewrite, reviewMotives, reviewUnknown } from './command-review.js';
import {
  confirmSensitiveSandbox,
  evaluateShellExecution,
  executableIdentitiesStillMatch,
  executeInWorkspaceSandbox,
  isSandboxBoundaryFailure,
} from './execution-policy.js';
import { confineSpawn } from '../../security/native-sandbox.js';
import { describeSandboxAttempt, formatBoundaryTrailer, refusalBeforeQuestion, refusedUnconfinedEscalationResult, sandboxPreparationRefusal } from './unconfined-escalation.js';
import { formatFailedProcessOutput } from './failure-diagnostic.js';
import { confirmImportedSkillScripts } from './imported-skill-guard.js';

export interface StreamingExecutorDeps {
  getCurrentDirectory: () => string;
  maxOutputBytes?: number;
  getSandboxManager: () => { validateCommand(cmd: string): { valid: boolean; reason?: string } };
  getRunningProcesses: () => Set<import('child_process').ChildProcess>;
  /** Per-call flag from the MCP handler. The agent loop leaves it unset. */
  refuseUnconfinedEscalation?: boolean;
}

/**
 * Execute a command with streaming output.
 * Yields each line of stdout/stderr as it arrives.
 * Validates and confirms the command before execution.
 */
export async function* executeStreaming(
  command: string,
  timeout: number = 30000,
  deps: StreamingExecutorDeps,
  signal?: AbortSignal,
): AsyncGenerator<string, ToolResult, undefined> {
  if (signal?.aborted) {
    return { success: false, error: 'Command aborted by user' };
  }
  const cwd = deps.getCurrentDirectory();
  const refusal = await trackedSecretShellRefusal(cwd);
  if (refusal) return { success: false, error: refusal };
  const sandbox = deps.getSandboxManager();
  const validation = checkCommand(command, cwd, sandbox);
  command = validation.command;
  if (!validation.valid && !validation.unknown) {
    return { success: false, error: `Command blocked: ${validation.reason}` };
  }
  const { command: executionCommand, parsed } = validation.unknown ? validation : await checkedRewrite(validation, cwd, sandbox);

  // Freeze the transformed command before policy/approval. Buffered and
  // streaming execution now authorize exactly what they dispatch.
  const policy = await evaluateShellExecution(executionCommand, cwd, parsed);
  if (signal?.aborted) {
    return { success: false, error: 'Command aborted by user' };
  }
  if (policy.action === 'deny') {
    return { success: false, error: `Command blocked by execution policy: ${policy.reason}` };
  }

  const final = await refusalBeforeQuestion(policy, validation.unknown, executionCommand, cwd);
  if (final?.gate === 'sandbox-availability') return sandboxPreparationRefusal(executionCommand, final.reason);
  if (final) return { success: false, error: final.reason };
  const unapproved = validation.unknown || policy.reviewOnly
    ? await reviewUnknown(executionCommand, cwd, reviewMotives(validation.reason, policy.sensitiveCommand),
      validation.reason ?? policy.reason, deps.refuseUnconfinedEscalation) : undefined;
  if (unapproved) return { success: false, error: unapproved };

  // Scripts shipped by an imported skill are inert and never auto-approved.
  const importedScripts = await confirmImportedSkillScripts(executionCommand, cwd);
  if (importedScripts && !importedScripts.confirmed) {
    return { success: false, error: importedScripts.error ?? 'Imported skill script not approved' };
  }

  const pinChanged = (): ToolResult | null => {
    const changed = importedScripts?.verifyUnchanged() ?? null;
    return changed ? { success: false, error: changed } : null;
  };

  let requiresDirectApproval = policy.action === 'ask' && !policy.reviewOnly;
  let escalationReason = policy.reason;
  let sandboxUnavailable = false;

  if (policy.action === 'sandbox' || policy.reviewOnly) {
    const sandboxRefusal = await trackedSecretShellRefusal(cwd);
    if (sandboxRefusal) return { success: false, error: sandboxRefusal };
    if (policy.sensitiveCommand) {
      const sensitive = await confirmSensitiveSandbox(executionCommand, cwd, policy.approvalKey);
      if (!sensitive.confirmed) {
        return {
          success: false,
          error: sensitive.feedback || 'Cancelled by user',
        };
      }
    }
    const changedBeforeSandbox = pinChanged();
    if (changedBeforeSandbox) return changedBeforeSandbox;
    if (signal?.aborted) return { success: false, error: 'Command aborted by user' };
    checkpointDestructiveTargets(executionCommand, cwd);
    const sandboxed = await executeInWorkspaceSandbox(executionCommand, cwd, timeout, signal, importedScripts?.files);
    if (signal?.aborted) {
      return { success: false, error: 'Command aborted by user' };
    }
    if (sandboxed.available && sandboxed.result) {
      const { stdout, stderr, exitCode, backend, timedOut } = sandboxed.result;
      const captured = captureShellOutput(cwd, stdout, stderr, deps.maxOutputBytes ?? SHELL_INLINE_BYTES);
      if (timedOut) {
        if (captured) yield captured;
        return { success: false, error: `Command timed out after ${timeout}ms\n[sandbox:${backend}]`, output: captured };
      }
      if (exitCode === 0 || !isSandboxBoundaryFailure(sandboxed.result, executionCommand, cwd)) {
        if (captured) yield captured;
        return exitCode === 0
          ? { success: true, output: (captured || 'Command executed successfully (no output)').trim() }
          : {
              success: false,
              error: formatFailedProcessOutput(stdout, stderr, exitCode, `sandbox:${backend}`, process.env, captured, executionCommand, cwd),
            };
      }
      return { success: false, error: describeSandboxAttempt(sandboxed.result, executionCommand, undefined, cwd) };
    }
    if (sandboxed.available || sandboxed.unavailableBackend !== true) {
      return sandboxPreparationRefusal(executionCommand, sandboxed.reason);
    }
    requiresDirectApproval = true;
    escalationReason = sandboxed.reason || 'Workspace sandbox unavailable';
    sandboxUnavailable = true;
  }

  // Ask only when the command needs authority outside the workspace sandbox.
  // MCP refuses that host retry before confirmation, so AUTO_CONFIRM cannot grant it.
  const confirmationService = ConfirmationService.getInstance();
  if (requiresDirectApproval) {
    const refused = refusedUnconfinedEscalationResult(
      policy.action,
      true,
      escalationReason,
      deps.refuseUnconfinedEscalation === true,
    );
    if (refused) return { ...refused, error: describeSandboxAttempt(undefined, executionCommand, escalationReason, cwd) + refused.error };

    const confirmationResult = await confirmationService.requestConfirmation(
      {
        operation: 'Run command outside the workspace sandbox (streaming)',
        filename: executionCommand,
        showVSCodeOpen: false,
        content:
          (executionCommand === command
            ? `Command: ${executionCommand}\n`
            : `Original command: ${command}\nTransformed command: ${executionCommand}\n`) +
          `Working directory: ${cwd}\n` +
          formatBoundaryTrailer(escalationReason),
        approvalKey: policy.approvalKey,
        riskLevel: 'high',
        forcePrompt: true,
        detail: { cwd, sandboxEscalation: sandboxUnavailable ? 'unavailable' : 'other' },
      },
      'bash'
    );
    if (!confirmationResult.confirmed) {
      return { success: false, error: describeSandboxAttempt(undefined, executionCommand, escalationReason, cwd) + (confirmationResult.feedback || 'Cancelled by user') };
    }
  }

  const hostRefusal = await trackedSecretShellRefusal(cwd);
  if (hostRefusal) return { success: false, error: hostRefusal };
  if (!executableIdentitiesStillMatch(policy, cwd)) {
    return {
      success: false,
      error: 'Executable identity changed after policy evaluation; retry the command for a fresh decision.',
    };
  }

  const changedBeforeSpawn = pinChanged();
  if (changedBeforeSpawn) return changedBeforeSpawn;

  // Spawn the process
  const isWindows = process.platform === 'win32';
  const policyEnv = getShellEnvPolicy().buildEnv(getFilteredEnv());
  const controlledEnv: NodeJS.ProcessEnv = {
    ...policyEnv,
    ...CONTROLLED_SUBPROCESS_ENV,
  };

  const shellConfiguration = getShellConfiguration();
  const confined = confineSpawn({
    file: shellConfiguration.executable,
    args: [...shellConfiguration.argsPrefix, executionCommand],
    cwd,
    env: controlledEnv,
    visibleFiles: importedScripts?.files,
  });
  if (!confined.ok) {
    return { success: false, error: confined.error };
  }
  // Last exit before the process exists: an approval may outlast the turn.
  if (signal?.aborted) return { success: false, error: 'Command aborted by user' };
  // Do not replace the pre-state captured before a sandbox attempt.
  if (policy.action !== 'sandbox' && !policy.reviewOnly) checkpointDestructiveTargets(executionCommand, cwd);
  const proc = spawnTimed(confined.file, confined.args, {
    shell: false,
    cwd,
    env: confined.env,
    detached: !isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const runningProcesses = deps.getRunningProcesses();
  runningProcesses.add(proc);
  const stdout = new BoundedOutput(deps.maxOutputBytes);
  const stderr = new BoundedOutput(deps.maxOutputBytes);
  const pending = new BoundedOutput(deps.maxOutputBytes);
  // The caller supplies the bounded LM Resizer input budget when enabled.
  // Cutting to the inline preview here would erase diagnostics before compression.
  const capture = new ShellOutputCapture(cwd, deps.maxOutputBytes ?? SHELL_INLINE_BYTES);
  const outDecoder = new StringDecoder('utf8');
  const errDecoder = new StringDecoder('utf8');
  let done = false;
  let failure: string | undefined;
  let wake: (() => void) | undefined;
  const notify = (): void => { wake?.(); wake = undefined; };
  let stopping: Promise<void> | undefined;
  const stop = (reason: string): void => {
    if (done) return;
    done = true;
    failure = reason;
    stopping = stopTimedOutChild(proc);
    notify();
  };
  const timer = setTimeout(() => stop(`Command timed out after ${timeout}ms`), timeout);
  const onAbort = (): void => stop('Command aborted by user');
  const onError = (error: Error): void => {
    failure ??= `Command failed to start: ${error.message}`;
    done = true;
    notify();
  };
  const onClose = (): void => {
    done = true;
    notify();
  };
  const onData = (data: Buffer, target: BoundedOutput, decoder: StringDecoder): void => {
    capture.append(data);
    const text = decoder.write(data);
    target.append(text);
    pending.append(text);
    notify();
  };
  const onStdout = (data: Buffer): void => onData(data, stdout, outDecoder);
  const onStderr = (data: Buffer): void => onData(data, stderr, errDecoder);
  proc.stdout?.on('data', onStdout);
  proc.stderr?.on('data', onStderr);
  proc.on('error', onError);
  proc.on('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  try {
    while (!done || pending.retainedBytes > 0) {
      if (pending.retainedBytes > 0) yield pending.drain();
      else if (!done) await new Promise<void>(resolve => { wake = resolve; });
    }
  } finally {
    capture.close();
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    // Also handles a consumer calling return() before the child exits.
    if (!done) stopping = stopTimedOutChild(proc);
    await stopping;
    proc.stdout?.removeListener('data', onStdout);
    proc.stderr?.removeListener('data', onStderr);
    proc.removeListener('close', onClose);
    runningProcesses.delete(proc);
  }

  const output = capture.truncated ? capture.text() : stdout.text();
  if (failure) return { success: false, error: failure, output };
  if (proc.exitCode !== 0) {
    return {
      success: false,
      error: formatFailedProcessOutput(stdout.text(), stderr.text(), proc.exitCode ?? 1, 'shell', process.env, capture.text(), executionCommand, cwd),
      output,
    };
  }
  // Same contract as the buffered and sandbox paths: stderr joined with "STDERR: ".
  return { success: true, output: capture.truncated ? output : captureShellOutput(cwd, stdout.text(), stderr.text(), deps.maxOutputBytes) };
}
