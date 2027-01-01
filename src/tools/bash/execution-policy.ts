import { approvalDirectory, realPathOf } from '../../security/protected-project-paths.js';
import { importedHostRefusal } from '../../security/imported-skill-host.js';
import { shellKind } from '../../security/bash-parser.js';
import { analyzeShellCommand } from '../../security/command-analysis.js';
import { getShellConfiguration } from '../../utils/shell-configuration.js';
/**
 * Runtime bridge between ExecPolicy and the native workspace sandbox.
 *
 * The policy used to be a dashboard-only feature.  BashTool and its streaming
 * path now call this bridge so the same parsed decision is enforced at the
 * moment a command runs.
 */

import { initializeExecPolicy, type ExecPolicy, type ShellPolicyEvaluation } from '../../sandbox/execpolicy.js';
import {
  createSandboxConfigForMode,
  createSandboxForMode,
  detectCapabilities,
  sandboxCapabilityProbeInstalled,
  type OSSandboxResult,
} from '../../sandbox/os-sandbox.js';
import { DockerSandbox } from '../../sandbox/docker-sandbox.js';
import {
  createSshSandbox,
  resolveExplicitSshSandboxRequest,
} from '../../sandbox/ssh-sandbox.js';
import { getShellEnvPolicy } from '../../security/shell-env-policy.js';
import { checkDeclarativePermission } from '../../security/declarative-rules.js';
import { getPermissionModeManager } from '../../security/permission-modes.js';
import { getTurnOrigin } from '../../security/turn-origin.js';
import { PolicyEngine, SECRET_OR_DEPLOYMENT_APPROVAL_REASON } from '../../security/policy-engine.js';
import { ConfirmationService } from '../../utils/confirmation-service.js';
import { getFilteredEnv } from './command-validator.js';
import { CONTROLLED_SUBPROCESS_ENV } from './env-overrides.js';
import { executableCandidates } from '../../utils/command-exists.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DockerReadOnlyMount } from '../../sandbox/docker-sandbox.js';
import { resolveWorkspaceReadOnlyRoots } from '../../security/native-sandbox.js';

import { hasProtectedUserData, USER_DATA_REFUSAL } from '../../security/user-data-scope.js';
import { isPlainReader, plainSegments } from '../../security/plain-command.js';

const LOCAL_WORKSPACE_SANDBOX_IMAGE = 'codebuddy-workspace-sandbox:1';

function resolveReadOnlyNodeModulesMount(cwd: string): DockerReadOnlyMount[] {
  const nodeModulesPath = path.join(cwd, 'node_modules');
  try {
    if (!fs.lstatSync(nodeModulesPath).isSymbolicLink()) return [];
    const source = fs.realpathSync(nodeModulesPath);
    if (path.basename(source) !== 'node_modules' || !fs.statSync(source).isDirectory()) return [];
    return [{ source, target: source }];
  } catch {
    return [];
  }
}

const SHELL_BUILTINS = new Set([
  'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen',
  'complete', 'continue', 'declare', 'dirs', 'disown', 'echo', 'enable', 'eval',
  'exec', 'exit', 'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help',
  'history', 'jobs', 'kill', 'let', 'local', 'logout', 'mapfile', 'popd', 'printf',
  'pushd', 'pwd', 'read', 'readarray', 'readonly', 'return', 'set', 'shift',
  'shopt', 'source', 'suspend', 'test', 'times', 'trap', 'true', 'type', 'typeset',
  'ulimit', 'umask', 'unalias', 'unset', 'wait',
]);

export interface ExecutableIdentity {
  token: string;
  kind: 'file' | 'builtin' | 'unresolved';
  resolvedPath?: string;
  device?: number;
  inode?: number;
  size?: number;
  modifiedMs?: number;
  mode?: number;
}

export interface RuntimeShellPolicyEvaluation extends ShellPolicyEvaluation {
  executableIdentities: ExecutableIdentity[];
  /** Secret or deployment wording. The command stays sandboxed, but only after a fresh prompt. */
  sensitiveCommand?: boolean;
}

export const SENSITIVE_SANDBOX_OPERATION = 'Run a command that names secrets or deployment';

export async function confirmSensitiveSandbox(
  command: string,
  cwd: string,
  approvalKey: string,
) {
  return ConfirmationService.getInstance().requestConfirmation({
    operation: SENSITIVE_SANDBOX_OPERATION,
    filename: command,
    showVSCodeOpen: false,
    content:
      `Command: ${command}\nWorking directory: ${cwd}\n` +
      'The command stays inside the workspace sandbox. Approval is required because it names a secret or a deployment setting.',
    approvalKey,
    riskLevel: 'high',
    forcePrompt: true,
    detail: { cwd },
  }, 'bash');
}

function runtimeEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      ...getShellEnvPolicy().buildEnv(getFilteredEnv()),
      ...CONTROLLED_SUBPROCESS_ENV,
    }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

function resolveExecutableIdentity(
  token: string,
  cwd: string,
  env: Record<string, string>,
): ExecutableIdentity {
  if (SHELL_BUILTINS.has(token)) {
    return { token, kind: 'builtin' };
  }
  for (const candidate of executableCandidates(token, cwd, env)) {
    try {
      const resolvedPath = realPathOf(candidate);
      const stat = fs.statSync(resolvedPath);
      if (!stat.isFile()) continue;
      return {
        token,
        kind: 'file',
        resolvedPath,
        device: stat.dev,
        inode: stat.ino,
        size: stat.size,
        modifiedMs: stat.mtimeMs,
        mode: stat.mode,
      };
    } catch {
      // Try the next PATH entry.
    }
  }
  return { token, kind: 'unresolved' };
}

function resolveExecutableIdentities(
  segments: string[][],
  cwd: string,
  env: Record<string, string>,
): ExecutableIdentity[] {
  return [
    resolveExecutableIdentity(getShellConfiguration().executable, cwd, env),
    ...segments
      .map((segment) => segment[0])
      .filter((token): token is string => Boolean(token))
      .map((token) => resolveExecutableIdentity(token, cwd, env)),
  ];
}

function buildRuntimeApprovalKey(
  baseKey: string,
  cwd: string,
  environmentRecord: Record<string, string>,
  executableIdentities: ExecutableIdentity[],
): string {
  const environment = Object.entries(environmentRecord)
    .sort(([left], [right]) => left.localeCompare(right));
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        baseKey,
        cwd: approvalDirectory(cwd),
        sandboxProfile: 'workspace-write-v1',
        network: 'restricted',
        environment,
        executableIdentities,
      })
    )
    .digest('hex');
  return `shell-runtime:${digest}`;
}

export interface SandboxedExecution {
  available: boolean;
  unavailableBackend?: boolean;
  result?: OSSandboxResult;
  reason?: string;
}

/**
 * True for scripts of `package.json` and plain reads, side by side, when the
 * bundled rule on package managers is the only reason to ask. That rule groups a
 * script with installation and publication, which need the network and the host.
 * Every other form, and a rule added by the operator, keeps its decision.
 */
function asksOnlyForPackageScript(policy: ExecPolicy, command: string, evaluation: ShellPolicyEvaluation): boolean {
  const isScript = ([manager = '', action = '']: readonly string[]): boolean =>
    ['npm', 'yarn', 'pnpm'].includes(manager) && ['run', 'run-script'].includes(action);
  const segments = plainSegments(command);
  // The parser must have seen the same commands.
  return segments?.length === evaluation.segmentEvaluations.length
    && segments.every((words) => isScript(words) || isPlainReader(words))
    && evaluation.segmentEvaluations.filter((segment) => segment.action === 'ask').every((segment) =>
      isScript([segment.command, ...segment.args]) && policy.isOnlyAskingRule('builtin-pkg-managers', segment));
}

export async function evaluateShellExecution(
  command: string,
  cwd: string,
  parsed = analyzeShellCommand(command, cwd, getShellConfiguration().executable),
): Promise<RuntimeShellPolicyEvaluation> {
  const policy = await initializeExecPolicy();
  const baseEvaluation = policy.evaluateShellCommand(command, cwd, getShellConfiguration().executable, parsed);
  const environment = runtimeEnvironment();
  const executableIdentities = resolveExecutableIdentities(
    baseEvaluation.parsedSegments,
    cwd,
    environment,
  );
  const evaluation: RuntimeShellPolicyEvaluation = {
    ...baseEvaluation,
    executableIdentities,
    approvalKey: buildRuntimeApprovalKey(
      baseEvaluation.approvalKey,
      cwd,
      environment,
      executableIdentities,
    ),
  };

  const permissionDecision = getPermissionModeManager().checkPermission(command, 'bash');
  if (!permissionDecision.allowed) {
    return {
      ...evaluation,
      action: 'deny',
      reason: permissionDecision.reason,
    };
  }

  const declarative = checkDeclarativePermission('Bash', { command }, cwd, parsed);
  if (declarative === 'deny') {
    return {
      ...evaluation,
      action: 'deny',
      reason: 'Blocked by declarative permission rule',
    };
  }

  const policyResult = PolicyEngine.getInstance().evaluate({
    capability: 'shell:safe',
    // Confinement satisfies generic risk; sensitive commands still ask inside the sandbox.
    risk: evaluation.action === 'allow' || evaluation.action === 'sandbox' ? 'low' : 'high',
    detail: { command, cwd },
  });
  const sensitiveCommand = policyResult.decision === 'needs_approval'
    && policyResult.reason === SECRET_OR_DEPLOYMENT_APPROVAL_REASON;
  const marked: RuntimeShellPolicyEvaluation = {
    ...evaluation,
    ...(sensitiveCommand
      ? { sensitiveCommand: true, reason: SECRET_OR_DEPLOYMENT_APPROVAL_REASON }
      : {}),
  };
  if (policyResult.decision === 'deny') {
    return { ...marked, action: 'deny', reason: policyResult.reason };
  }
  if (evaluation.action === 'allow' && policyResult.decision === 'needs_approval') {
    return { ...marked, action: 'ask', reason: policyResult.reason };
  }

  // A declarative allow removes the prompt but never removes confinement.
  if (declarative === 'allow' && evaluation.action === 'ask') {
    return {
      ...marked,
      action: 'sandbox',
      reason: 'Declarative allow accepted; workspace sandbox remains enforced',
    };
  }

  // While user data is protected, `ask` can only end in a refusal: the host would
  // run without the read-only mounts. A package script runs in the sandbox instead,
  // like `npm test`; the data stays read-only there and nothing goes to the host.
  if (evaluation.action === 'ask' && !marked.sensitiveCommand && getTurnOrigin() !== 'voice'
    && hasProtectedUserData() && asksOnlyForPackageScript(policy, command, evaluation)) {
    return {
      ...marked,
      action: 'sandbox',
      reason: 'Package script confined to the workspace sandbox while user data is protected',
    };
  }

  // A voice turn runs on speech that was only HEARD (television, a guest, the
  // robot's own voice) with nobody at a terminal. Under a cautious posture,
  // anything beyond a read — workspace mutations, scripting, unknown commands,
  // all classified `sandbox` — must be approved by a human, which a voice turn
  // cannot do alone: `ask` is refused when no one can answer. An explicit
  // dontAsk/bypassPermissions voice posture stays the user's own choice.
  if (evaluation.action === 'sandbox' && getTurnOrigin() === 'voice') {
    const posture = getPermissionModeManager().getMode();
    if (posture !== 'dontAsk' && posture !== 'bypassPermissions') {
      return {
        ...marked,
        action: 'ask',
        reason: 'Voice turn: commands beyond reads need human approval',
      };
    }
  }

  // `allow` means "no approval needed", not "escape confinement". This is
  // intentionally stricter than the legacy SafeBinaries path: even `cat` and
  // `git status` run with workspace-scoped reads, no network, and protected
  // agent/VCS metadata. Only a direct policy question or an unavailable
  // backend can lead to host approval. A sandbox refusal is final.
  if (evaluation.action === 'allow') {
    return {
      ...marked,
      action: 'sandbox',
      reason: 'Execution policy allowed the command; workspace sandbox remains enforced',
    };
  }
  return marked;
}

function dockerInterpreter(command: string) {
  const host = getShellConfiguration();
  if (host.shell === 'bash') return shellKind(host.executable) === 'posix' ? host : undefined;
  if (/^(?:git|node|npm|pnpm|yarn|rg|python3?|dotnet|cargo|go|tsc)(?: +[\w./:@-][\w./:@=~-]*)* *$/.test(command)) {
    return { shell: 'bash' as const, executable: '/bin/sh', argsPrefix: ['-c'] };
  }
  return undefined;
}

const incompatibleShell = 'Le bac Docker Linux ne prend pas en charge cet interpréteur ou cette commande PowerShell ou cmd, y compris les sondes natives de dossier. Un accord est requis pour utiliser l’hôte.';

const noBackend = 'No native or Docker workspace sandbox is available';

/** A policy refusal cannot be turned into permission to run on the host. */
export async function workspaceSandboxIssue(command?: string, cwd?: string): Promise<SandboxedExecution | null> {
  return sandboxIssueForBackend((await detectCapabilities()).recommended, command, cwd);
}

async function sandboxIssueForBackend(
  recommended: OSSandboxResult['backend'], command?: string, cwd?: string,
): Promise<SandboxedExecution | null> {
  const ssh = resolveExplicitSshSandboxRequest();
  const refusal = ssh && importedHostRefusal();
  if (refusal) return { available: false, reason: refusal.error };
  if (hasProtectedUserData() && (ssh || recommended === 'docker' || recommended === 'none')) {
    return { available: false, reason: USER_DATA_REFUSAL };
  }
  if (cwd && !ssh) {
    try { await createSandboxConfigForMode('workspace-write', cwd); }
    catch (error) { return { available: false, reason: error instanceof Error ? error.message : String(error) }; }
  }
  if (recommended === 'docker' && command && !ssh && !dockerInterpreter(command)) {
    return { available: false, unavailableBackend: true, reason: incompatibleShell };
  }
  if (recommended !== 'none' || (!sandboxCapabilityProbeInstalled() && ssh)) return null;
  return { available: false, unavailableBackend: true, reason: noBackend };
}

export async function workspaceSandboxUnavailableReason(command?: string, cwd?: string): Promise<string | null> {
  return (await workspaceSandboxIssue(command, cwd))?.reason ?? null;
}

/**
 * Best-effort TOCTOU guard for direct host execution. A true execve broker is
 * stronger, but re-statting every resolved executable immediately before
 * spawn prevents a session grant from surviving PATH/symlink/binary changes.
 */
export function executableIdentitiesStillMatch(
  evaluation: RuntimeShellPolicyEvaluation,
  cwd: string,
): boolean {
  const current = resolveExecutableIdentities(
    evaluation.parsedSegments,
    cwd,
    runtimeEnvironment(),
  );
  return JSON.stringify(current) === JSON.stringify(evaluation.executableIdentities);
}

/**
 * Run inside the Codex-style workspace-write profile.  This function never
 * falls back to direct execution. Only unavailableBackend permits the
 * caller to consider asking for explicit host approval.
 */
export async function executeInWorkspaceSandbox(
  command: string,
  cwd: string,
  timeout: number,
  signal?: AbortSignal,
  visibleFiles: string[] = [],
): Promise<SandboxedExecution> {
  // An installed probe that reports no backend must not fall through to the
  // host Docker daemon. With no probe, this block is skipped.
  if (sandboxCapabilityProbeInstalled()) {
    const forced = await detectCapabilities();
    if (forced.recommended === 'none') {
      return (await sandboxIssueForBackend(forced.recommended, command, cwd)) ?? { available: false, reason: noBackend };
    }
  }

  const sshRequest = resolveExplicitSshSandboxRequest();
  if (sshRequest) {
    const refusal = importedHostRefusal();
    if (refusal) return { available: false, reason: refusal.error };
    if (hasProtectedUserData()) return { available: false, reason: USER_DATA_REFUSAL };
    const ssh = createSshSandbox({
      catalog: sshRequest.catalog,
      defaultHost: sshRequest.host || undefined,
    });
    const result = await ssh.execute(command, {
      env: { CODEBUDDY_TOOL_SUBPROCESS: CONTROLLED_SUBPROCESS_ENV.CODEBUDDY_TOOL_SUBPROCESS! },
      timeout,
      ...(signal ? { signal } : {}),
    });
    await ssh.cleanup();
    return {
      available: true,
      result: {
        exitCode: result.exitCode,
        stdout: result.output,
        stderr: result.error || '',
        duration: result.durationMs,
        // Only the engine's own timer message counts: on a normal exit `error`
        // carries the command's stderr, which may legitimately say "timed out".
        timedOut: !result.success && (result.error?.startsWith('Command timed out after') ?? false),
        backend: 'ssh',
        sandboxed: true,
      },
    };
  }

  // Same controlled overrides as the direct spawn path and the Docker path
  // (CI=true, NO_COLOR=1, GIT_TERMINAL_PROMPT=0, …): the native sandbox used
  // to receive only the policy-filtered env, so a sandboxed `printenv NO_COLOR`
  // differed from a direct one.
  const env = runtimeEnvironment();
  let sandbox;
  try {
    sandbox = await createSandboxForMode('workspace-write', cwd);
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
  sandbox.updateConfig({
    timeout,
    allowUnsandboxed: false,
    env,
    visibleFiles,
    ...(signal ? { abortSignal: signal } : {}),
  });

  if (!(await sandbox.isAvailable()) || sandbox.getBackend() === 'docker') {
    if (hasProtectedUserData()) {
      return { available: false, reason: `${USER_DATA_REFUSAL} A native read-only mount backend is required for this coding turn.` };
    }
    const shell = dockerInterpreter(command);
    if (!shell) {
      // Match the preview: an absent backend cannot reject a shell dialect.
      const reason = sandbox.getBackend() === 'none' ? noBackend : incompatibleShell;
      return { available: false, unavailableBackend: true, reason };
    }
    const configuredImage = process.env.CODEBUDDY_SANDBOX_IMAGE?.trim();
    const [dockerAvailable, hasDedicatedImage] = await Promise.all([
      DockerSandbox.isAvailableCached(),
      configuredImage
        ? Promise.resolve(false)
        : DockerSandbox.hasLocalImageCached(LOCAL_WORKSPACE_SANDBOX_IMAGE),
    ]);
    const image =
      configuredImage ||
      (hasDedicatedImage
        ? LOCAL_WORKSPACE_SANDBOX_IMAGE
        : 'node:22-slim');
    const readOnlyDependencyMounts = resolveReadOnlyNodeModulesMount(cwd);
    const readOnlyRoots = resolveWorkspaceReadOnlyRoots(cwd);
    if (!Array.isArray(readOnlyRoots)) return { available: false, reason: readOnlyRoots.error };
    const docker = new DockerSandbox({
      image,
      shell,
      workspaceMount: cwd,
      preserveWorkspacePath: true,
      visibleFiles,
      networkEnabled: false,
      readOnly: true,
      memoryLimit: process.env.CODEBUDDY_SANDBOX_MEMORY || '8g',
      cpuLimit: process.env.CODEBUDDY_SANDBOX_CPUS || '4.0',
      environment: {
        ...CONTROLLED_SUBPROCESS_ENV,
        // Preserve the caller's home spelling so `~/<workspace>` resolves to
        // the same mounted path inside Docker. The host home itself is not
        // mounted: only `cwd` is, and protected paths are rejected before this
        // point by the command validator.
        HOME: os.homedir(),
        NPM_CONFIG_CACHE: '/tmp/codebuddy-npm-cache',
        XDG_CACHE_HOME: '/tmp/codebuddy-cache',
      },
      readOnlyMounts: [...readOnlyDependencyMounts, ...readOnlyRoots.map(source => ({ source, target: source }))],
      // Docker cannot create a mountpoint inside a read-only bind mount.
      tmpfsMounts: readOnlyDependencyMounts
        .filter(({ source }) => fs.lstatSync(path.join(source, '.vite-temp'), { throwIfNoEntry: false })?.isDirectory())
        .map(({ target }) => path.posix.join(target, '.vite-temp')),
      timeout,
    });
    if (!dockerAvailable) {
      return {
        available: false,
        reason: noBackend,
        unavailableBackend: true,
      };
    }
    const dockerResult = await docker.execute(command, signal ? { signal } : undefined);
    await docker.cleanup();
    return {
      available: true,
      result: {
        exitCode: dockerResult.exitCode,
        stdout: dockerResult.output,
        stderr: dockerResult.error || '',
        duration: dockerResult.durationMs,
        timedOut:
          !dockerResult.success &&
          (dockerResult.error?.startsWith('Command timed out after') ?? false),
        backend: 'docker',
        sandboxed: true,
      },
    };
  }

  const result = await sandbox.execShellTracked(command);
  if (!result.sandboxed) {
    return {
      available: false,
      reason: 'The sandbox backend refused isolation; direct fallback was not used',
    };
  }
  return { available: true, result };
}

/** Diagnostic only. A child process cannot authorize a host retry through stderr. */
export function isSandboxBoundaryFailure(result: OSSandboxResult, _command?: string, _cwd?: string): boolean {
  // Seatbelt masks whole roots. Neither shell text nor child-controlled stderr
  // can prove a host retry would leave those files hidden.
  if (result.backend === 'ssh' || result.backend === 'seatbelt') return false;
  if (result.exitCode === 0) return false;
  // Shell/application failures are not proof that the sandbox denied access.
  // In particular, 126/127 used to trigger a host retry for any missing or
  // non-executable command. That turns an ordinary typo (or hostile script)
  // into an escalation prompt. Match Codex's conservative denial heuristic:
  // only an explicit boundary diagnostic below is reported as such.
  const diagnostic = result.stderr.toLowerCase();
  // POSIX shells use status 2 for a failed redirection on a read-only mount.
  // Report that boundary like mkdir/rm.
  if ((result.exitCode === 2 && !diagnostic.includes('read-only file system')) || result.exitCode === 126 || result.exitCode === 127) {
    return false;
  }
  return [
    'read-only file system',
    'permission denied',
    'operation not permitted',
    'network is unreachable',
    'temporary failure in name resolution',
    'could not resolve host',
  ].some((marker) => diagnostic.includes(marker));
}
