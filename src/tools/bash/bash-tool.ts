import { hasImportedSkills } from '../../security/imported-skill-host.js';
import { spawnTimed, stopTimedOutChild } from '../../utils/child-timeout.js';
import { trackedSecretShellRefusal } from '../../security/tracked-secret-shell.js';
import { BoundedOutput } from '../../utils/bounded-output.js';
import { captureShellOutput, ShellOutputCapture } from './output-capture.js';
/**
 * BashTool - Main coordinator class for shell command execution.
 *
 * Executes shell commands with comprehensive security measures:
 * - Blocked dangerous patterns (rm -rf /, fork bombs, etc.)
 * - Protected paths (~/.ssh, ~/.aws, /etc/shadow, etc.)
 * - User confirmation for commands (unless session-approved)
 * - Self-healing: automatic error recovery for common failures
 * - Process isolation via spawn with process group management
 * - Graceful termination with SIGTERM before SIGKILL
 *
 * Security modes are controlled by SandboxManager configuration.
 * Self-healing can be disabled via --no-self-heal flag.
 */

import { isLmResizerEnabled, resolveLmResizerMaxInputChars } from '../../context/lm-resizer-compressor.js';
import { SpawnOptions, ChildProcess } from 'child_process';
import { ToolResult } from '../../types/index.js';
import { refusedAction } from '../../security/action-decision.js';
import { ConfirmationService } from '../../utils/confirmation-service.js';
import { confirmImportedSkillScripts } from './imported-skill-guard.js';
import { getSandboxManager } from '../../security/sandbox.js';
import { getSelfHealingEngine, SelfHealingEngine } from '../../utils/self-healing.js';
import { parseTestOutput, isLikelyTestOutput } from '../../utils/test-output-parser.js';
import { Disposable, registerDisposable } from '../../utils/disposable.js';
import {
  bashToolSchemas,
  validateWithSchema,
  sanitizeForShell
} from '../../utils/input-validator.js';
import { getRipgrepPath } from '../../utils/ripgrep-path.js';
import { getShellConfiguration, shellListFilesCommand } from '../../utils/shell-configuration.js';
import { getFilteredEnv } from './command-validator.js';
import { getShellEnvPolicy } from '../../security/shell-env-policy.js';
import { executeStreaming as executeStreamingImpl } from './streaming-executor.js';
import { isBareChangeDirectory } from './bare-cd.js';
import { checkpointDestructiveTargets } from './destructive-checkpoints.js';
import { CONTROLLED_SUBPROCESS_ENV } from './env-overrides.js';
import { checkCommand, checkedRewrite, reviewMotives, reviewUnknown, sessionCommand } from './command-review.js';
import {
  confirmSensitiveSandbox,
  evaluateShellExecution,
  executableIdentitiesStillMatch,
  executeInWorkspaceSandbox,
  isSandboxBoundaryFailure,
} from './execution-policy.js';
import { getPermissionModeManager } from '../../security/permission-modes.js';
import { currentTurnSignal } from '../../utils/turn-cancellation.js';
import { resolveSessionDirectory } from './directory-boundary.js';
import { protectedUserDataPaths, USER_DATA_REFUSAL } from '../../security/user-data-scope.js';
import { SANDBOX_SETUP_ATTEMPTS, confineSpawn, isBwrapMountFailure, isNativeSandboxEnabled, requestedNativeSandboxBackend } from '../../security/native-sandbox.js';
import { createSandboxForMode } from '../../sandbox/os-sandbox.js';
import { classifySecretPath, SECRET_SEARCH_EXCLUDE_GLOBS } from '../../security/secret-files.js';
import { importedSkillRoots } from '../../security/skill-executable-gate.js';
import { realPathOf, rootForms, sandboxProfilePath } from '../../security/protected-project-paths.js';
import { isPathInside } from '../../security/path-comparison.js';
import path from 'node:path';
import { describeSandboxAttempt, formatBoundaryTrailer, refusalBeforeQuestion, refusedUnconfinedEscalationResult, sandboxPreparationRefusal } from './unconfined-escalation.js';
import { formatFailedProcessOutput } from './failure-diagnostic.js';

export { isBareChangeDirectory } from './bare-cd.js';

export class BashTool implements Disposable {
  private currentDirectory: string = process.cwd();
  private sessionWorkspaceRoot: string | undefined;
  private confirmationService = ConfirmationService.getInstance();
  private sandboxManager = getSandboxManager();
  private selfHealingEngine: SelfHealingEngine = getSelfHealingEngine();
  private selfHealingEnabled: boolean = true;
  private runningProcesses: Set<ChildProcess> = new Set();

  constructor() {
    registerDisposable(this);
  }

  /**
   * Clean up resources - kill any running processes
   */
  dispose(): void {
    for (const proc of this.runningProcesses) {
      try {
        stopTimedOutChild(proc);
      } catch {
        // Process may already be dead
      }
    }
    this.runningProcesses.clear();
  }

  /**
   * Execute a command with streaming output.
   * Yields each line of stdout/stderr as it arrives.
   * Validates and confirms the command before execution.
   *
   * @param cwd Working-directory override — the tool-execution context's cwd
   *   (an embedded engine's session workingDirectory). THIS is the path Cowork
   *   actually exercises (the executor streams tools), so it must honor the
   *   session cwd exactly like the non-streaming `execute` does.
   */
  async *executeStreaming(
    command: string,
    timeout: number = 30000,
    cwd?: string,
    signal?: AbortSignal,
    options?: { refuseUnconfinedEscalation?: boolean },
  ): AsyncGenerator<string, ToolResult, undefined> {
    if (typeof command === 'string' && isBareChangeDirectory(sessionCommand(command))) return this.execute(command, timeout, cwd, signal, options);
    return yield* executeStreamingImpl(command, timeout, {
      getCurrentDirectory: () => cwd ?? this.currentDirectory,
      getSandboxManager: () => this.sandboxManager,
      getRunningProcesses: () => this.runningProcesses,
      refuseUnconfinedEscalation: options?.refuseUnconfinedEscalation === true,
      // With lm-resizer enabled the whole output must reach it (head+tail of
      // 256 KiB would drop the middle of a long log before any reduction).
      ...(isLmResizerEnabled() ? { maxOutputBytes: resolveLmResizerMaxInputChars() } : {}),
    }, signal);
  }

  /**
   * Execute a command using spawn with process group isolation (safer than exec)
   * Inspired by mistral-vibe's robust process handling
   */
  private executeWithSpawn(
    command: string,
    options: { timeout: number; cwd: string; signal?: AbortSignal; visibleFiles?: string[] }
  ): Promise<{ stdout: string; stderr: string; exitCode: number; captured?: string }> {
    return new Promise((resolve) => {
      const stdout = new BoundedOutput();
      const stderr = new BoundedOutput();
      const capture = new ShellOutputCapture(options.cwd);
      let timedOut = false;
      let aborted = false;

      const isWindows = process.platform === 'win32';

      // Start with filtered environment, then apply user-configurable ShellEnvPolicy
      const filteredEnv = getFilteredEnv();
      const policyEnv = getShellEnvPolicy().buildEnv(filteredEnv);

      // Controlled environment variables for deterministic output
      const controlledEnv: NodeJS.ProcessEnv = {
        ...policyEnv,
        ...CONTROLLED_SUBPROCESS_ENV,
      };

      const spawnOptions: SpawnOptions = {
        // An explicit executable + prefix avoids a second shell interpretation.
        shell: false,
        cwd: options.cwd,
        env: controlledEnv,
        // Process group isolation on Unix (allows killing entire process tree)
        detached: !isWindows,
        // Don't inherit stdin - commands should be non-interactive
        stdio: ['ignore', 'pipe', 'pipe'],
      };

      const shellConfiguration = getShellConfiguration();
      const confined = confineSpawn({
        file: shellConfiguration.executable,
        args: [...shellConfiguration.argsPrefix, command],
        cwd: options.cwd,
        env: controlledEnv,
        visibleFiles: options.visibleFiles,
      });
      if (!confined.ok) {
        resolve({ stdout: '', stderr: confined.error, exitCode: 1 });
        return;
      }
      const proc = spawnTimed(confined.file, confined.args, {
        ...spawnOptions,
        env: confined.env,
      });
      this.runningProcesses.add(proc);

      let settled = false;
      const finish = async (code: number, error?: string): Promise<void> => {
        if (settled) return;
        settled = true;
        this.runningProcesses.delete(proc);
        capture.close();
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (timedOut || aborted) await stopTimedOutChild(proc, true, 'SIGTERM', 250);
        resolve({
          captured: capture.truncated ? capture.text() : undefined,
          stdout: stdout.text().trim(),
          stderr: error ?? stderr.text().trim(),
          exitCode: code,
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        finish(124, 'Command timed out');
      }, options.timeout);
      const onAbort = (): void => {
        aborted = true;
        finish(130, 'Command aborted by user');
      };
      proc.stdout?.on('data', (data: Buffer) => { stdout.append(data); capture.append(data); });
      proc.stderr?.on('data', (data: Buffer) => { stderr.append(data); capture.append(data); });
      proc.on('close', code => finish(code ?? 1));
      proc.on('error', error => finish(1, error.message));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    });
  }

  /**
   * Execute a shell command
   *
   * Validates command safety, requests user confirmation, and executes
   * via spawn with process isolation. Failed commands trigger self-healing
   * attempts if enabled.
   *
   * Special handling for `cd` commands to update working directory state.
   *
   * @param command - Shell command to execute
   * @param timeout - Maximum execution time in ms (default: 30000)
   * @returns Command output or error message; test output is parsed and structured
   *
   * @example
   * // Simple command
   * await bash.execute('ls -la');
   *
   * // With custom timeout (2 minutes)
   * await bash.execute('npm install', 120000);
   */
  /**
   * @param cwd Working-directory override — the tool-execution context's cwd
   *   (an embedded engine's session workingDirectory). Without it, commands
   *   run in `currentDirectory` (= host process cwd), which is right for the
   *   CLI but wrong for embedded sessions: a Cowork deck export wrote its
   *   .pptx into cowork/ instead of the session dir.
  */
  async execute(
    command: string,
    timeout: number = 30000,
    cwd?: string,
    signal?: AbortSignal,
    options?: { refuseUnconfinedEscalation?: boolean },
  ): Promise<ToolResult> {
    return this.executeInternal(command, timeout, cwd, true, signal, options);
  }

  private async executeInternal(
    command: string,
    timeout: number,
    cwd: string | undefined,
    allowSelfHealing: boolean,
    signal: AbortSignal | undefined = currentTurnSignal(),
    options?: { refuseUnconfinedEscalation?: boolean },
  ): Promise<ToolResult> {
    try {
      if (signal?.aborted) {
        return { success: false, error: 'Command aborted by user' };
      }
      const effectiveCwd = cwd ?? this.currentDirectory;
      const refusal = await trackedSecretShellRefusal(effectiveCwd);
      if (refusal) return { success: false, error: refusal };
      this.sessionWorkspaceRoot ??= effectiveCwd;
      // Validate input with schema (enhanced validation)
      const schemaValidation = validateWithSchema(
        bashToolSchemas.execute,
        { command, timeout },
        'execute'
      );

      if (!schemaValidation.valid) {
        return {
          success: false,
          error: `Invalid input: ${schemaValidation.error}`,
        };
      }

      const validation = checkCommand(command, effectiveCwd, this.sandboxManager);
      command = validation.command;
      if (!validation.valid && !validation.unknown) {
        return { success: false, error: `Command blocked: ${validation.reason}` };
      }

      // `cd` changes the tool/session working directory rather than executing
      // a child process. Keep it out of the shell sandbox, which cannot persist
      // a directory change back to the parent process.
      if (validation.valid && isBareChangeDirectory(command, validation.parsed)) {
        const directoryDecision = getPermissionModeManager().checkPermission(command, 'bash');
        if (!directoryDecision.allowed) {
          return { success: false, error: `Permission denied: ${directoryDecision.reason}` };
        }
        try {
          const directory = resolveSessionDirectory(command, effectiveCwd, this.sessionWorkspaceRoot, validation.parsed);
          if (!directory.inside) {
            const refused = refusedUnconfinedEscalationResult('ask', true,
              'Cannot change directory outside the confined workspace', options?.refuseUnconfinedEscalation);
            if (refused) return refused;
            const rootBefore = this.sessionWorkspaceRoot;
            const cwdBefore = this.currentDirectory;
            const approval = await this.confirmationService.requestConfirmation({
              operation: 'Change session directory outside workspace', filename: command,
              forcePrompt: true, policyRequiresApproval: true, localTerminalOnly: true,
              content: `Change workspace from ${this.sessionWorkspaceRoot} to ${directory.target}`,
              detail: { cwd: effectiveCwd },
            }, 'bash');
            if (!approval.confirmed) return { success: false, error: approval.feedback || 'Directory change requires approval' };
            const checked = resolveSessionDirectory(command, effectiveCwd, rootBefore, validation.parsed);
            if (signal?.aborted || this.sessionWorkspaceRoot !== rootBefore || this.currentDirectory !== cwdBefore || checked.target !== directory.target) {
              return { success: false, error: 'Directory changed during approval' };
            }
            this.sessionWorkspaceRoot = directory.target;
          }
          this.currentDirectory = directory.target;
          return {
            success: true,
            output: `Changed directory to: ${this.currentDirectory}`,
          };
        } catch (error: unknown) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          return {
            success: false,
            error: `Cannot change directory: ${errorMessage}`,
          };
        }
      }

      // RTK is a command transformer. Freeze its output before policy,
      // approval and sandboxing so the command the user sees is exactly the
      // command that will execute.
      const { command: executionCommand, parsed } = validation.unknown ? validation : await checkedRewrite(validation, effectiveCwd, this.sandboxManager);
      if (signal?.aborted) {
        return { success: false, error: 'Command aborted by user' };
      }
      const policy = await evaluateShellExecution(executionCommand, effectiveCwd, parsed);
      if (policy.action === 'deny') {
        return refusedAction({ outcome: 'deny', source: 'shell-policy', scope: policy.approvalKey,
          reason: `Command blocked by execution policy: ${policy.reason}` });
      }

      const final = await refusalBeforeQuestion(policy, validation.unknown, executionCommand, effectiveCwd);
      if (final?.gate === 'sandbox-availability') return sandboxPreparationRefusal(executionCommand, final.reason);
      if (final) return { success: false, error: final.reason };
      const unapproved = validation.unknown || policy.reviewOnly
        ? await reviewUnknown(executionCommand, effectiveCwd, reviewMotives(validation.reason, policy.sensitiveCommand),
          validation.reason ?? policy.reason, options?.refuseUnconfinedEscalation) : undefined;
      if (unapproved) return { success: false, error: unapproved };

      // Scripts shipped by an imported skill are inert and never auto-approved.
      const importedScripts = await confirmImportedSkillScripts(executionCommand, effectiveCwd);
      if (importedScripts && !importedScripts.confirmed) {
        return { success: false, error: importedScripts.error ?? 'Imported skill script not approved' };
      }
      // The approval (or allowlist entry) is bound to the file content: re-hash right before running.
      const pinChanged = (): ToolResult | null => {
        const changed = importedScripts?.verifyUnchanged() ?? null;
        return changed ? { success: false, error: changed } : null;
      };

      let requiresDirectApproval = policy.action === 'ask' && !policy.reviewOnly;
      let escalationReason = policy.reason;
      let sandboxUnavailable = false;

      if (policy.action === 'sandbox' || policy.reviewOnly) {
        const sandboxRefusal = await trackedSecretShellRefusal(effectiveCwd);
        if (sandboxRefusal) return { success: false, error: sandboxRefusal };
        if (policy.sensitiveCommand) {
          const sensitive = await confirmSensitiveSandbox(executionCommand, effectiveCwd, policy.approvalKey);
          if (!sensitive.confirmed) {
            return {
              success: false,
              error: sensitive.feedback || 'Command execution cancelled by user',
              actionDecision: sensitive.actionDecision,
            };
          }
        }
        const changedBeforeSandbox = pinChanged();
        if (changedBeforeSandbox) return changedBeforeSandbox;
        if (signal?.aborted) return { success: false, error: 'Command aborted by user' };
        checkpointDestructiveTargets(executionCommand, effectiveCwd);
        const sandboxed = await executeInWorkspaceSandbox(
          executionCommand,
          effectiveCwd,
          timeout,
          signal,
          importedScripts?.files,
        );
        if (signal?.aborted) {
          return { success: false, error: 'Command aborted by user' };
        }
        if (sandboxed.available && sandboxed.result) {
          if (sandboxed.result.timedOut) {
            return {
              success: false,
              error: `Command timed out after ${timeout}ms\n[sandbox:${sandboxed.result.backend}]`,
              ...(sandboxed.result.stdout || sandboxed.result.stderr ? { output: captureShellOutput(effectiveCwd, sandboxed.result.stdout, sandboxed.result.stderr) } : {}),
            };
          }
          if (sandboxed.result.exitCode === 0) {
            return this.formatProcessResult(
              sandboxed.result.stdout,
              sandboxed.result.stderr,
              sandboxed.result.exitCode,
              `sandbox:${sandboxed.result.backend}`,
              effectiveCwd,
              executionCommand,
            );
          }
          if (!isSandboxBoundaryFailure(sandboxed.result, executionCommand, effectiveCwd)) {
            return this.formatProcessResult(
              sandboxed.result.stdout,
              sandboxed.result.stderr,
              sandboxed.result.exitCode,
              `sandbox:${sandboxed.result.backend}`,
              effectiveCwd,
              executionCommand,
            );
          }
          return { success: false, error: describeSandboxAttempt(sandboxed.result, executionCommand, undefined, effectiveCwd) };
        }
        if (sandboxed.available || sandboxed.unavailableBackend !== true) {
          return sandboxPreparationRefusal(executionCommand, sandboxed.reason);
        }
        requiresDirectApproval = true;
        escalationReason = sandboxed.reason || 'Workspace sandbox unavailable';
        sandboxUnavailable = true;
      }

      if (requiresDirectApproval) {
        const refused = refusedUnconfinedEscalationResult(
          policy.action,
          true,
          escalationReason,
          options?.refuseUnconfinedEscalation === true,
        );
        if (refused) return { ...refused, error: describeSandboxAttempt(undefined, executionCommand, escalationReason, effectiveCwd) + refused.error };

        const confirmationResult = await this.confirmationService.requestConfirmation(
          {
            operation: 'Run command outside the workspace sandbox',
            filename: executionCommand,
            showVSCodeOpen: false,
            content:
              (executionCommand === command
                ? `Command: ${executionCommand}\n`
                : `Original command: ${command}\nTransformed command: ${executionCommand}\n`) +
              `Working directory: ${effectiveCwd}\n` +
              formatBoundaryTrailer(escalationReason),
            approvalKey: policy.approvalKey,
            riskLevel: 'high',
            forcePrompt: true,
            detail: { cwd: effectiveCwd, sandboxEscalation: sandboxUnavailable ? 'unavailable' : 'other' },
          },
          'bash',
        );

        if (!confirmationResult.confirmed) {
          return {
            success: false,
            error: describeSandboxAttempt(undefined, executionCommand, escalationReason, effectiveCwd) + (confirmationResult.feedback || 'Command execution cancelled by user'),
            actionDecision: confirmationResult.actionDecision,
          };
        }
      }

      const hostRefusal = await trackedSecretShellRefusal(effectiveCwd);
      if (hostRefusal) return { success: false, error: hostRefusal };
      if (!executableIdentitiesStillMatch(policy, effectiveCwd)) {
        return {
          success: false,
          error: 'Executable identity changed after policy evaluation; retry the command for a fresh decision.',
        };
      }

      const changedBeforeSpawn = pinChanged();
      if (changedBeforeSpawn) return changedBeforeSpawn;
      // Last exit before the process exists: an approval may outlast the turn.
      if (signal?.aborted) return { success: false, error: 'Command aborted by user' };

      // Checkpoint files targeted by destructive commands (rm, mv, etc.)
      // A sandbox attempt may already have modified files; keep its pre-state.
      if (policy.action !== 'sandbox' && !policy.reviewOnly) checkpointDestructiveTargets(executionCommand, effectiveCwd);

      // Execute using spawn (safer than exec)
      const result = await this.executeWithSpawn(executionCommand, {
        timeout,
        cwd: effectiveCwd,
        visibleFiles: importedScripts?.files,
        ...(signal ? { signal } : {}),
      });

      if (result.exitCode !== 0) {
        const errorMessage = result.captured || result.stderr || `Command exited with code ${result.exitCode}`;

        if (signal?.aborted || result.exitCode === 130) {
          return { success: false, error: 'Command aborted by user', output: result.captured || result.stdout };
        }

        // Attempt self-healing if enabled
        if (this.selfHealingEnabled && allowSelfHealing) {
          const healingResult = await this.selfHealingEngine.attemptHealing(
            executionCommand,
            errorMessage,
            async (fixCmd: string) => {
              // A model-proposed repair is a new command, not a continuation
              // of the approved one. Route it through validation, RTK freeze,
              // policy, sandbox and exact approval again; only disable nested
              // healing to keep the retry budget bounded.
              return this.executeInternal(fixCmd, timeout * 2, effectiveCwd, false, signal, options);
            }
          );

          if (healingResult.success && healingResult.finalResult) {
            return {
              success: true,
              output: `🔧 Self-healed after ${healingResult.attempts.length} attempt(s)\n` +
                      `Fix applied: ${healingResult.fixedCommand}\n\n` +
                      (healingResult.finalResult.output || 'Success'),
            };
          }

          // If healing failed, return original error with healing info
          if (healingResult.attempts.length > 0) {
            return {
              success: false,
              error: `${errorMessage}\n\n🔧 Self-healing attempted ${healingResult.attempts.length} fix(es) but failed.`,
            };
          }
        }

        return {
          success: false,
          error: errorMessage,
        };
      }

      const output = result.captured ?? captureShellOutput(effectiveCwd, result.stdout, result.stderr);
      const trimmedOutput = output.trim() || 'Command executed successfully (no output)';

      // Check if this looks like test output and enrich it
      if (!trimmedOutput.includes('[Full output') && isLikelyTestOutput(trimmedOutput)) {
        const parsed = parseTestOutput(trimmedOutput);
        if (parsed.isTestOutput && parsed.data) {
          // Return structured test data as JSON for the renderer
          return {
            success: true,
            output: JSON.stringify(parsed.data),
            data: { type: 'test-results', framework: parsed.data.framework },
          };
        }
      }

      return {
        success: true,
        output: trimmedOutput,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        success: false,
        error: `Command failed: ${errorMessage}`,
      };
    }
  }

  /** Format buffered sandbox output consistently with the direct spawn path. */
  private formatProcessResult(
    stdout: string,
    stderr: string,
    exitCode: number,
    source: string,
    cwd: string = this.currentDirectory,
    command?: string,
  ): ToolResult {
    const captured = captureShellOutput(cwd, stdout, stderr);
    if (exitCode !== 0) {
      return {
        success: false,
        error: formatFailedProcessOutput(stdout, stderr, exitCode, source, process.env, captured, command, cwd),
      };
    }

    const combined = captured;
    const output = combined.trim() || 'Command executed successfully (no output)';
    if (!output.includes('[Full output') && isLikelyTestOutput(output)) {
      const parsed = parseTestOutput(output);
      if (parsed.isTestOutput && parsed.data) {
        return {
          success: true,
          output: JSON.stringify(parsed.data),
          data: { type: 'test-results', framework: parsed.data.framework },
        };
      }
    }
    return { success: true, output };
  }

  /**
   * Shell-free exec — Codex-inspired direct process execution.
   *
   * Executes a pre-parsed command token array via spawn with `shell: false`,
   * bypassing shell interpretation entirely. Prevents shell injection when the
   * caller has already validated / split the argument vector.
   *
   * Use this when the command has been parsed by bash-parser and you want to
   * avoid double-interpretation through sh/bash.
   *
   * @param argv    - [command, ...args] token array (must have at least 1 element)
   * @param timeout - Max execution time in ms (default: 30000)
   * @param cwd     - Working directory (default: currentDirectory)
   */
  async shellFreeExec(
    argv: string[],
    timeout: number = 30000,
    cwd?: string
  ): Promise<ToolResult> {
    if (!argv || argv.length === 0) {
      return { success: false, error: 'shellFreeExec: argv must be non-empty' };
    }

    const [cmd, ...args] = argv;
    if (cmd === undefined) {
      return { success: false, error: 'shellFreeExec: argv must be non-empty' };
    }
    const workDir = cwd ?? this.currentDirectory;
    const refusal = await trackedSecretShellRefusal(workDir);
    if (refusal) return { success: false, error: refusal };
    const importedScripts = await confirmImportedSkillScripts([cmd, ...args].map(word => this.escapeShellArg(word)).join(' '), workDir);
    if (importedScripts && !importedScripts.confirmed) {
      return { success: false, error: importedScripts.error ?? 'Imported skill script not approved' };
    }
    // Never reinterpret argv through a shell. Only a genuinely missing native
    // backend can lead to a separate, exact host decision.
    // Only OSSandbox applies per-file read-only mounts and checks hard links.
    // Its Linux 'landlock' backend runs Bubblewrap with an extra seccomp filter,
    // unlike the standalone Landlock wrapper, which grants the whole tree.
    const protectData = protectedUserDataPaths().length > 0;
    const nativeWrapper = isNativeSandboxEnabled() && !protectData;
    let sandbox: Awaited<ReturnType<typeof createSandboxForMode>> | undefined;
    try {
      sandbox = await createSandboxForMode('workspace-write', workDir);
      if (protectData && isNativeSandboxEnabled()) {
        const requested = requestedNativeSandboxBackend();
        const backend = sandbox.getBackend();
        if (requested === 'landlock'
          || (requested === 'seatbelt' && backend !== 'seatbelt')
          || (requested === 'bwrap' && backend !== 'bubblewrap' && backend !== 'landlock')) {
          return { success: false, error: USER_DATA_REFUSAL };
        }
      }
      if (!nativeWrapper && !(await sandbox.isAvailable())) {
        if (protectData) return { success: false, error: USER_DATA_REFUSAL };
        const reason = 'No native workspace sandbox is available for direct arguments';
        const refused = refusedUnconfinedEscalationResult('sandbox', true, reason);
        if (refused) return refused;
        const words = JSON.stringify([cmd, ...args]);
        const warning = hasImportedSkills() ? 'This host command can access imported skill files, including documents.\n' : '';
        const approval = await this.confirmationService.requestConfirmation({
          operation: 'Run command outside the workspace sandbox', filename: words,
          content: `${warning}Arguments: ${words}\nWorking directory: ${workDir}\n${formatBoundaryTrailer(reason)}`,
          detail: { cwd: workDir, sandboxEscalation: 'unavailable' },
          riskLevel: 'high', forcePrompt: true,
        }, 'bash');
        if (!approval.confirmed) return { success: false, error: approval.feedback || 'Command execution cancelled by user' };
        sandbox = undefined;
      }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
    const hostRefusal = await trackedSecretShellRefusal(workDir);
    if (hostRefusal) return { success: false, error: hostRefusal };
    const changedBeforeExec = importedScripts?.verifyUnchanged() ?? null;
    if (changedBeforeExec) return { success: false, error: changedBeforeExec };
    const policyEnv = this.argvEnvironment();
    if (sandbox && !nativeWrapper) {
      sandbox.updateConfig({
        timeout, allowUnsandboxed: false, visibleFiles: importedScripts?.files ?? [], env: policyEnv,
      });
      const result = await sandbox.exec(cmd, args);
      if (result.timedOut) return { success: false, error: 'Command timed out' };
      if (!result.sandboxed) return { success: false, error: result.stderr || 'Workspace sandbox refused isolation' };
      return result.exitCode === 0
        ? { success: true, output: result.stdout.slice(0, 1024 * 1024).trim() || 'Done' }
        : { success: false, error: result.stderr.slice(0, 1024 * 1024).trim() || `Exit code ${result.exitCode}` };
    }

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const confined = confineSpawn({
        file: cmd,
        args,
        cwd: workDir,
        env: policyEnv,
        visibleFiles: importedScripts?.files,
      });
      if (!confined.ok) {
        resolve({ success: false, error: confined.error });
        return;
      }

      if (nativeWrapper && confined.backend === 'none') {
        resolve({ success: false, error: 'Native sandbox refused isolation' });
        return;
      }

      const proc = spawnTimed(confined.file, confined.args, {
        shell: false,
        cwd: workDir,
        env: confined.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const timer = setTimeout(async () => {
        timedOut = true;
        await stopTimedOutChild(proc);
        resolve({ success: false, error: 'Command timed out' });
      }, timeout);

      const maxBuf = 1024 * 1024;
      proc.stdout?.on('data', (d: Buffer) => {
        if (stdout.length < maxBuf) stdout += d.toString();
      });
      proc.stderr?.on('data', (d: Buffer) => {
        if (stderr.length < maxBuf) stderr += d.toString();
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) return;
        if (code === 0) {
          resolve({ success: true, output: stdout.trim() || 'Done' });
        } else {
          resolve({ success: false, error: stderr.trim() || `Exit code ${code}` });
        }
      });

      proc.on('error', (err) => {
        if (timedOut) return;
        clearTimeout(timer);
        resolve({ success: false, error: err.message });
      });
    });
  }

  /**
   * Enable or disable self-healing
   */
  setSelfHealing(enabled: boolean): void {
    this.selfHealingEnabled = enabled;
  }

  /**
   * Check if self-healing is enabled
   */
  isSelfHealingEnabled(): boolean {
    return this.selfHealingEnabled;
  }

  /**
   * Get self-healing engine for configuration
   */
  getSelfHealingEngine(): SelfHealingEngine {
    return this.selfHealingEngine;
  }

  getCurrentDirectory(): string {
    return this.currentDirectory;
  }

  /** Racine posée au premier ordre de la session. Distincte du répertoire courant. */
  getSessionWorkspaceRoot(): string {
    return this.sessionWorkspaceRoot ?? this.currentDirectory;
  }

  /** Essai à blanc avec la racine de cette session, pas seulement le répertoire courant. */
  explainCommand(command: string) {
    return import('./dry-run.js').then(({ explainShellCommand }) =>
      explainShellCommand(command, this.getCurrentDirectory(), this.getSessionWorkspaceRoot()));
  }

  /**
   * Escape shell argument to prevent command injection
   */
  private escapeShellArg(arg: string): string {
    // Use single quotes and escape any single quotes in the string
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }

  /**
   * List files in a directory (`ls -la`, or its PowerShell equivalent).
   *
   * The command is built for the shell that actually runs it: a POSIX `ls -la`
   * always fails on a PowerShell host.
   *
   * @param directory - Directory path to list (default: current directory)
   * @returns Formatted directory listing or error
   */
  async listFiles(directory: string = '.'): Promise<ToolResult> {
    // Validate input with schema
    const validation = validateWithSchema(
      bashToolSchemas.listFiles,
      { directory },
      'listFiles'
    );

    if (!validation.valid) {
      return {
        success: false,
        error: `Invalid input: ${validation.error}`,
      };
    }

    return this.execute(shellListFilesCommand(directory, getShellConfiguration()));
  }

  /**
   * Find files matching a pattern (wrapper for `find -name -type f`)
   *
   * @param pattern - Glob pattern to match (e.g., "*.ts", "package.json")
   * @param directory - Directory to search in (default: current directory)
   * @returns List of matching file paths or error
   */
  async findFiles(pattern: string, directory: string = '.'): Promise<ToolResult> {
    // Validate input with schema
    const validation = validateWithSchema(
      bashToolSchemas.findFiles,
      { pattern, directory },
      'findFiles'
    );

    if (!validation.valid) {
      return {
        success: false,
        error: `Invalid input: ${validation.error}`,
      };
    }

    const safeDir = sanitizeForShell(directory);
    const safePattern = sanitizeForShell(pattern);
    return this.execute(`find ${safeDir} -name ${safePattern} -type f`);
  }

  private argvEnvironment(): Record<string, string> {
    return Object.fromEntries(Object.entries({
      ...getShellEnvPolicy().buildEnv(getFilteredEnv()),
      ...CONTROLLED_SUBPROCESS_ENV,
    }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  }

  /**
   * Search for a pattern in files using ripgrep
   *
   * Uses @vscode/ripgrep for ultra-fast searching. Results are limited
   * to 100 matches for performance.
   *
   * @param pattern - Regex pattern to search for
   * @param files - File or directory to search in (default: current directory)
   * @returns Matching lines with file paths and line numbers, or error
   */
  async grep(pattern: string, files: string = '.'): Promise<ToolResult> {
    // Validate input with schema
    const validation = validateWithSchema(
      bashToolSchemas.grep,
      { pattern, files },
      'grep'
    );

    if (!validation.valid) {
      return {
        success: false,
        error: `Invalid input: ${validation.error}`,
      };
    }

    const workDir = this.currentDirectory;
    const refusal = await trackedSecretShellRefusal(workDir);
    if (refusal) return { success: false, error: refusal };
    try {
      // Explicit operands override rg globs. Check the spelling and the real
      // target, then pass the checked path (including after a session cd).
      const workspace = this.getSessionWorkspaceRoot();
      const resolved = path.resolve(workDir, files);
      const outside = { success: false, error: 'Cannot search outside the session workspace' };
      if (!rootForms(workspace).some(root => isPathInside(resolved, root))) return outside;
      const workspaceRoot = realPathOf(workspace);
      const roots = importedSkillRoots();
      const profile = sandboxProfilePath();
      if (profile && isPathInside(profile, workspaceRoot)) roots.push(profile);
      const protectedPath = { success: false, error: 'Cannot search a protected path' };
      if (classifySecretPath(resolved, workDir).secret || roots.some(root => isPathInside(resolved, root))) return protectedPath;
      const target = realPathOf(resolved);
      if (!isPathInside(target, workspaceRoot)) return outside;
      if (classifySecretPath(target, workDir).secret || roots.some(root => isPathInside(target, root))) return protectedPath;

      // Prune directories before Seatbelt denies traversal. rg anchors globs
      // at its cwd, even when the operand names a subdirectory.
      // A parent or sibling of the session cwd may be outside its Git root.
      // Anchor both the read-only mount and rg globs above the search target.
      const current = realPathOf(workDir);
      const cwd = isPathInside(target, current) ? current : workspaceRoot;
      if (cwd !== current) {
        const workspaceRefusal = await trackedSecretShellRefusal(cwd);
        if (workspaceRefusal) return { success: false, error: workspaceRefusal };
      }
      const exclude = roots.filter(root => isPathInside(root, target)).map(root => {
        const relative = path.relative(cwd, root).split(path.sep).join('/');
        return '!/' + relative.replace(/[\\*?[\]{}]/g, '\\$&');
      });
      const binaries = rootForms(getRipgrepPath());
      const search = async () => {
        const sandbox = await createSandboxForMode('read-only', cwd, binaries);
        sandbox.updateConfig({ allowUnsandboxed: false, env: this.argvEnvironment() });
        return sandbox.exec(binaries.at(-1)!, [
          '--no-config', '--no-heading', '--line-number', '--color', 'never', '--max-count', '100',
          '--glob-case-insensitive',
          ...[...SECRET_SEARCH_EXCLUDE_GLOBS, ...exclude].flatMap(glob => ['--glob', glob]),
          '--', pattern, path.relative(cwd, target) || '.',
        ]);
      };
      // A masked file removed during the setup stops bwrap before rg starts.
      let result = await search();
      for (let attempt = 1; attempt < SANDBOX_SETUP_ATTEMPTS && result.exitCode !== 0 && isBwrapMountFailure(result.stderr); attempt++) {
        result = await search();
      }
      if (!result.sandboxed || result.timedOut) {
        return { success: false, error: result.stderr || 'Sandboxed search failed' };
      }
      const output = result.stdout.slice(0, 5_000_000);
      // A live project changes while it is searched: a directory removed between
      // its listing and its reading makes rg exit with 2 although the rest was
      // searched. Only that case is tolerated, and never for the operand itself.
      const onlyVanished = result.exitCode === 2 && !!result.stderr.trim()
        && result.stderr.trim().split('\n').every(line => {
          const missing = /^rg: (.+?): .*\(os error 2\)$/.exec(line.trim())?.[1];
          return missing !== undefined && path.resolve(cwd, missing) !== target
            && isPathInside(path.resolve(cwd, missing), target);
        });
      if (result.exitCode === 0 || (result.exitCode === 1 && !result.stderr) || onlyVanished) {
        return { success: true, output: output || 'No matches found' };
      }
      return { success: false, error: result.stderr.slice(0, 100_000) || `ripgrep exited with code ${result.exitCode}`, output };
    } catch (error) {
      return { success: false, error: `ripgrep error: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
}
