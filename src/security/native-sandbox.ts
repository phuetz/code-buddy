import { sandboxCredentialPaths, outermostHides, HOME_SECRET_NAMES } from './secret-files.js';
/**
 * Opt-in kernel confinement for shell commands (Bubblewrap / Landlock / seatbelt).
 *
 * Pure argv builders + injectable IO. When CODEBUDDY_NATIVE_SANDBOX is unset the
 * spawn argv is returned unchanged (no probe). When it is set and confinement
 * cannot be applied, the command is refused — never executed unsandboxed.
 */

import { canonicalViaExistingAncestor, pathSpelling, realPathOf, sandboxProfilePath } from './protected-project-paths.js';
import { exactPath, restrictionPath } from './path-comparison.js';
import { bubblewrapMasks, importedSkillRoots, workspaceSandboxMasks } from './skill-executable-gate.js';
import { spawnSync as realSpawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'child_process';
import { accessSync as realAccessSync, constants as fsConstants, existsSync as realExistsSync, lstatSync, statSync as realStatSync, mkdirSync as realMkdirSync, readFileSync as realReadFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';

export const NATIVE_SANDBOX_ENV = 'CODEBUDDY_NATIVE_SANDBOX';

export type NativeSandboxBackend = 'none' | 'bwrap' | 'landlock' | 'seatbelt';
export type RequestedNativeSandboxBackend = 'auto' | 'bwrap' | 'landlock' | 'seatbelt';

const OFF_TOKENS = new Set(['', '0', 'false', 'off', 'no', 'none', 'disabled']);

const DEFAULT_RO_ROOTS = ['/usr', '/bin', '/lib', '/lib64', '/sbin', '/proc', '/dev', '/opt', '/nix', '/snap'];
const FORBIDDEN_WRITABLE_ROOTS = [
  '/',
  '/etc',
  '/tmp',
  '/var',
  '/var/tmp',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
  '/root',
  '/home',
  '/Users',
];
export { HOME_SECRET_NAMES };

const LANDLOCK_ABI_PROBE = [
  'import ctypes,sys',
  "l=ctypes.CDLL('libc.so.6',use_errno=True)",
  'l.syscall.restype=ctypes.c_long',
  'print(int(l.syscall(444,None,0,1)))',
].join(';');

export interface NativeSandboxPolicy {
  projectRoot: string;
  /** When true (e.g. skill template bash injections), projectRoot and writableRoots stay read-only. */
  readOnlyProject?: boolean;
  /** Additional directories explicitly granted read-write access via --add-dir (after realpath validation). */
  writableRoots?: string[];
  /** Metadata/secret subpaths inside writable roots overlaid read-only after --bind. */
  protectedReadOnlyPaths?: string[];
  tmpDir: string;
  homeDir: string;
  chdir: string;
  network: boolean;
  hidePaths: string[];
  readOnlyRoots: string[];
  /** Container-runtime control sockets present on the host, masked with /dev/null (bwrap) or denied (seatbelt). */
  maskSockets?: string[];
  /** Scripts approved for this command, shown again inside a hidden folder. */
  visibleFiles?: string[];
  /** Subset of hidePaths that are regular files (bwrap cannot mount a tmpfs on a file: bind /dev/null). */
  hideFiles?: string[];
}

export interface NativeSandboxCapabilities {
  platform: NodeJS.Platform;
  bwrapPath: string | null;
  bwrapVersion: string | null;
  bwrapUsable: boolean;
  bwrapUnusableReason: string | null;
  landlockAbi: number | null;
  sandboxExecPath: string | null;
  pythonPath: string | null;
  recommended: NativeSandboxBackend;
  reason: string;
}

export interface ConfineSpawnInput {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  projectRoot?: string;
  network?: boolean;
  readOnlyProject?: boolean;
  visibleFiles?: string[];
}

export type ConfineSpawnResult =
  | { ok: true; file: string; args: string[]; env: NodeJS.ProcessEnv; backend: NativeSandboxBackend }
  | { ok: false; error: string };

type SpawnSyncFn = (
  command: string,
  args?: readonly string[],
  options?: SpawnSyncOptions,
) => SpawnSyncReturns<string | Buffer>;

export interface NativeSandboxIo {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: () => string;
  existsSync?: (target: string) => boolean;
  mkdirSync?: (target: string, options?: { recursive?: boolean }) => void;
  readFileSync?: (target: string, encoding: BufferEncoding) => string;
  spawnSync?: SpawnSyncFn;
  kernelRelease?: () => string;
  capabilities?: NativeSandboxCapabilities;
  helperPath?: string;
  realpathSync?: (target: string) => string;
  accessSync?: (target: string, mode?: number) => void;
  isDirectory?: (target: string) => boolean;
}

let additionalNativePaths: string[] = [];

/** CLI-owned grants (--add-dir); native backends retain their metadata and hidden-path restrictions. */
export function setNativeSandboxAdditionalPaths(paths: readonly string[]): void {
  additionalNativePaths = [...new Set(paths.map((root) => path.resolve(root)))];
}

export function addNativeSandboxAdditionalPath(dir: string): void {
  const resolved = path.resolve(dir);
  if (!additionalNativePaths.includes(resolved)) {
    additionalNativePaths.push(resolved);
  }
}

export function getNativeSandboxAdditionalPaths(): string[] {
  return [...additionalNativePaths];
}

let cachedCapabilities: NativeSandboxCapabilities | null = null;

export function isNativeSandboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[NATIVE_SANDBOX_ENV];
  if (raw == null) return false;
  return !OFF_TOKENS.has(raw.trim().toLowerCase());
}

export function requestedNativeSandboxBackend(
  env: NodeJS.ProcessEnv = process.env,
): RequestedNativeSandboxBackend {
  const raw = (env[NATIVE_SANDBOX_ENV] ?? '').trim().toLowerCase();
  if (raw === 'bwrap' || raw === 'bubblewrap') return 'bwrap';
  if (raw === 'landlock') return 'landlock';
  if (raw === 'seatbelt' || raw === 'sandbox-exec') return 'seatbelt';
  return 'auto';
}

export function clearNativeSandboxCache(): void {
  cachedCapabilities = null;
}

function findOnPath(cmd: string, env: NodeJS.ProcessEnv, existsSync: (p: string) => boolean): string | null {
  if (cmd.includes('/') || cmd.includes('\\')) {
    return existsSync(cmd) ? cmd : null;
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function spawnText(
  spawnSync: SpawnSyncFn,
  command: string,
  args: string[],
  timeout = 2000,
): { status: number | null; stdout: string; stderr: string } {
  try {
    const result = spawnSync(command, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      status: typeof result.status === 'number' ? result.status : null,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 1, stdout: '', stderr: message };
  }
}

function abiFromKernelRelease(release: string): number | null {
  const match = release.match(/^(\d+)\.(\d+)/);
  if (!match?.[1] || !match[2]) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  if (major < 5 || (major === 5 && minor < 13)) return null;
  if (major > 6 || (major === 6 && minor >= 12)) return 7;
  if (minor >= 10) return 6;
  if (minor >= 7) return 5;
  if (minor >= 5) return 4;
  if (minor >= 2) return 3;
  if (major === 5 && minor >= 19) return 2;
  return 1;
}

function probeLandlockAbi(io: Required<Pick<NativeSandboxIo, 'platform' | 'spawnSync' | 'kernelRelease' | 'existsSync' | 'readFileSync'>>, pythonPath: string | null): number | null {
  if (io.platform !== 'linux') return null;
  if (pythonPath) {
    const probed = spawnText(io.spawnSync, pythonPath, ['-c', LANDLOCK_ABI_PROBE], 2000);
    if (probed.status === 0) {
      const abi = Number.parseInt(probed.stdout.trim(), 10);
      if (Number.isInteger(abi) && abi >= 1) return abi;
    }
  }
  try {
    const kallsyms = io.readFileSync('/proc/kallsyms', 'utf8');
    if (kallsyms && !kallsyms.includes('landlock_create_ruleset')) {
      return abiFromKernelRelease(io.kernelRelease());
    }
  } catch {
    // /proc/kallsyms may be unreadable; kernel version is the fallback.
  }
  return abiFromKernelRelease(io.kernelRelease());
}

function probeBwrap(
  spawnSync: SpawnSyncFn,
  bwrapPath: string,
  existsSync: (p: string) => boolean,
): { usable: boolean; reason: string | null; version: string | null } {
  const versionRun = spawnText(spawnSync, bwrapPath, ['--version'], 1500);
  const version = versionRun.status === 0 ? versionRun.stdout.trim() || versionRun.stderr.trim() || null : null;
  const trueBin = existsSync('/bin/true') ? '/bin/true' : 'true';
  const probe = spawnText(
    spawnSync,
    bwrapPath,
    ['--unshare-user', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', trueBin],
    2000,
  );
  if (probe.status === 0) {
    return { usable: true, reason: null, version };
  }
  const detail = (probe.stderr || probe.stdout).trim() || `exit ${probe.status ?? 'unknown'}`;
  return { usable: false, reason: detail, version };
}

function resolveRecommended(caps: Omit<NativeSandboxCapabilities, 'recommended' | 'reason'>): Pick<NativeSandboxCapabilities, 'recommended' | 'reason'> {
  if (caps.platform === 'linux' && caps.bwrapUsable && caps.bwrapPath) {
    return { recommended: 'bwrap', reason: `bubblewrap ${caps.bwrapVersion || caps.bwrapPath} usable` };
  }
  if (caps.platform === 'linux' && caps.landlockAbi && caps.landlockAbi >= 1 && caps.pythonPath) {
    const bwrapNote = caps.bwrapPath
      ? `bubblewrap ${caps.bwrapPath} present but unusable (${caps.bwrapUnusableReason || 'probe failed'})`
      : 'bubblewrap not found';
    return {
      recommended: 'landlock',
      reason: `Landlock ABI ${caps.landlockAbi} usable; ${bwrapNote}`,
    };
  }
  if (caps.platform === 'darwin' && caps.sandboxExecPath) {
    return { recommended: 'seatbelt', reason: `sandbox-exec ${caps.sandboxExecPath} present` };
  }
  const parts: string[] = [];
  if (caps.platform === 'linux') {
    if (!caps.bwrapPath) parts.push('bubblewrap not found');
    else parts.push(`bubblewrap unusable (${caps.bwrapUnusableReason || 'probe failed'})`);
    if (!caps.landlockAbi) parts.push('Landlock ABI not detected');
    else if (!caps.pythonPath) parts.push(`Landlock ABI ${caps.landlockAbi} detected but python3 is missing`);
  } else if (caps.platform === 'darwin') {
    parts.push('sandbox-exec not found');
  } else {
    parts.push(`${caps.platform} has no Landlock/bubblewrap/seatbelt backend`);
  }
  return { recommended: 'none', reason: parts.join('; ') };
}

export function detectNativeSandboxCapabilities(io: NativeSandboxIo = {}): NativeSandboxCapabilities {
  if (io.capabilities) return io.capabilities;
  if (cachedCapabilities && !io.platform && !io.env && !io.spawnSync) {
    return cachedCapabilities;
  }
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const existsSync = io.existsSync ?? realExistsSync;
  const spawnSync = io.spawnSync ?? realSpawnSync;
  const readFileSync = io.readFileSync ?? realReadFileSync;
  const kernelRelease = io.kernelRelease ?? os.release;

  const bwrapPath = platform === 'linux' ? findOnPath('bwrap', env, existsSync) : null;
  const pythonPath =
    platform === 'linux'
      ? findOnPath('python3', env, existsSync) ?? findOnPath('python', env, existsSync)
      : null;
  const sandboxExecPath = platform === 'darwin' ? findOnPath('sandbox-exec', env, existsSync) : null;

  let bwrapUsable = false;
  let bwrapUnusableReason: string | null = null;
  let bwrapVersion: string | null = null;
  if (bwrapPath) {
    const probed = probeBwrap(spawnSync, bwrapPath, existsSync);
    bwrapUsable = probed.usable;
    bwrapUnusableReason = probed.reason;
    bwrapVersion = probed.version;
  } else if (platform === 'linux') {
    bwrapUnusableReason = 'bwrap not found on PATH';
  }

  const landlockAbi = probeLandlockAbi(
    { platform, spawnSync, kernelRelease, existsSync, readFileSync },
    pythonPath,
  );

  const partial = {
    platform,
    bwrapPath,
    bwrapVersion,
    bwrapUsable,
    bwrapUnusableReason,
    landlockAbi,
    sandboxExecPath,
    pythonPath,
  };
  const rec = resolveRecommended(partial);
  const caps: NativeSandboxCapabilities = { ...partial, ...rec };
  if (!io.platform && !io.env && !io.spawnSync) {
    cachedCapabilities = caps;
  }
  return caps;
}

export function formatDoctorLine(caps: NativeSandboxCapabilities): string {
  const enabledHint = `opt-in ${NATIVE_SANDBOX_ENV}=true (fail-closed if confinement cannot be applied)`;
  if (caps.recommended === 'none') {
    return `Native sandbox: unavailable — ${caps.reason}. ${enabledHint}`;
  }
  if (caps.recommended === 'bwrap') {
    const landlock = caps.landlockAbi ? `; Landlock ABI ${caps.landlockAbi}` : '';
    return `Native sandbox: bubblewrap ${caps.bwrapPath ?? 'bwrap'} usable${landlock}. ${enabledHint}`;
  }
  if (caps.recommended === 'landlock') {
    return `Native sandbox: ${caps.reason}. ${enabledHint}`;
  }
  return `Native sandbox: seatbelt (${caps.sandboxExecPath}). ${enabledHint}`;
}

export function buildBwrapArgv(policy: NativeSandboxPolicy, command: string[]): string[] {
  const argv: string[] = [
    '--die-with-parent',
    '--new-session',
    '--unshare-user',
    '--unshare-pid',
    '--unshare-uts',
    '--unshare-ipc',
    '--unshare-cgroup',
  ];
  if (!policy.network) argv.push('--unshare-net');
  argv.push('--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc');
  // Create mountpoints (including projects/HOME below /tmp) before sealing
  // the temporary root. Remounting /tmp is not recursive: project/add-dir binds
  // keep their own mount permissions, while unrelated host /tmp contents remain invisible.
  argv.push('--tmpfs', '/tmp');
  const projectBindFlag = policy.readOnlyProject ? '--ro-bind' : '--bind';
  argv.push(projectBindFlag, policy.projectRoot, policy.projectRoot);
  for (const writable of policy.writableRoots ?? []) {
    if (writable !== policy.projectRoot) {
      argv.push(projectBindFlag, writable, writable);
    }
  }
  // System roots are already covered by /; preserve the private /dev mount.
  for (const root of policy.readOnlyRoots.filter((root) => !DEFAULT_RO_ROOTS.includes(root))) {
    argv.push('--ro-bind', root, root);
  }
  for (const protectedPath of policy.protectedReadOnlyPaths ?? []) {
    argv.push('--ro-bind-try', protectedPath, protectedPath);
  }
  // Private scratch never writes back to the host, including metadata names.
  argv.push('--tmpfs', policy.tmpDir);
  const hideFiles = new Set(policy.hideFiles ?? []);
  argv.push(...bubblewrapMasks(policy.hidePaths.map(hide => [hide, !hideFiles.has(hide)]), policy.visibleFiles));
  // `--ro-bind / /` leaves the host's container-runtime sockets connectable (root on
  // the host). Mask exactly those files; /run itself stays visible (DNS needs it).
  for (const sock of policy.maskSockets ?? []) {
    argv.push('--ro-bind', '/dev/null', sock);
  }
  argv.push('--remount-ro', '/tmp');
  argv.push('--chdir', policy.chdir);
  argv.push('--setenv', 'TMPDIR', policy.tmpDir);
  argv.push('--', ...command);
  return argv;
}

function needsMasks(policy: NativeSandboxPolicy) {
  const grants = [policy.projectRoot, ...(policy.writableRoots ?? []), ...policy.readOnlyRoots];
  return policy.hidePaths.some(file => grants.some(root => restrictionPath(file).inside(root) || restrictionPath(root).inside(file)));
}

export function buildLandlockArgv(
  policy: NativeSandboxPolicy,
  command: string[],
  helperPath: string,
): string[] {
  if (needsMasks(policy)) throw new Error('Landlock cannot mask private paths in a granted tree.');
  const argv: string[] = [helperPath, '--project', policy.projectRoot, '--tmp', policy.tmpDir];
  for (const writable of policy.writableRoots ?? []) {
    if (writable !== policy.projectRoot) {
      argv.push('--project', writable);
    }
  }
  for (const root of policy.readOnlyRoots) {
    argv.push('--ro', root);
  }
  argv.push('--chdir', policy.chdir);
  if (policy.network) argv.push('--network');
  argv.push('--', ...command);
  return argv;
}

function seatbeltQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function buildSeatbeltProfile(policy: NativeSandboxPolicy): string {
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow file-read*)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow file-write* (literal "/dev/null"))',
    ...(policy.readOnlyProject ? [] : [`(allow file-write* (subpath ${seatbeltQuote(policy.projectRoot)}))`]),
    `(allow file-write* (subpath ${seatbeltQuote(policy.tmpDir)}))`,
  ];
  if (!policy.readOnlyProject) {
    for (const writable of policy.writableRoots ?? []) {
      if (writable !== policy.projectRoot) {
        lines.push(`(allow file-write* (subpath ${seatbeltQuote(writable)}))`);
      }
    }
  }
  for (const hide of policy.hidePaths) {
    lines.push(`(deny file-read* file-write* (subpath ${seatbeltQuote(hide)}))`);
  }
  for (const file of policy.visibleFiles ?? []) lines.push(`(allow file-read* (literal ${seatbeltQuote(file)}))`);
  lines.push('(deny file-write* (regex #"(^|/)\\.codebuddy(/|$)"))');
  if (policy.network) {
    lines.push('(allow network*)');
  }
  // Last rule wins: deny connecting to the container-runtime sockets even with the network open.
  for (const sock of policy.maskSockets ?? []) {
    lines.push(`(deny network-outbound (remote unix-socket (path-literal ${seatbeltQuote(sock)})))`);
    lines.push(`(deny file-read* file-write* (literal ${seatbeltQuote(sock)}))`);
  }
  return lines.join('\n');
}

export function buildSeatbeltArgv(profile: string, command: string[]): string[] {
  return ['-p', profile, ...command];
}

export function defaultSandboxHidePaths(homeDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    '/etc',
    // Imported skills: their scripts are inert data, never reachable from a confined shell (reprise 15).
    ...importedSkillRoots(env),
    ...sandboxCredentialPaths(homeDir, env),
  ];
}

function isForbiddenWritableRoot(resolved: string, homeDir: string): boolean {
  if (restrictionPath(resolved).same(path.parse(resolved).root)) return true;
  if (FORBIDDEN_WRITABLE_ROOTS.some(root => restrictionPath(resolved).same(root))) return true;
  if (restrictionPath(resolved).same(homeDir)) return true;
  for (const name of HOME_SECRET_NAMES) {
    const secret = path.join(homeDir, name);
    if (restrictionPath(resolved).inside(secret)) return true;
  }
  return false;
}

export function isUnsafeSandboxRoot(root: string, homeDir: string, io: NativeSandboxIo = {}): boolean {
  const realpath = io.realpathSync ?? realPathOf;
  const canonical = (target: string) => {
    try {
      return realpath(target);
    } catch {
      return canonicalViaExistingAncestor(target, realpath) ?? target;
    }
  };
  const lexHome = path.resolve(homeDir);
  const realHome = canonical(lexHome);
  const hideForms = [
    ...new Set(
      defaultSandboxHidePaths(homeDir, io.env ?? process.env).flatMap((h) => {
        const rh = path.resolve(h);
        return [rh, canonical(rh)];
      }),
    ),
  ];
  const resolved = path.resolve(root);
  const target = canonical(resolved);
  const profile = (io.env ?? process.env).CODEBUDDY_HOME?.trim();
  if (profile && restrictionPath(target).same(canonical(path.resolve(profile)))) return true;
  for (const candidate of [resolved, target]) {
    if (isForbiddenWritableRoot(candidate, lexHome) || isForbiddenWritableRoot(candidate, realHome)) {
      return true;
    }
    if (restrictionPath(lexHome).inside(candidate) || restrictionPath(realHome).inside(candidate)) {
      return true;
    }
    if (['/etc', '/run', '/var/run'].some((sys) => restrictionPath(sys).inside(candidate))) {
      return true;
    }
    if (hideForms.some((h) => restrictionPath(candidate).inside(h))) {
      return true;
    }
  }
  return false;
}

export function resolveLandlockHelperPath(existsSync: (p: string) => boolean = realExistsSync): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'landlock-confine.py'),
    path.join(here, '..', '..', 'src', 'security', 'landlock-confine.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Fixed locations of container-runtime control sockets (docker, containerd, podman, cri-o). */
export const KNOWN_RUNTIME_SOCKETS = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/run/containerd/containerd.sock',
  '/var/run/containerd/containerd.sock',
  '/run/podman/podman.sock',
  '/var/run/podman/podman.sock',
  '/run/crio/crio.sock',
  '/var/run/crio/crio.sock',
];

/** Per-user (rootless) sockets under XDG_RUNTIME_DIR or /run/user/<uid>. */
export function userRuntimeSockets(env: NodeJS.ProcessEnv = process.env, uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null): string[] {
  const dirs = new Set<string>();
  if (env.XDG_RUNTIME_DIR) dirs.add(env.XDG_RUNTIME_DIR);
  if (uid !== null) dirs.add(`/run/user/${uid}`);
  const out: string[] = [];
  for (const dir of dirs) {
    for (const rel of ['docker.sock', 'containerd/containerd.sock', 'podman/podman.sock', 'crio/crio.sock', 'docker/docker.sock']) {
      out.push(path.posix.join(dir, rel));
    }
  }
  return out;
}

/**
 * Sockets to mask: those that exist on the host, canonicalized (so /var/run/docker.sock
 * and /run/docker.sock are one mount), de-duplicated. Never throws.
 */
/**
 * Per-user session runtime directories (/run/user): they hold the session D-Bus
 * (`bus`, then `systemd-run --user` starts an unconfined unit), the ssh/gpg agents
 * (`keyring/ssh`, `gnupg/`), `systemd/private`. Nothing needed for name resolution
 * lives there (that is /run/systemd/resolve), so the whole directory is hidden.
 */
export function sessionRuntimeDirs(env: NodeJS.ProcessEnv = process.env, uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null): string[] {
  const dirs = new Set<string>(['/run/user', '/var/run/user']);
  if (env.XDG_RUNTIME_DIR) dirs.add(env.XDG_RUNTIME_DIR);
  if (uid !== null) dirs.add(`/run/user/${uid}`);
  return [...dirs];
}

/** Agent / bus sockets named by the environment or fixed system paths (outside /run/user). */
export function agentSocketsToMask(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = ['/run/dbus/system_bus_socket', '/var/run/dbus/system_bus_socket'];
  if (env.SSH_AUTH_SOCK) out.push(env.SSH_AUTH_SOCK);
  const dbus = env.DBUS_SESSION_BUS_ADDRESS?.match(/unix:(?:[^,;]*,)*path=([^,;]+)/)?.[1];
  if (dbus) out.push(dbus);
  return out;
}

export function runtimeSocketsToMask(io: NativeSandboxIo = {}): string[] {
  const existsSync = io.existsSync ?? realExistsSync;
  const realpath = io.realpathSync ?? realPathOf;
  const out = new Set<string>();
  for (const sock of [...KNOWN_RUNTIME_SOCKETS, ...userRuntimeSockets(io.env ?? process.env), ...agentSocketsToMask(io.env ?? process.env)]) {
    if (!existsSync(sock)) continue;
    try {
      out.add(realpath(sock));
    } catch {
      out.add(sock);
    }
  }
  return [...out];
}

function existingPaths(paths: string[], existsSync: (p: string) => boolean): string[] {
  return [...new Set(paths)].filter(item => item && existsSync(item));
}

const PROTECTED_ROOT_SUBPATHS = ['.git', '.codebuddy', '.agents', '.ssh', '.gnupg', '.aws'];

export function resolveLinkedGitReadOnlyRoots(
  cwd: string,
  io: NativeSandboxIo = {},
): string[] | { error: string } {
  const existsSync = io.existsSync ?? realExistsSync;
  const homedir = io.homedir ?? os.homedir;
  const homeDir = homedir();
  const projectRoot = path.resolve(cwd);
  if (isForbiddenWritableRoot(projectRoot, path.resolve(homeDir))) {
    return {
      error:
        `${NATIVE_SANDBOX_ENV} is set, but the working directory ${projectRoot} is not a safe writable root ` +
        `(home, /tmp, /etc and similar paths cannot be the sandbox project). The command was not executed.`,
    };
  }
  const realStat = io.isDirectory ?? ((target: string) => { try { return realStatSync(target).isDirectory(); } catch { return true; } });
  const isDirectory = (target: string) => realStat(target);
  const realpath = io.realpathSync ?? realPathOf;
  const canonical = (target: string) => { try { return realpath(target); } catch { return target; } };
  if (isUnsafeSandboxRoot(projectRoot, homeDir, io)) {
    return { error: 'Unsafe native sandbox project root; command was not executed.' };
  }
  const readFile = io.readFileSync ?? realReadFileSync;
  const gitRoots: string[] = [];
  // Read Git's linkage files, never run repository hooks or grant the main tree.
  const gitPointer = path.join(projectRoot, '.git');
  if (existsSync(gitPointer) && !isDirectory(gitPointer)) {
    try {
      if (!exactPath(canonical(gitPointer)).same(pathSpelling(gitPointer))) return { error: 'Symlinked Git linkage refused; command was not executed.' };
      const pointer = readFile(gitPointer, 'utf8').trim().match(/^gitdir: (.+)$/);
      if (!pointer?.[1]) return { error: 'Invalid worktree .git linkage; command was not executed.' };
      const gitDir = path.resolve(projectRoot, pointer[1]);
      if (isUnsafeSandboxRoot(gitDir, homeDir, io)) return { error: 'Unsafe Git metadata root; command was not executed.' };
      gitRoots.push(canonical(gitDir));
      const commonFile = path.join(gitDir, 'commondir');
      if (existsSync(commonFile)) {
        if (!exactPath(canonical(commonFile)).same(pathSpelling(commonFile))) return { error: 'Symlinked Git commondir refused; command was not executed.' };
        const common = readFile(commonFile, 'utf8').trim();
        if (!common) return { error: 'Empty Git commondir; command was not executed.' };
        const commonDir = path.resolve(gitDir, common);
        if (isUnsafeSandboxRoot(commonDir, homeDir, io)) return { error: 'Unsafe native sandbox root ' + commonDir + '; command was not executed.' };
        gitRoots.push(canonical(commonDir));
      }
    } catch {
      return { error: 'Cannot resolve worktree Git metadata; command was not executed.' };
    }
  }
  return [...new Set(gitRoots)];
}

export function resolveAdditionalWritableRoots(
  cwd: string,
  io: NativeSandboxIo = {},
  additionalPaths: readonly string[] = additionalNativePaths,
): string[] | { error: string } {
  const existsSync = io.existsSync ?? realExistsSync;
  const homedir = io.homedir ?? os.homedir;
  const homeDir = homedir();
  const projectRoot = path.resolve(cwd);
  if (isForbiddenWritableRoot(projectRoot, path.resolve(homeDir)) || isUnsafeSandboxRoot(projectRoot, homeDir, io)) {
    return { error: 'Unsafe native sandbox project root; command was not executed.' };
  }
  const isDirectory = io.isDirectory ?? ((target: string) => { try { return realStatSync(target).isDirectory(); } catch { return false; } });
  const realpath = io.realpathSync ?? realPathOf;
  const canonical = (target: string) => { try { return realpath(target); } catch { return target; } };
  const canonicalProject = canonical(projectRoot);
  const writable: string[] = [];
  for (const rawRoot of additionalPaths) {
    const resolved = path.resolve(rawRoot);
    if (isUnsafeSandboxRoot(resolved, homeDir, io)) {
      return { error: `Unsafe native sandbox root ${resolved}; command was not executed.` };
    }
    if (!existsSync(resolved) || !isDirectory(resolved)) {
      return { error: `Additional writable directory does not exist or is not a directory: ${resolved}` };
    }
    const target = canonical(resolved);
    if (isUnsafeSandboxRoot(target, homeDir, io)) {
      return { error: `Unsafe native sandbox root ${resolved}; command was not executed.` };
    }
    if (target !== canonicalProject) {
      writable.push(target);
    }
  }
  return [...new Set(writable)];
}

export function resolveWorkspaceReadOnlyRoots(
  cwd: string,
  io: NativeSandboxIo = {},
  additionalPaths: readonly string[] = additionalNativePaths,
): string[] | { error: string } {
  const linkedGitRoots = resolveLinkedGitReadOnlyRoots(cwd, io);
  if (!Array.isArray(linkedGitRoots)) return linkedGitRoots;
  const additionalRoots = resolveAdditionalWritableRoots(cwd, io, additionalPaths);
  if (!Array.isArray(additionalRoots)) return additionalRoots;
  return [...new Set([...linkedGitRoots, ...additionalRoots])];
}

export { outermostHides };

/** QA workspaces may share dependencies through a node_modules symlink. */
export function linkedNodeModulesReadOnlyPaths(workspaceRoot: string): string[] {
  try {
    const modules = path.join(workspaceRoot, 'node_modules');
    if (!lstatSync(modules).isSymbolicLink()) return [];
    const target = realPathOf(modules);
    // Never expose an arbitrary linked HOME or parent directory, and never grant write access to shared dependencies.
    return path.basename(target) === 'node_modules' && realStatSync(target).isDirectory() ? [target] : [];
  } catch {
    return [];
  }
}

export function buildDefaultPolicy(
  cwd: string,
  io: NativeSandboxIo = {},
  additionalPaths: readonly string[] = [],
  workDir = cwd,
): NativeSandboxPolicy | { error: string } {
  const linkedGitRoots = resolveLinkedGitReadOnlyRoots(cwd, io);
  if (!Array.isArray(linkedGitRoots)) return linkedGitRoots;
  const writableRoots = resolveAdditionalWritableRoots(cwd, io, additionalPaths);
  if (!Array.isArray(writableRoots)) return writableRoots;
  const existsSync = io.existsSync ?? realExistsSync;
  const homeDir = (io.homedir ?? os.homedir)();
  const isDirectory = io.isDirectory ?? ((target: string) => { try { return realStatSync(target).isDirectory(); } catch { return true; } });
  const realpath = io.realpathSync ?? realPathOf;
  const canonical = (target: string) => { try { return realpath(target); } catch { return target; } };
  const projectRoot = canonical(path.resolve(cwd));
  const tmpDir = path.join(projectRoot, '.codebuddy-native-sandbox-tmp');
  const env = io.env ?? process.env;
  const hides = [...workspaceSandboxMasks([path.parse(projectRoot).root, projectRoot, workDir, ...writableRoots, ...linkedGitRoots,
    ...linkedNodeModulesReadOnlyPaths(projectRoot)], homeDir, env, existsSync), '/etc', ...sessionRuntimeDirs(env)];
  // Real paths only: a mount cannot be created through `/var/run`, a link, or over a dangling link.
  const hidePaths = outermostHides(existingPaths(hides, existsSync).map(canonical));
  const protectedReadOnlyCandidates: string[] = [];
  if (!io.existsSync) {
    for (const root of [projectRoot, ...writableRoots]) {
      for (const suffix of PROTECTED_ROOT_SUBPATHS) {
        const candidate = path.join(root, suffix);
        if (realExistsSync(candidate)) {
          protectedReadOnlyCandidates.push(candidate);
        }
      }
    }
  }
  return {
    projectRoot,
    writableRoots,
    protectedReadOnlyPaths: [...new Set(protectedReadOnlyCandidates)],
    tmpDir,
    homeDir,
    chdir: projectRoot,
    network: false,
    hidePaths,
    hideFiles: hidePaths.filter((hide) => !isDirectory(hide)),
    readOnlyRoots: existingPaths([...DEFAULT_RO_ROOTS, ...linkedGitRoots], existsSync),
    // Sockets inside a hidden directory are already gone (and bwrap cannot mount inside a read-only tmpfs).
    maskSockets: runtimeSocketsToMask(io).filter((sock) => !hidePaths.some((hide) => sock === hide || sock.startsWith(`${hide}${path.sep}`))),
  };
}

const probeOkCache = new Set<string>();

/**
 * Probe from INSIDE the bubblewrap sandbox: a host container-runtime socket that is
 * still a socket there means the policy leaks it, so the command is refused. Only
 * sockets present on the host are probed; a clean result is cached per policy.
 */
export function probeRuntimeSocketsFromSandbox(
  bwrapPath: string,
  policy: NativeSandboxPolicy,
  io: NativeSandboxIo = {},
): { visible: string[] } | { error: string; mountFailed?: boolean } {
  const existsSync = io.existsSync ?? realExistsSync;
  const candidates = [...KNOWN_RUNTIME_SOCKETS, ...userRuntimeSockets(io.env ?? process.env)].filter((sock) => existsSync(sock));
  if (candidates.length === 0) return { visible: [] };
  // Guillemets simples du shell : pas de gabarit imbriqué ici, l'analyseur de code du catalogue
  // (src/catalog/status.ts) ne sait pas le lire et perdrait toute la suite du fichier.
  const shellQuote = (sock: string): string => "'" + sock.split("'").join("'\\''") + "'";
  const script = `for s in ${candidates.map(shellQuote).join(' ')}; do if [ -S "$s" ]; then echo "$s"; fi; done`;
  const argv = buildBwrapArgv({ ...policy, network: false }, ['/bin/sh', '-c', script]);
  const key = `${bwrapPath}\0${argv.join('\0')}`;
  if (probeOkCache.has(key)) return { visible: [] };
  const run = io.spawnSync ?? realSpawnSync;
  const result = run(bwrapPath, argv, { encoding: 'utf8', timeout: 5000 });
  if (result.error || result.status !== 0) {
    return { error: `the runtime-socket probe could not run (${result.error?.message ?? `exit ${result.status}: ${String(result.stderr ?? "").trim().slice(0, 160)}`}).`, mountFailed: !result.error && isBwrapMountFailure(String(result.stderr ?? '')) };
  }
  const visible = String(result.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (visible.length === 0) probeOkCache.add(key);
  return { visible };
}

/**
 * Landlock cannot restrict connect() on a pathname Unix socket (no filesystem right
 * covers it on current ABIs), so a reachable container-runtime socket would stay open.
 * Returns the known sockets that exist AND are writable (connectable) by this user.
 */
export function connectableRuntimeSockets(io: NativeSandboxIo = {}): string[] {
  const access = io.accessSync ?? realAccessSync;
  return runtimeSocketsToMask(io).filter((sock) => {
    try {
      access(sock, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function refusal(reason: string): Extract<ConfineSpawnResult, { ok: false }> {
  return {
    ok: false,
    error: `${NATIVE_SANDBOX_ENV} is set, but kernel confinement cannot be applied: ${reason} The command was not executed.`,
  };
}

function selectBackend(
  requested: RequestedNativeSandboxBackend,
  caps: NativeSandboxCapabilities,
): NativeSandboxBackend | { error: string } {
  const want = requested === 'auto' ? caps.recommended : requested;
  if (want === 'none') {
    return { error: `${caps.reason}.` };
  }
  if (want === 'bwrap' && !caps.bwrapUsable) {
    return {
      error: `bubblewrap is ${caps.bwrapPath ? 'present but unusable' : 'not available'} (${caps.bwrapUnusableReason || 'probe failed'}).`,
    };
  }
  if (want === 'landlock' && !(caps.landlockAbi && caps.landlockAbi >= 1 && caps.pythonPath)) {
    return {
      error: caps.pythonPath
        ? 'Landlock ABI is not available.'
        : 'python3 is required to apply Landlock and was not found.',
    };
  }
  if (want === 'seatbelt' && !caps.sandboxExecPath) {
    return { error: 'sandbox-exec is not available on this platform.' };
  }
  return want;
}

/**
 * A masked file can disappear between the inventory and the mounts (another process
 * cleans up a profile). bwrap then stops before running anything: take the inventory
 * again instead of refusing, a bounded number of times. Every attempt masks everything
 * its own inventory finds, and the last failure still refuses the command.
 */
export const SANDBOX_SETUP_ATTEMPTS = 3;

/** bwrap stopped while mounting: the command was never started. (\x27: the catalog scanner reads a bare quote as a string.) */
export function isBwrapMountFailure(stderr: string): boolean {
  return /^bwrap: Can\x27t (?:mkdir|bind mount|find source path|create file)\b/.test(stderr.trimStart());
}

export function confineSpawn(input: ConfineSpawnInput, io: NativeSandboxIo = {}): ConfineSpawnResult {
  for (let attempt = 1; ; attempt++) {
    const result = confineSpawnOnce(input, io);
    if (result.ok) return result;
    if (!result.mountFailed || attempt >= SANDBOX_SETUP_ATTEMPTS) return { ok: false, error: result.error };
    logger.debug('native-sandbox: the project changed during the setup, taking the inventory again');
  }
}

function confineSpawnOnce(input: ConfineSpawnInput, io: NativeSandboxIo): ConfineSpawnResult & { mountFailed?: boolean } {
  const flagEnv = io.env ?? process.env;
  if (!isNativeSandboxEnabled(flagEnv)) {
    return { ok: true, file: input.file, args: input.args, env: input.env, backend: 'none' };
  }

  const caps = detectNativeSandboxCapabilities(io);
  const selected = selectBackend(requestedNativeSandboxBackend(flagEnv), caps);
  if (typeof selected !== 'string') return refusal(selected.error);

  const policyOrError = buildDefaultPolicy(input.projectRoot ?? input.cwd, io, additionalNativePaths, input.cwd);
  if ('error' in policyOrError) {
    return { ok: false, error: policyOrError.error };
  }
  const realpath = io.realpathSync ?? realPathOf;
  const resolvedCwd = path.resolve(input.cwd);
  let canonicalCwd = resolvedCwd;
  try {
    canonicalCwd = realpath(resolvedCwd);
  } catch {
    canonicalCwd = resolvedCwd;
  }
  const policy: NativeSandboxPolicy = {
    ...policyOrError,
    readOnlyProject: input.readOnlyProject ?? false,
    network: input.network ?? false,
    chdir: canonicalCwd,
    ...(input.visibleFiles?.length && { visibleFiles: input.visibleFiles }),
  };

  // This optional launcher does not use OSSandbox's Linux creation broker.
  // Landlock grants a whole tree and cannot carve a profile out of it.
  try {
    const profile = sandboxProfilePath(flagEnv);
    if (profile && [policy.projectRoot, ...(policy.writableRoots ?? [])].some(root => restrictionPath(profile).inside(root))) {
      const hidden = policy.hidePaths.some(hide => exactPath(profile).inside(hide));
      if (selected === 'landlock' || (selected === 'bwrap' && !hidden)) {
        return refusal('cannot isolate the configured profile within the workspace.');
      }
      if (selected === 'seatbelt' && !hidden) policy.hidePaths.push(profile);
    }
  } catch { return refusal('cannot resolve the configured profile.'); }

  if (selected === 'landlock' && needsMasks(policy)) return refusal('Landlock cannot mask private paths in a granted tree.');

  const mkdirSync = io.mkdirSync ?? realMkdirSync;
  try {
    mkdirSync(policy.tmpDir, { recursive: true });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return refusal(`could not create dedicated TMPDIR ${policy.tmpDir} (${message}).`);
  }

  const nextEnv: NodeJS.ProcessEnv = {
    ...input.env,
    TMPDIR: policy.tmpDir,
    TMP: policy.tmpDir,
    TEMP: policy.tmpDir,
  };
  const command = [input.file, ...input.args];

  if (selected === 'bwrap') {
    const bwrapPath = caps.bwrapPath;
    if (!bwrapPath) return refusal('bubblewrap path missing after a successful probe.');
    const probe = probeRuntimeSocketsFromSandbox(bwrapPath, policy, io);
    if ('error' in probe) return { ...refusal(probe.error), ...(probe.mountFailed && { mountFailed: true }) };
    if (probe.visible.length > 0) {
      return refusal(`a host container runtime socket is reachable from the sandbox (${probe.visible.join(', ')}), which is root on the host.`);
    }
    logger.debug('native-sandbox: wrapping with bubblewrap');
    return { ok: true, file: bwrapPath, args: buildBwrapArgv(policy, command), env: nextEnv, backend: 'bwrap' };
  }

  if (selected === 'landlock') {
    const pythonPath = caps.pythonPath;
    const helperPath = io.helperPath ?? resolveLandlockHelperPath(io.existsSync ?? realExistsSync);
    if (!pythonPath) return refusal('python3 is required to apply Landlock.');
    if (!helperPath) return refusal('Landlock helper landlock-confine.py is missing.');
    const open = connectableRuntimeSockets(io);
    if (open.length > 0) {
      return refusal(
        `the Landlock backend cannot block connections to the container runtime socket ${open.join(', ')}, which this user can write to (root on the host). ` +
        `Use ${NATIVE_SANDBOX_ENV}=bwrap (it masks these sockets), or remove the user from the docker group / stop the runtime. No other backend was substituted.`,
      );
    }
    logger.debug('native-sandbox: wrapping with Landlock helper');
    return {
      ok: true,
      file: pythonPath,
      args: buildLandlockArgv(policy, command, helperPath),
      env: nextEnv,
      backend: 'landlock',
    };
  }

  const sandboxExecPath = caps.sandboxExecPath;
  if (!sandboxExecPath) return refusal('sandbox-exec path missing.');
  logger.debug('native-sandbox: wrapping with sandbox-exec');
  return {
    ok: true,
    file: sandboxExecPath,
    args: buildSeatbeltArgv(buildSeatbeltProfile(policy), command),
    env: nextEnv,
    backend: 'seatbelt',
  };
}
