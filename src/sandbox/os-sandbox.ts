import { exactPath, restrictionPath } from '../security/path-comparison.js';
import { credentialMounts, outermostHides, workspaceCredentialPaths } from '../security/secret-files.js';
import { getShellConfiguration } from '../utils/shell-configuration.js';
import { realPathOf, rootForms as seatbeltPathForms, sandboxProfilePath } from '../security/protected-project-paths.js';
import { getConfiguredCodeBuddyHome } from '../utils/codebuddy-home.js';
import { spawnTimed, stopTimedOutChild } from '../utils/child-timeout.js';
import { withGitSafety } from '../utils/git-safety.js';
/**
 * OS-Level Sandbox
 *
 * Native sandboxing using OS-level isolation:
 * - Linux: Landlock + seccomp (bwrap with seccomp BPF filters, strongest)
 * - Linux: bubblewrap (bwrap)
 * - macOS: sandbox-exec (seatbelt)
 * - Windows: Not yet supported (falls back to Docker)
 *
 * Inspired by Codex CLI's execpolicy and sandbox implementation.
 */

import { spawn, SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'node:url';
import { sanitizeEnvVars } from '../security/env-blocklist.js';
import { logger } from '../utils/logger.js';
import { hasUncoveredUserDataLinks, protectedUserDataPaths, USER_DATA_REFUSAL } from '../security/user-data-scope.js';
import {
  resolveAdditionalWritableRoots,
  linkedNodeModulesReadOnlyPaths,
  resolveLinkedGitReadOnlyRoots,
  resolveWorkspaceReadOnlyRoots,
} from '../security/native-sandbox.js';
import { bubblewrapMasks, workspaceSandboxMasks } from '../security/skill-executable-gate.js';
import type { SandboxBackendInterface, SandboxExecOptions, SandboxExecResult } from './sandbox-backend.js';

// ============================================================================
// Types
// ============================================================================

export type SandboxBackend = 'landlock' | 'bubblewrap' | 'seatbelt' | 'docker' | 'ssh' | 'none';

export interface OSSandboxConfig {
  /** Existing sandbox tier, also enforced for direct constructor callers. */
  mode?: SandboxMode;
  /** Sandbox backend to use (auto-detected if not specified) */
  backend?: SandboxBackend;
  /** Working directory */
  workDir: string;
  /** Read-only paths */
  readOnlyPaths: string[];
  /** Read-write paths */
  readWritePaths: string[];
  /** Allow network access */
  allowNetwork: boolean;
  /** Allow subprocess spawning */
  allowSubprocess: boolean;
  /** Scripts approved for this command, shown again inside a hidden folder. */
  visibleFiles?: string[];
  /** Environment variables to pass */
  env: Record<string, string>;
  /** Timeout in milliseconds */
  timeout: number;
  /** Optional cancellation for the currently tracked execution. */
  abortSignal?: AbortSignal;
  /**
   * Declared resource limits. No backend of this module applies them today
   * (nor `allowedDomains`): do not rely on them for confinement.
   */
  limits: {
    /** Max memory in bytes */
    maxMemory?: number;
    /** Max CPU time in seconds */
    maxCpuTime?: number;
    /** Max processes */
    maxProcesses?: number;
    /** Max file size in bytes */
    maxFileSize?: number;
  };
  /** Domain allowlist when network is enabled */
  allowedDomains: string[];
  /** Commands that bypass the sandbox */
  excludedCommands: string[];
  /** Explicit library opt-in to unconfined execution (default: false). */
  allowUnsandboxed: boolean;
}

export interface OSSandboxResult {
  /** Passed Bubblewrap's mount barrier. Unknown never authorizes a retry. */
  setupCompleted?: boolean;
  brokered?: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  duration: number;
  timedOut: boolean;
  backend: SandboxBackend;
  sandboxed: boolean;
}

export interface SandboxCapabilities {
  landlock: boolean;
  bubblewrap: boolean;
  seatbelt: boolean;
  docker: boolean;
  recommended: SandboxBackend;
}

// ============================================================================
// Default Configuration
// ============================================================================

export interface OSSandboxStats {
  commandsRun: number;
  commandsSandboxed: number;
  commandsBypassed: number;
}

const DEFAULT_CONFIG: OSSandboxConfig = {
  mode: 'workspace-write',
  workDir: process.cwd(),
  readOnlyPaths: ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc'],
  readWritePaths: [],
  allowNetwork: false,
  allowSubprocess: true,
  env: {},
  timeout: 60000,
  limits: {
    maxMemory: 512 * 1024 * 1024, // 512MB
    maxCpuTime: 60,
    maxProcesses: 100,
    maxFileSize: 100 * 1024 * 1024, // 100MB
  },
  allowedDomains: [],
  excludedCommands: [],
  allowUnsandboxed: false,
};

// ============================================================================
// Capability Detection
// ============================================================================

let cachedCapabilities: SandboxCapabilities | null = null;
let cachedMountSupport: { pathEnv: string | undefined; promise: Promise<boolean> } | undefined;

function probeMountSupport(pathEnv: string | undefined): Promise<boolean> {
  if (cachedMountSupport && cachedMountSupport.pathEnv === pathEnv) return cachedMountSupport.promise;
  const forget = () => {
    // A reset or PATH change may have started a newer probe.
    if (cachedMountSupport?.promise === promise) cachedMountSupport = undefined;
  };
  const promise = execSimple('bwrap', ['--help']).then(help => {
    if (help.exitCode !== 0) {
      forget();
      return false;
    }
    return help.stdout.includes('--info-fd') && help.stdout.includes('--block-fd');
  }, error => {
    forget();
    throw error;
  });
  cachedMountSupport = { pathEnv, promise };
  return promise;
}

/**
 * Deadline for every capability probe (bwrap, docker version). A probe that
 * never exits used to pin the caller, including a test module's top-level
 * await, where no test timeout applies. Five seconds is enough for a live
 * daemon and short enough that a stuck one is reported unavailable.
 */
export const CAPABILITY_PROBE_TIMEOUT_MS = 5_000;

/**
 * Test seam. Production leaves this unset, so detection is unchanged.
 * A probe replaces the host scan for the current process only; it is not a
 * mutable flag read by the agent loop.
 */
type SandboxCapabilityProbe = () => Promise<SandboxCapabilities> | SandboxCapabilities;
let capabilityProbe: SandboxCapabilityProbe | null = null;

export function setSandboxCapabilityProbe(probe: SandboxCapabilityProbe | null): void {
  capabilityProbe = probe;
  clearCapabilitiesCache();
}

export function sandboxCapabilityProbeInstalled(): boolean {
  return capabilityProbe !== null;
}

/**
 * Detect available sandbox backends
 */
export async function detectCapabilities(): Promise<SandboxCapabilities> {
  if (capabilityProbe) {
    return capabilityProbe();
  }
  if (cachedCapabilities) {
    return cachedCapabilities;
  }

  const platform = os.platform();

  const capabilities: SandboxCapabilities = {
    landlock: false,
    bubblewrap: false,
    seatbelt: false,
    docker: false,
    recommended: 'none',
  };

  // Check for Landlock support (Linux kernel >= 5.13)
  if (platform === 'linux') {
    capabilities.landlock = checkLandlockSupport();
  }

  // Check that bubblewrap can actually create a user namespace. Merely finding
  // the binary produced false positives on hosts where the kernel/container
  // policy rejects uid_map setup; the old runtime then attempted a sandbox and
  // failed every otherwise-valid command.
  if (platform === 'linux') {
    try {
      const result = await execSimple('bwrap', [
        '--unshare-user',
        '--unshare-pid',
        '--die-with-parent',
        '--ro-bind', '/', '/',
        '--proc', '/proc',
        '--dev', '/dev',
        'true',
      ]);
      capabilities.bubblewrap = result.exitCode === 0;
    } catch {
      capabilities.bubblewrap = false;
    }
  }

  // Check for seatbelt (macOS): sandbox-exec is built into every macOS, so
  // presence proves nothing — run a trivial command under the real profile.
  if (platform === 'darwin') {
    capabilities.seatbelt = await probeSeatbelt();
  }

  // Check for Docker. The sandbox runs Linux images with Linux-only flags, so a
  // daemon in Windows-containers mode (Windows CI runners) does not count.
  // Only an explicit Windows daemon degrades; if the format probe itself is
  // unsupported (docker→podman shims), fall back to the historical probe.
  try {
    const result = await execSimple('docker', ['version', '--format', '{{.Server.Os}}']);
    if (result.exitCode === 0) {
      capabilities.docker = result.stdout.trim().toLowerCase() !== 'windows';
    } else if (!result.stderr.includes('probe timed out')) {
      // A format the daemon does not understand (docker→podman shims) still
      // gets the historical probe. A probe that already hit its deadline must
      // not be started a second time.
      const fallback = await execSimple('docker', ['version', '--format', '{{.Server.Version}}']);
      capabilities.docker = fallback.exitCode === 0;
    } else {
      capabilities.docker = false;
    }
  } catch {
    capabilities.docker = false;
  }

  // Determine recommended backend (priority: landlock > bubblewrap > seatbelt > docker)
  if (platform === 'linux' && capabilities.landlock && capabilities.bubblewrap) {
    capabilities.recommended = 'landlock';
  } else if (platform === 'linux' && capabilities.bubblewrap) {
    capabilities.recommended = 'bubblewrap';
  } else if (platform === 'darwin' && capabilities.seatbelt) {
    capabilities.recommended = 'seatbelt';
  } else if (capabilities.docker) {
    capabilities.recommended = 'docker';
  } else {
    capabilities.recommended = 'none';
  }

  cachedCapabilities = capabilities;
  return capabilities;
}

/**
 * Clear cached capabilities
 */
export function clearCapabilitiesCache(): void {
  cachedCapabilities = null;
  cachedMountSupport = undefined;
}

// ============================================================================
// Bubblewrap Sandbox (Linux)
// ============================================================================

/**
 * Mounts shared by bubblewrap and by the landlock+seccomp path (that path is
 * still bubblewrap, plus a seccomp filter).
 *
 * `--tmpfs /tmp` is applied BEFORE any bind. Bubblewrap mounts in order, so a
 * later tmpfs hides a workDir that lives under the host `/tmp` and `--chdir`
 * then fails with "No such file or directory".
 *
 * Read-only paths stay last. Binding them earlier let a writable parent reopen
 * `.git` and `.codebuddy`.
 */
/**
 * Temporary-directory variables inside bubblewrap. Only the workspace and the
 * private `/tmp` above are writable there, so a host TMPDIR/TMP/TEMP forwarded
 * through `config.env` named a path that did not exist in the sandbox and every
 * `mktemp` / `mkdtemp(os.tmpdir())` failed with ENOENT. No host path is mounted
 * for this: the variables point at the sandbox's own `/tmp`.
 */
const SANDBOX_HOME_DIR = '/tmp/home';
const SANDBOX_TEMP_ENV: Readonly<Record<string, string>> = { TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp' };
const SYSTEM_READONLY_ROOTS = new Set(['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc']);

function tryRealpathSync(target: string): string {
  try {
    return realPathOf(target);
  } catch {
    return path.resolve(target);
  }
}

function appendSandboxMounts(bwrapArgs: string[], config: OSSandboxConfig): void {
  bwrapArgs.push('--tmpfs', '/tmp', '--dir', SANDBOX_HOME_DIR);
  const rwMountFlag = config.mode === 'read-only' ? '--ro-bind' : '--bind';
  const mountedRoots: string[] = [];
  const canonicalRwRoots: string[] = [];

  for (const p of config.readWritePaths) {
    if (p === '/' && config.mode === 'danger-full-access') {
      bwrapArgs.push('--bind', '/', '/');
      mountedRoots.push('/');
      canonicalRwRoots.push('/');
      continue;
    }
    if (fs.existsSync(p)) {
      const realP = tryRealpathSync(p);
      bwrapArgs.push(rwMountFlag, realP, realP);
      mountedRoots.push(realP);
      if (rwMountFlag === '--bind') {
        canonicalRwRoots.push(realP);
      }
      const lexP = path.resolve(p);
      if (lexP !== realP) {
        bwrapArgs.push(rwMountFlag, realP, lexP);
        mountedRoots.push(lexP);
      }
    }
  }

  const canonicalWorkDir = fs.existsSync(config.workDir)
    ? tryRealpathSync(config.workDir)
    : path.resolve(config.workDir);

  if (fs.existsSync(config.workDir)) {
    const coveredByRw = canonicalRwRoots.some(
      (r) => r === '/' || canonicalWorkDir === r || canonicalWorkDir.startsWith(`${r}${path.sep}`),
    );
    if (coveredByRw) {
      const lexWorkDir = path.resolve(config.workDir);
      if (lexWorkDir !== canonicalWorkDir) {
        bwrapArgs.push(rwMountFlag, canonicalWorkDir, lexWorkDir);
        mountedRoots.push(lexWorkDir);
      }
      bwrapArgs.push('--chdir', config.workDir);
    } else {
      // Direct low-level constructor callers without readWritePaths keep workDir read-only
      // unless explicitly in danger-full-access mode.
      const workDirBind = config.mode === 'danger-full-access' ? '--bind' : '--ro-bind';
      bwrapArgs.push(workDirBind, config.workDir, config.workDir);
      mountedRoots.push(path.resolve(config.workDir));
      bwrapArgs.push('--chdir', config.workDir);
    }
  }

  const alreadyRoBound = new Set<string>();
  for (const p of config.readOnlyPaths) {
    if (fs.existsSync(p) && !alreadyRoBound.has(p)) {
      alreadyRoBound.add(p);
      const roFlag = SYSTEM_READONLY_ROOTS.has(p) ? '--ro-bind' : '--ro-bind-try';
      bwrapArgs.push(roFlag, p, p);
      mountedRoots.push(path.resolve(p));
      if (path.basename(p) === 'node_modules') {
        const viteTemp = path.join(p, '.vite-temp');
        if (fs.existsSync(viteTemp)) {
          bwrapArgs.push('--tmpfs', viteTemp);
        }
      }
    }
  }

  if (config.mode !== 'danger-full-access') {
    // Always re-apply read-only protection on project metadata inside writable roots,
    // even if a caller instantiated OSSandbox directly with readWritePaths.
    for (const rwRoot of canonicalRwRoots) {
      if (rwRoot === '/') continue;
      for (const suffix of ALWAYS_READONLY_SUFFIXES) {
        const meta = path.join(rwRoot, suffix);
        if (fs.existsSync(meta) && !alreadyRoBound.has(meta)) {
          alreadyRoBound.add(meta);
          bwrapArgs.push('--ro-bind-try', meta, meta);
        }
      }
    }

    const masks = new Map<string, boolean>();
    for (const { file, directory } of credentialMounts(credentialPaths(config))) {
      for (const root of mountedRoots) {
        const source = tryRealpathSync(root);
        const relative = restrictionPath(file).relativeTo(source) ?? (restrictionPath(source).relativeTo(file) !== null ? '' : null);
        if (relative !== null) masks.set(path.join(root, relative), directory);
      }
    }
    // A sealed directory cannot receive another mount below it.
    bwrapArgs.push(...bubblewrapMasks(outermostHides([...masks.keys()]).map(file => [file, masks.get(file)!]), config.visibleFiles));

    // Seal /dev and the temporary / root read-only so mkdir -p / writes outside
    // mounted writable roots fail immediately with EROFS instead of succeeding in RAM tmpfs.
    bwrapArgs.push('--remount-ro', '/dev');
    bwrapArgs.push('--remount-ro', '/');
  }
}

export function buildBubblewrapArgs(
  command: string,
  args: string[],
  config: OSSandboxConfig,
  options: { seccompFd?: string } = {},
): string[] {
  const bwrapArgs: string[] = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-uts',
    '--unshare-cgroup',
  ];

  if (!config.allowNetwork) {
    bwrapArgs.push('--unshare-net');
  }

  bwrapArgs.push('--die-with-parent');

  if (options.seccompFd) {
    bwrapArgs.push('--seccomp', options.seccompFd);
  }

  bwrapArgs.push('--tmpfs', '/');
  bwrapArgs.push('--proc', '/proc');
  bwrapArgs.push('--dev', '/dev');

  appendSandboxMounts(bwrapArgs, config);

  bwrapArgs.push('--hostname', 'sandbox');
  bwrapArgs.push('--clearenv');

  const sanitizedEnv = sanitizeEnvVars(config.env);
  const sandboxHome =
    config.mode === 'danger-full-access'
      ? sanitizedEnv.HOME || os.homedir()
      : SANDBOX_HOME_DIR;

  const envVars: Record<string, string> = {
    XDG_CACHE_HOME: '/tmp/codebuddy-cache',
    NPM_CONFIG_CACHE: '/tmp/codebuddy-npm-cache',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    TERM: process.env.TERM || 'xterm',
    CODEBUDDY_CLI: process.env.CODEBUDDY_CLI || '1',
    CODEBUDDY_CLI_VERSION: process.env.CODEBUDDY_CLI_VERSION || '',
    ...sanitizedEnv,
    HOME: sandboxHome,
    ...SANDBOX_TEMP_ENV,
  };

  for (const [key, value] of Object.entries(envVars)) {
    bwrapArgs.push('--setenv', key, value);
  }

  bwrapArgs.push(command, ...args);
  return bwrapArgs;
}

/**
 * Bubblewrap's `--ro-bind-try` only checks `ENOENT` once before entering `bind_mount()`.
 * If a sibling process removes a transient subdirectory under a shared writable root
 * (e.g. `_qa/.../.codebuddy` during parallel tests) in the microsecond window before
 * `get_file_mode()` or `mkdir_with_parents()`, `bwrap` exits during `setup_newroot()`
 * (before `execvp` ever runs the child command) with `bwrap: Can't ...: No such file or directory`.
 */
function isTransientBwrapMountRace(result: OSSandboxResult, config: OSSandboxConfig): boolean {
  if (result.setupCompleted !== false || result.exitCode === 0 || result.stdout !== '') return false;
  const stderr = result.stderr.trimStart();
  if (!stderr.startsWith("bwrap: Can't ") || !stderr.includes('No such file or directory')) {
    return false;
  }
  return Boolean(config.workDir && fs.existsSync(config.workDir));
}

function pruneVanishedReadOnlyPaths(config: OSSandboxConfig): OSSandboxConfig {
  return {
    ...config,
    readOnlyPaths: config.readOnlyPaths.filter((p) => fs.existsSync(p)),
  };
}

const PROTECTED_CREATE_BROKER = '/tmp/codebuddy-protected-create-broker.py';

/**
 * The broker filter is x86_64 seccomp. Any other Linux arch would hit
 * SECCOMP_RET_KILL on the first child syscall. Callers pass an explicit
 * platform and arch in tests.
 */
export function protectedCreateBrokerSupported(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return platform === 'linux' && arch === 'x64';
}

function protectedCreateBrokerScript(): string {
  return fileURLToPath(new URL('./protected-create-broker.py', import.meta.url));
}

function writableSandboxRoots(config: OSSandboxConfig): string[] {
  if (config.mode === 'read-only' || config.mode === 'danger-full-access') return [];
  const roots: string[] = [];
  for (const entry of config.readWritePaths) {
    if (entry === '/' || !fs.existsSync(entry)) continue;
    roots.push(tryRealpathSync(entry));
  }
  return [...new Set(roots)];
}

/**
 * Bubblewrap cannot mask a missing name without creating the host dentry.
 * When a writable root still lacks one protected suffix, creations of every
 * protected basename are mediated by the seccomp broker.
 */
function protectedCreateBrokerNames(config: OSSandboxConfig): string[] | null {
  const roots = writableSandboxRoots(config);
  if (roots.length === 0) return null;
  const profile = sandboxProfilePath();
  if (profile && !fs.existsSync(profile) && roots.some(root => restrictionPath(profile).relativeTo(root) !== null)) {
    // The broker checks basenames, with a special allow rule for git init.
    const name = path.basename(profile);
    if (!protectedCreateBrokerSupported() || name.includes(',') || name === '.git') {
      throw new Error('Cannot reserve the missing sandbox profile');
    }
    return [...new Set([...ALWAYS_READONLY_SUFFIXES, name])];
  }
  if (!protectedCreateBrokerSupported()) return null;
  const hole = roots.some((root) =>
    ALWAYS_READONLY_SUFFIXES.some((suffix) => !fs.existsSync(path.join(root, suffix))),
  );
  return hole ? [...ALWAYS_READONLY_SUFFIXES] : null;
}

function pythonVisibleInSandbox(config: OSSandboxConfig): boolean {
  const python = '/usr/bin/python3';
  if (!fs.existsSync(python)) return false;
  return config.readOnlyPaths.some((entry) => {
    if (!fs.existsSync(entry)) return false;
    const root = path.resolve(entry);
    return python === root || python.startsWith(`${root}${path.sep}`);
  });
}

function brokerRefusal(message: string, backend: SandboxBackend): OSSandboxResult {
  return {
    exitCode: 1,
    stdout: '',
    stderr: message,
    setupCompleted: false,
    duration: 0,
    timedOut: false,
    backend,
    sandboxed: true,
  };
}

function prepareBubblewrapInvocation(
  command: string,
  args: string[],
  config: OSSandboxConfig,
  options: { seccompFd?: string } = {},
): { bwrapArgs: string[]; brokered?: boolean } | { error: string } {
  const bwrapArgs = buildBubblewrapArgs(command, args, config, options);
  const names = protectedCreateBrokerNames(config);
  if (!names) return { bwrapArgs };
  const script = protectedCreateBrokerScript();
  if (!fs.existsSync(script) || !pythonVisibleInSandbox(config)) {
    return { error: 'protected create broker unavailable; refusing an unmasked writable root' };
  }
  const hostIdx = bwrapArgs.findIndex((token, index) => token === '--hostname' && bwrapArgs[index + 1] === 'sandbox');
  const tailLen = 1 + args.length;
  bwrapArgs.splice(hostIdx, 0, '--ro-bind', script, PROTECTED_CREATE_BROKER);
  bwrapArgs.splice(
    bwrapArgs.length - tailLen,
    tailLen,
    '/usr/bin/python3',
    '-I',
    '-s',
    PROTECTED_CREATE_BROKER,
    names.join(','),
    command, ...args,
  );
  return { bwrapArgs, brokered: true };
}

function closeLaunchFd(fd: number): void {
  // A close error must neither mask the result nor prevent other closes.
  try { fs.closeSync(fd); } catch { /* never retry close on a possibly reused fd */ }
}

/**
 * --info-fd identifies the namespace child, even on a failed bind (0.9.0).
 * --block-fd consumes one byte AFTER mounting and BEFORE handing off to the
 * payload. Use a fresh, immediately readable file description shared with
 * bwrap. The offset survives exit and neither descriptor reaches exec.
 * Require both observations. Missing, broken or unsupported means no retry.
 */
function launchEvidence() {
  let fd: number;
  try { fd = fs.openSync('/bin/true', 'r'); }
  catch { return undefined; }
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || !file.size) { closeLaunchFd(fd); return undefined; }
  } catch { closeLaunchFd(fd); return undefined; }
  let info = '';
  let complete = false;
  let invalid = false;
  return {
    fd,
    observe(pipe: import('node:stream').Readable) {
      pipe.on('data', (data: Buffer) => {
        if (info.length + data.length > 4096) invalid = true;
        else info += data.toString();
      });
      pipe.on('error', () => { invalid = true; });
      pipe.on('end', () => { complete = true; });
    },
    completed(): boolean | undefined {
      if (!complete || invalid) return undefined;
      try {
        const pid = JSON.parse(info)['child-pid'];
        if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
        const position = /^pos:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
        return position === '0' ? false : position === '1' ? true : undefined;
      } catch { return undefined; }
    },
  };
}

async function execBubblewrap(
  command: string,
  args: string[],
  config: OSSandboxConfig,
  observe: boolean,
  seccompPath?: string,
): Promise<OSSandboxResult> {
  const backend = seccompPath ? 'landlock' : 'bubblewrap';
  let effectiveConfig = config;
  for (let attempt = 0; ; attempt++) {
    const prepared = prepareBubblewrapInvocation(command, args, effectiveConfig, seccompPath ? { seccompFd: '9' } : {});
    if ('error' in prepared) return brokerRefusal(prepared.error, backend);
    const evidence = observe ? launchEvidence() : undefined;
    let seccomp: number | undefined;
    try {
      if (seccompPath) {
        try { seccomp = fs.openSync(seccompPath, 'r'); }
        catch {
          return { ...brokerRefusal('Failed to read seccomp filter', backend), sandboxed: false };
        }
      }
      if (evidence) prepared.bwrapArgs.unshift('--info-fd', '4', '--block-fd', '5');
      const result = await execWithTimeout('bwrap', prepared.bwrapArgs, effectiveConfig.timeout,
        backend, effectiveConfig.abortSignal, { seccomp, evidence });
      if (prepared.brokered) result.brokered = true;
      if (evidence && result.sandboxed && !result.timedOut && !effectiveConfig.abortSignal?.aborted) {
        result.setupCompleted = evidence.completed();
      }
      if (attempt >= 2 || !isTransientBwrapMountRace(result, effectiveConfig)) return result;
      effectiveConfig = pruneVanishedReadOnlyPaths(effectiveConfig);
    } finally {
      if (evidence) closeLaunchFd(evidence.fd);
      if (seccomp !== undefined) closeLaunchFd(seccomp);
    }
  }
}

// ============================================================================
// Seatbelt Sandbox (macOS)
// ============================================================================

function credentialPaths(config: OSSandboxConfig, ...host: string[]) {
  return workspaceSandboxMasks([...host, config.workDir, ...config.readWritePaths,
    ...config.readOnlyPaths.filter(root => !SYSTEM_READONLY_ROOTS.has(root))]);
}

export function seatbeltUnreadablePaths(homeDir: string = os.homedir()): string[] {
  return workspaceCredentialPaths([], homeDir);
}

function seatbeltQuote(p: string): string {
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Darwin needs broad reads for dyld and the toolchain. Apply explicit denials last. */
export function generateSeatbeltProfile(config: OSSandboxConfig): string {
  const rules: string[] = [
    '(version 1)',
    '',
    '; Code Buddy workspace sandbox. Inspired by the Codex CLI and Chromium',
    '; seatbelt policies: closed by default, read-everywhere, write-confined.',
    '(deny default)',
    '',
    '; Reads: see generateSeatbeltProfile() — Darwin has no minimal read set',
    '(allow file-read*)',
    '',
    '; Child processes inherit the policy of their parent',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '',
    '; sysctls (hw.*, kern.osversion, … — used by every runtime at startup)',
    '(allow sysctl-read)',
    '',
    '; user/group lookups (getpwuid, ~ expansion, whoami)',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
    '',
    '; devices',
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-ioctl (literal "/dev/null"))',
    '(allow pseudo-tty)',
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
    '(allow file-ioctl (regex #"^/dev/ttys[0-9]+"))',
    '',
    '; Writable roots (lexical + canonical forms)',
  ];

  const profile = getConfiguredCodeBuddyHome();
  const profileForms = profile ? seatbeltPathForms(profile) : [];
  const readOnly = [...new Set([...config.readOnlyPaths.flatMap(seatbeltPathForms), ...profileForms])];
  const writable = new Set<string>();
  // Read-only mode grants neither: a working directory below the protected
  // workspace root would otherwise get its own write rule.
  const requested = config.mode === 'read-only' ? [] : [...config.readWritePaths, config.workDir];
  for (const p of requested) {
    for (const form of seatbeltPathForms(p)) writable.add(form);
  }
  // Scratch space is always writable (the Codex workspace-write default).
  for (const p of ['/tmp', os.tmpdir()]) {
    for (const form of seatbeltPathForms(p)) writable.add(form);
  }

  for (const root of writable) {
    const protectedBelow = readOnly.filter(
      (ro) => ro === root || ro.startsWith(root.endsWith('/') ? root : `${root}/`)
    );
    if (protectedBelow.length === 0) {
      rules.push(`(allow file-write* (subpath ${seatbeltQuote(root)}))`);
      continue;
    }
    if (protectedBelow.includes(root)) continue; // whole root is read-only
    const exclusions = protectedBelow
      .flatMap((ro) => [
        `(require-not (subpath ${seatbeltQuote(ro)}))`,
        `(require-not (literal ${seatbeltQuote(ro)}))`,
      ]);
    rules.push(
      `(allow file-write* (require-all (subpath ${seatbeltQuote(root)}) ${exclusions.join(' ')}))`
    );
  }

  const protectedSubpaths = readOnly.filter((ro) =>
    [...writable].some((root) => ro !== root && ro.startsWith(root.endsWith('/') ? root : `${root}/`))
  );
  if (protectedSubpaths.length > 0) {
    rules.push('');
    rules.push('; Protected metadata stays read-only even inside writable roots');
    for (const ro of protectedSubpaths) {
      rules.push(`(deny file-write* (subpath ${seatbeltQuote(ro)}))`);
      rules.push(`(deny file-write* (literal ${seatbeltQuote(ro)}))`);
    }
  }

  const secrets = new Set(credentialPaths(config, '/').flatMap(seatbeltPathForms));
  // The inventory can collapse a whole external profile to its real path.
  // Restore its lexical name only when the entire profile is already hidden.
  if (profileForms.some(form => secrets.has(form))) {
    for (const form of profileForms) secrets.add(form);
  }
  for (const secret of secrets) {
    rules.push(`(deny file-read* file-write* (subpath ${seatbeltQuote(secret)}))`,
      `(deny file-read* file-write* (literal ${seatbeltQuote(secret)}))`);
  }

  for (const file of config.visibleFiles ?? []) rules.push(`(allow file-read* (literal ${seatbeltQuote(file)}))`);

  // Keep this denial after every write grant, including private scratch roots.
  rules.push('(deny file-write* (regex #"(^|/)\\.codebuddy(/|$)"))');

  // Network
  if (config.allowNetwork) {
    rules.push('');
    rules.push('; Allow network access');
    rules.push('(allow network*)');
    rules.push('(allow system-socket)');
    rules.push(
      '(allow mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.networkd") (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.SystemConfiguration.configd"))'
    );
  }

  // Subprocess
  if (!config.allowSubprocess) {
    rules.push('');
    rules.push('; Deny subprocess creation');
    rules.push('(deny process-fork)');
  }

  return rules.join('\n');
}

/** Environment handed to the seatbelt child (mirrors the bubblewrap path). */
function seatbeltEnvironment(config: OSSandboxConfig): Record<string, string> {
  return {
    HOME: process.env.HOME || os.homedir(),
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    TMPDIR: os.tmpdir(),
    TERM: process.env.TERM || 'xterm',
    CODEBUDDY_CLI: process.env.CODEBUDDY_CLI || '1',
    CODEBUDDY_CLI_VERSION: process.env.CODEBUDDY_CLI_VERSION || '',
    ...sanitizeEnvVars(config.env),
  };
}

/**
 * Probe that `sandbox-exec` can actually run a trivial command under a
 * REPRESENTATIVE profile. `which sandbox-exec` alone produced false
 * positives: the binary exists on every macOS, so a profile that cannot exec
 * (or a host that forbids sandbox-exec) turned every otherwise-valid command
 * into an exit-1 failure — the same trap the bubblewrap probe guards against.
 *
 * The probe config mirrors what `createSandboxConfigForMode('workspace-write')`
 * emits (a writable root with a protected `.git` below it), so every rule
 * shape of the real profile — `require-all`/`require-not`, the explicit
 * denies, the secret read denies — must compile and run. Any failure ⇒ the
 * backend is reported unavailable (fail-closed, callers escalate explicitly).
 */
export function seatbeltProbeConfig(): OSSandboxConfig {
  const scratch = os.tmpdir();
  return {
    ...DEFAULT_CONFIG,
    workDir: scratch,
    readWritePaths: [scratch],
    readOnlyPaths: ['/usr', '/bin', path.join(scratch, '.git'), path.join(scratch, '.codebuddy')],
  };
}

async function probeSeatbelt(): Promise<boolean> {
  try {
    const probe = seatbeltProbeConfig();
    // Compile the scratch grants without inventorying other applications' temporary files.
    const profile = generateSeatbeltProfile({ ...probe, workDir: path.join(probe.workDir, '.git'), readWritePaths: [] });
    const result = await execSimple('sandbox-exec', ['-p', profile, '/usr/bin/true']);
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Execute command in seatbelt sandbox
 */
async function execSeatbelt(
  command: string,
  args: string[],
  config: OSSandboxConfig
): Promise<OSSandboxResult> {
  // Generate profile
  const profile = generateSeatbeltProfile(config);

  // Write profile to temp file
  // Unique per launch: two commands of the same millisecond must not share it.
  const profilePath = path.join(os.tmpdir(), `grok-sandbox-${Date.now()}-${process.pid}-${++seatbeltFileSeq}.sb`);
  fs.writeFileSync(profilePath, profile, { mode: 0o600, flag: 'wx' });

  try {
    const sandboxArgs = ['-f', profilePath, command, ...args];

    const cwd = fs.existsSync(config.workDir) ? config.workDir : undefined;
    const result = await execWithTimeout(
      'sandbox-exec',
      sandboxArgs,
      config.timeout,
      'seatbelt',
      config.abortSignal,
      {
        ...(cwd ? { cwd } : {}),
        env: seatbeltEnvironment(config),
      },
    );
    if (result.exitCode !== 0 && !result.timedOut && !config.abortSignal?.aborted) {
      // Surface WHY: sandbox-exec's own stderr (profile compile errors) or the
      // child's, plus the execution context. Without this a denied/crashed
      // child looked like a bare "exit 1" and was undiagnosable from CI logs.
      const roots = profile
        .split('\n')
        .filter((line) => line.startsWith('(allow file-write*'))
        .map((line) => line.match(/\(subpath "([^"]+)"\)/)?.[1] ?? line)
        .slice(0, 6);
      const diag = `[seatbelt diag] exit=${result.exitCode} cwd=${cwd ?? '(unset)'} cmd=${[command, ...args].join(' ').slice(0, 200)} profile=${profile.split('\n').length} lines, writable roots: ${roots.join(' | ')}`;
      result.stderr = result.stderr.trim() ? `${result.stderr.trimEnd()}\n${diag}` : diag;
      logger.warn('Seatbelt sandbox command failed', {
        exitCode: result.exitCode,
        cwd,
        command,
        args,
        stderr: result.stderr.slice(0, 2000),
        profileHead: profile.split('\n').slice(0, 40).join('\n'),
      });
    }
    return result;
  } finally {
    try { fs.unlinkSync(profilePath); } catch { /* best effort */ }
  }
}

// ============================================================================
// Landlock + Seccomp Sandbox (Linux)
// ============================================================================

/**
 * Dangerous syscall numbers (x86_64) to block via seccomp BPF.
 * These syscalls allow kernel-level operations that should never
 * be available inside a sandbox.
 */
const BLOCKED_SYSCALLS: Record<string, number> = {
  mount: 165,
  umount2: 166,
  reboot: 169,
  kexec_load: 246,
  ptrace: 101,
  pivot_root: 155,
};

/**
 * Check if the Linux kernel supports Landlock LSM.
 * Returns true if /proc/sys/kernel/unprivileged_landlock_restrict exists
 * or kernel version >= 5.13.
 * The seccomp filter of this path holds x86_64 syscall numbers: on any other
 * architecture they name unrelated calls, so the path is not offered there.
 */
export function checkLandlockSupport(arch: string = process.arch): boolean {
  if (arch !== 'x64') return false;
  try {
    // Primary check: proc filesystem indicator
    if (fs.existsSync('/proc/sys/kernel/unprivileged_landlock_restrict')) {
      return true;
    }
  } catch {
    // Ignore filesystem errors
  }

  try {
    // Fallback: check kernel version >= 5.13
    const release = os.release(); // e.g. "5.15.0-generic"
    const match = release.match(/^(\d+)\.(\d+)/);
    if (match) {
      const major = parseInt(match[1] ?? '', 10);
      const minor = parseInt(match[2] ?? '', 10);
      if (major > 5 || (major === 5 && minor >= 13)) {
        return true;
      }
    }
  } catch {
    // Ignore parse errors
  }

  return false;
}

/**
 * Generate a seccomp BPF filter file that blocks dangerous syscalls.
 *
 * The filter is a minimal BPF program in binary format:
 * - Load syscall number (BPF_LD | BPF_W | BPF_ABS, offset 0 for seccomp data)
 * - For each blocked syscall: compare and jump to KILL if matched
 * - Default action: ALLOW
 *
 * Format: each BPF instruction is 8 bytes (struct sock_filter):
 *   uint16 code, uint8 jt, uint8 jf, uint32 k
 */
export function generateSeccompFilter(): Buffer {
  const syscalls = Object.values(BLOCKED_SYSCALLS);
  const numSyscalls = syscalls.length;

  // BPF constants
  const BPF_LD = 0x00;
  const BPF_W = 0x00;
  const BPF_ABS = 0x20;
  const BPF_JMP = 0x05;
  const BPF_JEQ = 0x10;
  const BPF_K = 0x00;
  const BPF_RET = 0x06;

  const SECCOMP_RET_ALLOW = 0x7fff0000;
  const SECCOMP_RET_KILL = 0x00000000;

  // Layout: load + N compares + allow + kill
  // Compare i jt target: skip remaining compares + allow to reach kill
  // Compare i jf target: 0 (fall through to next compare)
  const totalInstructions = 1 + numSyscalls + 1 + 1;
  const buf = Buffer.alloc(totalInstructions * 8);
  let off = 0;

  // Instruction 0: Load syscall number from seccomp_data.nr (offset 0)
  buf.writeUInt16LE(BPF_LD | BPF_W | BPF_ABS, off);
  buf.writeUInt8(0, off + 2);  // jt (unused for LD)
  buf.writeUInt8(0, off + 3);  // jf (unused for LD)
  buf.writeUInt32LE(0, off + 4); // k = offsetof(seccomp_data, nr)
  off += 8;

  // Instructions 1..N: Compare each blocked syscall
  for (const [i, syscall] of syscalls.entries()) {
    const remainingCompares = numSyscalls - 1 - i;
    const jumpToKill = remainingCompares + 1; // skip remaining compares + allow
    buf.writeUInt16LE(BPF_JMP | BPF_JEQ | BPF_K, off);
    buf.writeUInt8(jumpToKill, off + 2); // jt: jump to KILL
    buf.writeUInt8(0, off + 3);          // jf: next instruction
    buf.writeUInt32LE(syscall, off + 4);
    off += 8;
  }

  // ALLOW (default action for non-blocked syscalls)
  buf.writeUInt16LE(BPF_RET | BPF_K, off);
  buf.writeUInt8(0, off + 2);
  buf.writeUInt8(0, off + 3);
  buf.writeUInt32LE(SECCOMP_RET_ALLOW, off + 4);
  off += 8;

  // KILL (action for blocked syscalls)
  buf.writeUInt16LE(BPF_RET | BPF_K, off);
  buf.writeUInt8(0, off + 2);
  buf.writeUInt8(0, off + 3);
  buf.writeUInt32LE(SECCOMP_RET_KILL, off + 4);

  return buf;
}

/**
 * Execute command in Landlock-enhanced sandbox.
 *
 * Uses bubblewrap with seccomp BPF filters for the strongest available
 * sandbox on Linux. If seccomp filter generation fails, falls back to
 * standard bubblewrap.
 */
let seccompFileSeq = 0;
let seatbeltFileSeq = 0;

async function execLandlock(
  command: string,
  args: string[],
  config: OSSandboxConfig,
  observe: boolean,
): Promise<OSSandboxResult> {
  let seccompPath: string | null = null;

  try {
    // Generate seccomp BPF filter
    const filter = generateSeccompFilter();
    seccompPath = path.join(
      os.tmpdir(),
      `grok-seccomp-${Date.now()}-${process.pid}-${++seccompFileSeq}.bpf`,
    );
    fs.writeFileSync(seccompPath, filter);
  } catch {
    // If seccomp filter generation fails, fall back to standard bubblewrap
    return execBubblewrap(command, args, config, observe);
  }

  try {
    return await execBubblewrap(command, args, config, observe, seccompPath);
  } finally {
    try { fs.unlinkSync(seccompPath); } catch { /* best effort */ }
  }
}

/**
 * Memory ceiling per captured stream. Far above what callers archive for the
 * model (the bash tool saves the whole output), it only stops a flood.
 */
const CAPTURE_CEILING_BYTES = 32 * 1024 * 1024;

/** Keeps whole chunks: nothing is copied until the end, whatever the volume. */
function commandOutput(half = CAPTURE_CEILING_BYTES / 2) {
  const head: Buffer[] = [];
  const tail: Buffer[] = [];
  let headBytes = 0;
  let tailBytes = 0;
  let omitted = 0;
  return {
    append(chunk: Buffer): void {
      if (headBytes < half) {
        head.push(chunk);
        headBytes += chunk.length;
        return;
      }
      tail.push(chunk);
      tailBytes += chunk.length;
      while (tail.length > 1 && tailBytes - tail[0]!.length >= half) {
        const dropped = tail.shift()!.length;
        tailBytes -= dropped;
        omitted += dropped;
      }
    },
    text(): string {
      if (!omitted) return Buffer.concat([...head, ...tail]).toString();
      return `${Buffer.concat(head).toString()}\n[... ${omitted} bytes omitted ...]\n${Buffer.concat(tail).toString()}`;
    },
  };
}

// ============================================================================
// OS Sandbox Class
// ============================================================================

export class OSSandbox extends EventEmitter implements SandboxBackendInterface {
  readonly name = 'os-sandbox';
  private config: OSSandboxConfig;
  private backend: SandboxBackend = 'none';
  private initialized = false;
  private observeMounts = false;
  private mountPath?: string;
  private stats: OSSandboxStats = {
    commandsRun: 0,
    commandsSandboxed: 0,
    commandsBypassed: 0,
  };

  constructor(config: Partial<OSSandboxConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Initialize sandbox and detect backend
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    const capabilities = await detectCapabilities();

    if (this.config.backend) {
      // Use specified backend if available
      if (this.config.backend === 'landlock' && capabilities.landlock && capabilities.bubblewrap) {
        this.backend = 'landlock';
      } else if (
        (this.config.backend === 'bubblewrap' ||
          (this.config.backend === 'landlock' && !capabilities.landlock)) &&
        capabilities.bubblewrap
      ) {
        this.backend = 'bubblewrap';
      } else if (this.config.backend === 'seatbelt' && capabilities.seatbelt) {
        this.backend = 'seatbelt';
      } else if (this.config.backend === 'docker' && capabilities.docker) {
        this.backend = 'docker';
      } else {
        this.backend = 'none';
      }
    } else {
      // Auto-detect
      this.backend = capabilities.recommended;
    }

    if (this.backend === 'bubblewrap' || this.backend === 'landlock') {
      const pathEnv = process.env.PATH;
      this.observeMounts = await probeMountSupport(pathEnv);
      this.mountPath = pathEnv;
    }
    this.initialized = true;
    this.emit('initialized', { backend: this.backend });
  }

  /**
   * Get current backend
   */
  getBackend(): SandboxBackend {
    return this.backend;
  }

  /**
   * Check if sandboxing is available (satisfies SandboxBackendInterface).
   */
  async isAvailable(): Promise<boolean> {
    if (!this.initialized) {
      await this.initialize();
    }
    // Docker is detected here but executed by DockerSandbox: not by this class.
    return this.backend !== 'none' && this.backend !== 'docker';
  }

  /**
   * Execute command in sandbox
   */
  async exec(
    command: string,
    args: string[] = [],
    config: OSSandboxConfig = this.config,
  ): Promise<OSSandboxResult> {
    if (config.abortSignal?.aborted) return beforeLaunch(this.backend);
    if (!this.initialized) await this.initialize();

    const startTime = Date.now();

    if (config.abortSignal?.aborted) return beforeLaunch(this.backend);
    this.emit('exec:start', { command, args, backend: this.backend });

    const observe = this.observeMounts && this.mountPath === process.env.PATH;
    let result: OSSandboxResult;

    try {
      switch (this.backend) {
        case 'landlock':
          result = await execLandlock(command, args, config, observe);
          break;

        case 'bubblewrap':
          result = await execBubblewrap(command, args, config, observe);
          break;

        case 'seatbelt':
          result = await execSeatbelt(command, args, config);
          break;

        case 'docker': // Actual Docker execution belongs to DockerSandbox.
        case 'none':
        default:
          if (!config.allowUnsandboxed) {
            throw new Error('No native OS sandbox backend is available and unsandboxed fallback is disabled');
          }
          result = await execUnsandboxed(command, args, config.timeout, config.abortSignal);
          break;
      }
    } catch (error) {
      result = {
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
        timedOut: false,
        backend: this.backend,
        sandboxed: false,
      };
    }

    this.emit('exec:complete', result);
    return result;
  }

  /**
   * Execute shell command in sandbox
   */
  async execShell(
    shellCommand: string,
    config: OSSandboxConfig = this.config,
  ): Promise<OSSandboxResult> {
    const { executable, argsPrefix } = getShellConfiguration();
    return this.exec(executable, [...argsPrefix, shellCommand], config);
  }

  /**
   * Update configuration
   */
  updateConfig(config: Partial<OSSandboxConfig>): void {
    this.config = { ...this.config, ...config };
    // Reset initialization if backend changed
    if (config.backend) {
      this.initialized = false;
    }
  }

  /**
   * Get current configuration
   */
  getConfig(): OSSandboxConfig {
    return { ...this.config };
  }

  /**
   * Check if a domain should be allowed through the network filter
   */
  shouldAllowDomain(domain: string): boolean {
    if (!this.config.allowNetwork) {
      return false;
    }

    if (this.config.allowedDomains.length === 0) {
      // No allowlist means allow all when network is enabled
      return true;
    }

    const normalizedDomain = domain.toLowerCase();
    return this.config.allowedDomains.some((allowed) => {
      const normalizedAllowed = allowed.toLowerCase();
      return (
        normalizedDomain === normalizedAllowed ||
        normalizedDomain.endsWith('.' + normalizedAllowed)
      );
    });
  }

  /**
   * Check if a command should bypass the sandbox
   */
  isCommandExcluded(command: string): boolean {
    const trimmed = command.trim();
    const baseCommand = trimmed.split(/\s+/)[0] ?? '';
    const binaryName = baseCommand.split('/').pop() || baseCommand;

    return this.config.excludedCommands.some((excluded) => {
      return binaryName === excluded || baseCommand === excluded;
    });
  }

  /**
   * Get execution statistics
   */
  getStats(): OSSandboxStats {
    return { ...this.stats };
  }

  /**
   * Execute a shell command with exclusion and stats tracking
   */
  async execShellTracked(shellCommand: string): Promise<OSSandboxResult> {
    if (this.config.abortSignal?.aborted) return beforeLaunch(this.backend);
    this.stats.commandsRun++;

    const excluded = this.config.allowUnsandboxed && this.isCommandExcluded(shellCommand);
    if (excluded || !(await this.isAvailable())) {
      if (this.config.allowUnsandboxed) {
        this.stats.commandsBypassed++;
        const { executable, argsPrefix } = getShellConfiguration();
        return execUnsandboxed(executable, [...argsPrefix, shellCommand], this.config.timeout, this.config.abortSignal);
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'No OS sandbox backend is available and unsandboxed fallback is disabled',
        duration: 0,
        timedOut: false,
        backend: 'none',
        sandboxed: false,
      };
    }

    this.stats.commandsSandboxed++;
    return this.execShell(shellCommand);
  }

  // --------------------------------------------------------------------------
  // SandboxBackendInterface adapter methods
  // --------------------------------------------------------------------------

  /**
   * Execute a command in the sandbox (satisfies SandboxBackendInterface).
   * Adapts the SandboxExecOptions to the native exec API.
   */
  async execute(command: string, opts?: SandboxExecOptions): Promise<SandboxExecResult> {
    // Options belong to this call only: never write them into the shared config.
    const result = await this.execShell(command, {
      ...this.config,
      ...(opts?.workDir ? { workDir: opts.workDir } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.timeout ? { timeout: opts.timeout } : {}),
      ...(opts?.networkEnabled !== undefined ? { allowNetwork: opts.networkEnabled } : {}),
      ...(opts?.signal ? { abortSignal: opts.signal } : {}),
    });
    return {
      success: result.exitCode === 0 && !result.timedOut,
      output: result.stdout,
      error: result.stderr || undefined,
      exitCode: result.exitCode,
      durationMs: result.duration,
    };
  }

  /**
   * Kill a running sandbox instance (satisfies SandboxBackendInterface).
   * OS-level sandboxes are process-based; kill is not directly applicable.
   */
  async kill(_containerId: string): Promise<boolean> {
    // OS-level sandboxes don't use container IDs — processes are managed via spawn
    return false;
  }

  /**
   * Clean up resources (satisfies SandboxBackendInterface).
   */
  async cleanup(): Promise<void> {
    this.removeAllListeners();
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

function beforeLaunch(backend: SandboxBackend): OSSandboxResult {
  return { exitCode: 1, stdout: '', stderr: 'Command aborted by user', duration: 0, timedOut: false, backend, sandboxed: false };
}

// A private pipe keeps a member of the detached group alive even if the
// command exits first. Only that member signals its own group (never a saved
// PID). The command receives the original argv and cannot inherit fd 3.
const GROUP_GUARD = `
  name=$1
  file=$name
  shift
  case "$file" in
    */*) ;;
    *) search=$PATH:
       while [ -n "$search" ]; do
         dir=\${search%%:*}
         search=\${search#*:}
         file=\${dir:-.}/$name
         [ -f "$file" ] && [ -x "$file" ] && break
       done ;;
  esac
  case "$file" in -*) file=./$file ;; esac
  [ -f "$file" ] && [ -x "$file" ] || exit 127
  echo ready >&3
  (IFS= read -r msg <&3 && [ "$msg" = done ] || kill -KILL 0) 4>&- 5>&- 9>&- >/dev/null 2>&1 &
  exec 3>&-
  exec "$file" "$@"
`;

function launchChild(command: string, args: string[], options: SpawnOptions, seccomp?: number, barrier?: number) {
  if (process.platform === 'win32') {
    const proc = spawnTimed(command, args, options, true);
    return { proc, stop: () => { void stopTimedOutChild(proc); } };
  }
  if (barrier !== undefined || seccomp !== undefined) {
    options.stdio = ['ignore', 'pipe', 'pipe', options.detached ? 'pipe' : 'ignore',
      barrier === undefined ? 'ignore' : 'pipe', barrier ?? 'ignore', null, null, null, seccomp ?? 'ignore'];
  } else if (options.detached) options.stdio = ['ignore', 'pipe', 'pipe', 'pipe'];
  if (!options.detached) {
    const proc = spawn(command, args, options);
    return { proc, stop: () => { if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGKILL'); } };
  }
  const proc = spawn('/bin/sh', ['-c', GROUP_GUARD, 'group-guard', command, ...args], options);
  const control = proc.stdio[3] as import('node:stream').Duplex;
  let ready = false;
  control.on('data', () => { ready = true; });
  control.on('error', () => { /* guard already gone */ });
  let open = 3;
  const release = () => {
    if (!--open && !control.writableEnded) control.end('done\n', () => control.destroy());
  };
  proc.once('error', () => control.destroy());
  proc.once('exit', release);
  proc.stdout!.once('close', release);
  proc.stderr!.once('close', release);
  return {
    proc, get missing() { return !ready; },
    stop: () => {
      if (!control.writableEnded) control.end('stop\n');
      control.destroy();
    },
  };
}

/**
 * Simple exec wrapper
 */
function execSimple(
  command: string,
  args: string[],
  timeoutMs: number = CAPABILITY_PROBE_TIMEOUT_MS,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Use a process group on POSIX and a supervised job on Windows.
    const detached = process.platform !== 'win32';
    let child: ReturnType<typeof launchChild>;
    try {
      child = launchChild(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached });
    } catch (error) {
      // Windows reports a missing command here; POSIX reports it through the error event below.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      resolve({ exitCode: 1, stdout: '', stderr: 'Command not found' });
      return;
    }
    const { proc, stop } = child;

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number, out: string, err: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout: out, stderr: err });
    };

    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on('close', (code) => {
      finish(code ?? 1, stdout, stderr);
    });

    proc.on('error', () => {
      finish(1, '', 'Command not found');
    });

    // A failed setup must not leave a timeout referring to an unusable child.
    if (settled) return;
    timer = setTimeout(() => {
      finish(1, stdout, 'probe timed out');
      stop();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      // A probe stuck in uninterruptible sleep must not keep the process alive.
      proc.unref();
    }, timeoutMs);
  });
}

/**
 * Execute with timeout
 */
function execWithTimeout(
  command: string,
  args: string[],
  timeout: number,
  backend: SandboxBackend,
  signal?: AbortSignal,
  spawnOptions: { cwd?: string; env?: Record<string, string>; seccomp?: number; evidence?: ReturnType<typeof launchEvidence> } = {},
): Promise<OSSandboxResult> {
  return new Promise((resolve) => {
    const startTime = Date.now();

    const sandboxed = backend !== 'none';
    // Direct bwrap already supervises its PID namespace. Keep the group guard for Landlock.
    const detached = process.platform !== 'win32' && backend !== 'bubblewrap';
    const stdout = commandOutput();
    const stderr = commandOutput();
    let timedOut = false, aborted = false, exited = false;
    let drain: NodeJS.Timeout | undefined;
    if (signal?.aborted) return resolve(beforeLaunch(backend));
    const { seccomp, evidence, ...rest } = spawnOptions;
    const options: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], detached, ...rest };
    let child: ReturnType<typeof launchChild>;
    try { child = launchChild(command, args, options, seccomp, evidence?.fd); }
    catch (error) {
      return resolve({ ...beforeLaunch(backend), duration: Date.now() - startTime,
        stderr: error instanceof Error ? error.message : String(error) });
    }
    const { proc } = child;
    const info = evidence && proc.stdio[4] as import('node:stream').Readable | undefined;
    if (info) evidence?.observe(info);
    proc.stdout?.on('data', (data: Buffer) => stdout.append(data));
    proc.stderr?.on('data', (data: Buffer) => stderr.append(data));

    // A descendant can inherit the pipes and outlive its parent. Either
    // exit or cancellation can arrive first. Allow queued bytes to drain.
    const drainAfterExit = () => {
      if (!exited || (!aborted && !timedOut)) return;
      drain = setTimeout(() => {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        info?.destroy();
      }, 100);
    };
    proc.once('exit', () => { exited = true; drainAfterExit(); });
    const stop = (expired: boolean) => {
      if (timedOut || aborted) return;
      timedOut = expired;
      aborted = !expired;
      clearTimeout(timer);
      child.stop();
      drainAfterExit();
    };
    const abort = () => stop(false);
    const timer = setTimeout(() => stop(true), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener('abort', abort);
    };
    proc.on('close', (code, terminationSignal) => {
      cleanup();
      if (code === 127 && child.missing) return resolve(aborted ? beforeLaunch(backend) : {
        exitCode: 1, stdout: '', stderr: 'Command not found', duration: Date.now() - startTime,
        timedOut, backend, sandboxed: false,
      });
      const errors = stderr.text();
      if (aborted) return resolve({
        ...beforeLaunch(backend), stdout: stdout.text(), duration: Date.now() - startTime, sandboxed,
        stderr: errors + (errors && !errors.endsWith('\n') ? '\n' : '') + 'Command aborted by user',
      });
      const diagnostic =
        code === null && terminationSignal && !timedOut
          ? `${errors}${errors && !errors.endsWith('\n') ? '\n' : ''}[sandbox:${backend}] child terminated by ${terminationSignal}`
          : errors;
      resolve({
        exitCode: code ?? 1, stdout: stdout.text(), stderr: diagnostic,
        duration: Date.now() - startTime, timedOut, backend, sandboxed,
      });
    });
    proc.on('error', (err) => {
      // Drain a started child's pipes. A failed spawn has no child to wait for.
      if ((aborted || timedOut) && proc.pid !== undefined) return;
      cleanup();
      if (aborted) return resolve(beforeLaunch(backend));
      resolve({
        exitCode: 1, stdout: '', stderr: err.message, duration: Date.now() - startTime,
        timedOut, backend, sandboxed: false,
      });
    });
  });
}

function execUnsandboxed(
  command: string, args: string[], timeout: number, signal?: AbortSignal,
): Promise<OSSandboxResult> {
  return execWithTimeout(command, args, timeout, 'none', signal);
}

// ============================================================================
// Sandbox Mode — Codex-inspired workspace-write tiering
// ============================================================================

/**
 * Three sandbox tiers (mirrors Codex CLI sandboxing levels):
 * - 'read-only'         → all writes blocked; default for untrusted commands
 * - 'workspace-write'  → writes limited to git workspace root; .git/.codebuddy always read-only
 * - 'danger-full-access'→ no write restrictions (still uses network/syscall sandbox)
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/**
 * Detect the git workspace root by running `git rev-parse --show-toplevel`.
 * Falls back to `cwd` if not inside a git repository.
 */
export async function getWorkspaceRoot(cwd: string = process.cwd()): Promise<string> {
  return new Promise((resolve) => {
    const proc = spawn('git', withGitSafety(['rev-parse', '--show-toplevel'], cwd), {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    proc.stdout?.on('data', (d: Buffer) => { out += d.toString(); });
    proc.on('close', (code) => {
      const root = out.trim();
      resolve(code === 0 && root ? root : cwd);
    });
    proc.on('error', () => resolve(cwd));
  });
}

/**
 * Paths that are always read-only regardless of SandboxMode.
 * Writing to these directories could break version control, secrets, or the agent itself.
 */
const ALWAYS_READONLY_SUFFIXES = ['.git', '.codebuddy', '.agents', '.ssh', '.gnupg', '.aws'];

/**
 * Existing project metadata, at every depth. Do not follow directory symlinks
 * or traverse metadata or node_modules itself. Re-scan for each command: caching
 * would miss a directory added between turns.
 */
export function projectMetadataReadOnlyPaths(workspaceRoot: string): string[] {
  if (!fs.existsSync(workspaceRoot)) return [];
  const paths: string[] = [];
  const pending = [workspaceRoot];
  const realRoot = realPathOf(workspaceRoot);
  // Never expose an external profile by adding it as a new bind mount.
  const profile = sandboxProfilePath();
  if (profile) {
    const relative = exactPath(profile).relativeTo(realRoot);
    if (relative === null && restrictionPath(profile).inside(realRoot)) {
      throw new Error('Cannot safely locate the sandbox profile within the workspace');
    }
    if (relative === '') throw new Error('A profile cannot be a writable workspace root');
    if (relative !== null) paths.push(path.join(workspaceRoot, relative));
  }
  const topGit = path.join(workspaceRoot, '.git');
  while (pending.length > 0) {
    const directory = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const candidate = path.join(directory, entry.name);
      if (entry.name === '.codebuddy') {
        let real: string;
        try {
          real = realPathOf(candidate);
        } catch (err) {
          // If a sibling process removed a transient directory concurrently between
          // readdirSync and realpathSync, lstatSync fails with ENOENT as well; skip it.
          // A dangling symlink still exists per lstatSync and must be refused.
          try {
            fs.lstatSync(candidate);
          } catch {
            continue;
          }
          throw new Error('Project metadata resolves outside the workspace; refusing the sandbox mount', {
            cause: err,
          });
        }
        const relative = path.relative(realRoot, real);
        if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
          throw new Error('Project metadata resolves outside the workspace; refusing the sandbox mount');
        }
        paths.push(candidate);
      } else if (entry.name === '.git') {
        if (candidate !== topGit && !entry.isSymbolicLink()) {
          let real: string;
          try {
            real = realPathOf(candidate);
          } catch {
            continue;
          }
          const relative = path.relative(realRoot, real);
          if (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) {
            paths.push(candidate);
          }
        }
      } else if (entry.isDirectory()) {
        pending.push(candidate);
      }
    }
  }
  return [...new Set(paths)];
}

/** Keep an nvm-style Node installation visible without mounting its user HOME. */
function nodeRuntimeReadOnlyPaths(): string[] {
  if (process.platform !== 'linux' || path.basename(process.execPath) !== 'node') return [];
  try {
    const executable = realPathOf(process.execPath);
    const bin = path.dirname(executable);
    if (path.basename(bin) !== 'bin') return [executable];
    const paths = [bin];
    const npm = path.join(path.dirname(bin), 'lib', 'node_modules', 'npm');
    if (fs.existsSync(path.join(npm, 'bin', 'npm-cli.js'))) paths.push(npm);
    return paths;
  } catch {
    return [];
  }
}

/**
 * Build an `OSSandboxConfig` appropriate for the given `SandboxMode`.
 *
 * @param mode       - Desired sandbox tier
 * @param cwd        - Working directory (used to locate workspace root)
 * @param extraReadOnly  - Additional paths to mount read-only
 * @param extraReadWrite - Additional paths to mount read-write (ignored in read-only mode)
 */
export async function createSandboxConfigForMode(
  mode: SandboxMode,
  cwd: string = process.cwd(),
  extraReadOnly: string[] = [],
  extraReadWrite: string[] = []
): Promise<Partial<OSSandboxConfig>> {
  extraReadOnly = [...extraReadOnly, ...protectedUserDataPaths()];
  const rawWorkspaceRoot = await getWorkspaceRoot(cwd);
  const workspaceRoot =
    fs.existsSync(rawWorkspaceRoot)
      ? tryRealpathSync(rawWorkspaceRoot)
      : rawWorkspaceRoot;
  const workDir =
    fs.existsSync(cwd)
      ? tryRealpathSync(cwd)
      : cwd;

  const systemReadOnly = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', ...nodeRuntimeReadOnlyPaths()];

  if (mode === 'read-only') {
    const roots = resolveWorkspaceReadOnlyRoots(workspaceRoot);
    if (!Array.isArray(roots)) throw new Error(`Workspace sandbox read access refused: ${roots.error}`);
    return {
      mode,
      workDir,
      readOnlyPaths: [...systemReadOnly, workspaceRoot, ...extraReadOnly, ...roots],
      readWritePaths: [],
      allowNetwork: false,
      allowUnsandboxed: false,
    };
  }

  if (mode === 'workspace-write') {
    if (hasUncoveredUserDataLinks()) {
      throw new Error(`${USER_DATA_REFUSAL} The workspace sandbox cannot verify read-only coverage of every hard link.`);
    }
    const linkedGitRoots = resolveLinkedGitReadOnlyRoots(workspaceRoot);
    if (!Array.isArray(linkedGitRoots)) {
      throw new Error(`Workspace sandbox read access refused: ${linkedGitRoots.error}`);
    }
    const additionalWritable = resolveAdditionalWritableRoots(workspaceRoot);
    if (!Array.isArray(additionalWritable)) {
      throw new Error(`Workspace sandbox write access refused: ${additionalWritable.error}`);
    }
    const resolvedExtraRw: string[] = [];
    if (extraReadWrite.length > 0) {
      const validatedExtra = resolveAdditionalWritableRoots(workspaceRoot, {}, extraReadWrite);
      if (!Array.isArray(validatedExtra)) {
        throw new Error(`Workspace sandbox write access refused: ${validatedExtra.error}`);
      }
      resolvedExtraRw.push(...validatedExtra);
    }

    const writableRoots = [...new Set([workspaceRoot, ...additionalWritable, ...resolvedExtraRw])];
    const protectedPaths: string[] = [];
    for (const root of writableRoots) {
      for (const suffix of ALWAYS_READONLY_SUFFIXES) {
        protectedPaths.push(path.join(root, suffix));
      }
      protectedPaths.push(...projectMetadataReadOnlyPaths(root));
    }

    return {
      mode,
      workDir,
      readOnlyPaths: [
        ...systemReadOnly,
        ...protectedPaths,
        ...extraReadOnly,
        ...linkedGitRoots,
        ...linkedNodeModulesReadOnlyPaths(workspaceRoot),
      ],
      readWritePaths: writableRoots,
      allowNetwork: false,
      allowUnsandboxed: false,
    };
  }

  // danger-full-access — write anywhere, still sandbox network/syscalls
  return {
    mode,
    workDir,
    readOnlyPaths: [...systemReadOnly, ...extraReadOnly],
    readWritePaths: [workspaceRoot, '/', ...extraReadWrite],
    allowNetwork: true,
  };
}

/**
 * Convenience: create and initialize an OSSandbox pre-configured for the given mode.
 */
export async function createSandboxForMode(
  mode: SandboxMode,
  cwd?: string,
  extraReadOnly?: string[],
  extraReadWrite?: string[]
): Promise<OSSandbox> {
  const config = await createSandboxConfigForMode(mode, cwd, extraReadOnly, extraReadWrite);
  const sandbox = new OSSandbox(config);
  await sandbox.initialize();
  return sandbox;
}

// ============================================================================
// Singleton
// ============================================================================

let sandboxInstance: OSSandbox | null = null;

export function getOSSandbox(config?: Partial<OSSandboxConfig>): OSSandbox {
  if (!sandboxInstance) {
    sandboxInstance = new OSSandbox(config);
  }
  return sandboxInstance;
}

export function resetOSSandbox(): void {
  sandboxInstance = null;
}

// ============================================================================
// Exports
// ============================================================================

export type { OSSandboxConfig as OSConfig };
