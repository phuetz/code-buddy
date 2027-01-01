import { restrictionPath } from '../security/path-comparison.js';
import { credentialMounts } from '../security/secret-files.js';
import { workspaceSandboxMasks } from '../security/skill-executable-gate.js';
import type { ShellConfiguration } from '../utils/shell-configuration.js';
/**
 * Docker Sandbox Module
 *
 * Executes commands in isolated Docker containers for maximum security.
 * Provides filesystem isolation, network restrictions, and resource limits.
 */

import { execFile, execSync, spawn, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'node:string_decoder';
import { realPathOf, relativeInsideRoot } from '../security/protected-project-paths.js';
import { logger } from '../utils/logger.js';
import type { SandboxBackendInterface, SandboxExecOptions } from './sandbox-backend.js';
import { BoundedOutput, truncateOutput } from '../utils/bounded-output.js';
// Re-export SandboxExecResult to unify with the local SandboxResult shape
export type { SandboxExecOptions, SandboxExecResult } from './sandbox-backend.js';

// ============================================================================
// Types
// ============================================================================

export interface SandboxConfig {
  shell?: ShellConfiguration;
  /** Docker image to use */
  image: string;
  /** Host workspace, always mounted read-only (including future metadata names). */
  workspaceMount?: string;
  /** Preserve the host's absolute workspace path inside Linux containers. */
  preserveWorkspacePath: boolean;
  /** Scripts approved for this command, shown again inside a hidden folder. */
  visibleFiles?: string[];
  /** Compatibility only. The entire workspace bind is read-only. */
  workspaceReadOnly?: string[];
  /** Command timeout in ms */
  timeout: number;
  /** Maximum captured bytes per stdout/stderr stream */
  maxOutputSize: number;
  /** Memory limit (e.g., '512m') */
  memoryLimit: string;
  /** CPU limit (e.g., '1.0') */
  cpuLimit: string;
  /** Whether networking is enabled */
  networkEnabled: boolean;
  /** Whether the root filesystem is read-only */
  readOnly: boolean;
  /** Run with the current Unix uid/gid so generated files remain user-owned. */
  runAsHostUser: boolean;
  /** Extra environment variables passed as literal Docker argv entries. */
  environment: Record<string, string>;
  /** Additional host directories exposed read-only to the container. */
  readOnlyMounts?: DockerReadOnlyMount[];
  /** Ephemeral writable mount points, typically tool caches. */
  tmpfsMounts?: string[];
  /** Timezone override (IANA format e.g. 'America/New_York') — Native Engine v2026.3.8 alignment */
  timezone?: string;
}

export interface DockerReadOnlyMount {
  source: string;
  target: string;
}

export interface SandboxResult {
  success: boolean;
  output: string;
  error?: string;
  exitCode: number;
  durationMs: number;
  containerId?: string;
}

export interface DockerProbeOptions {
  /** Successful probe lifetime. Defaults to 30 seconds; 0 disables caching. */
  ttlMs?: number;
  /** Ignore a cached success while still joining an identical in-flight probe. */
  force?: boolean;
}

// ============================================================================
// Default Configuration
// ============================================================================

const DEFAULT_CONFIG: SandboxConfig = {
  image: 'node:22.13-slim',
  timeout: 30000,
  maxOutputSize: 1024 * 1024,
  memoryLimit: '512m',
  cpuLimit: '1.0',
  networkEnabled: false,
  readOnly: false,
  runAsHostUser: true,
  environment: {},
  preserveWorkspacePath: false,
};

const DEFAULT_DOCKER_PROBE_TTL_MS = 30_000;
const MAX_IMAGE_PROBE_CACHE_ENTRIES = 32;

interface PositiveProbeCacheEntry {
  expiresAt: number;
}

let availabilityProbeCache: { key: string; expiresAt: number } | null = null;
let availabilityProbeInFlight: { key: string; promise: Promise<boolean> } | null = null;
const imageProbeCache = new Map<string, PositiveProbeCacheEntry>();
const imageProbeInFlight = new Map<string, Promise<boolean>>();
let probeCacheGeneration = 0;

function dockerProbeContextKey(): string {
  return JSON.stringify([
    process.env.DOCKER_HOST || '',
    process.env.DOCKER_CONTEXT || '',
    process.env.DOCKER_TLS_VERIFY || '',
    process.env.DOCKER_CERT_PATH || '',
    process.env.DOCKER_CONFIG || '',
  ]);
}

function resolveProbeTtlMs(options: DockerProbeOptions): number {
  const ttlMs = options.ttlMs ?? DEFAULT_DOCKER_PROBE_TTL_MS;
  if (!Number.isFinite(ttlMs)) return DEFAULT_DOCKER_PROBE_TTL_MS;
  return Math.max(0, Math.min(300_000, Math.trunc(ttlMs)));
}

/** Defer the synchronous compatibility probe so concurrent callers can join it. */
function runSingleFlightProbe(probe: () => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    setImmediate(() => resolve(probe()));
  });
}

function pruneImageProbeCache(now: number): void {
  for (const [key, entry] of imageProbeCache) {
    if (entry.expiresAt <= now) imageProbeCache.delete(key);
  }
  while (imageProbeCache.size > MAX_IMAGE_PROBE_CACHE_ENTRIES) {
    const oldestKey = imageProbeCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    imageProbeCache.delete(oldestKey);
  }
}

// ============================================================================
// Docker Sandbox
// ============================================================================

interface ContainerIdentity {
  name: string;
  owner: string;
  confirmedId?: string;
}

interface Container extends ContainerIdentity {
  stop: () => Promise<boolean>;
}

const globalActiveContainers = new Set<Container>();
let processCleanupInstalled = false;

const cleanupOptions = {
  encoding: 'utf8',
  killSignal: 'SIGKILL',
  maxBuffer: 16 * 1024,
} as const;

function inspectArgs(container: ContainerIdentity): string[] {
  return [
    'inspect',
    '--type',
    'container',
    '--format',
    '{{.Id}} {{index .Config.Labels "codebuddy.owner"}} {{.Name}}',
    container.name,
  ];
}

type CleanupResult =
  | 'removed'
  | 'absent'
  | 'foreign'
  | 'creation not confirmed'
  | 'inspect failed'
  | 'rm failed'
  | 'timed out';

function finishedCleanup(result: CleanupResult): boolean {
  return result === 'removed' || result === 'absent' || result === 'foreign';
}

interface DockerReply {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

function missing(stderr: string): boolean {
  return /no such (container|object)\b/i.test(stderr);
}

// The same decision for every attempt, synchronous or not. A killed client
// can leave a creation in flight. Once seen, never switch to a different id.
function removalArgs(
  container: ContainerIdentity,
  info: DockerReply,
  allowMissing: boolean
): CleanupResult | string[] {
  if (info.timedOut) return 'timed out';
  if (!info.ok) {
    if (!missing(info.stderr)) return 'inspect failed';
    return container.confirmedId || allowMissing ? 'absent' : 'creation not confirmed';
  }
  const match = /^([a-f0-9]{64}) (.*) (\/\S+)$/.exec(info.stdout.trim());
  if (!match) return 'inspect failed';
  const [, id, owner, name] = match;
  if (
    !id ||
    owner !== container.owner ||
    name !== '/' + container.name ||
    (container.confirmedId && id !== container.confirmedId)
  )
    return 'foreign';
  container.confirmedId = id;
  return ['rm', '-f', id];
}

function removalResult(result: DockerReply): CleanupResult {
  if (result.timedOut) return 'timed out';
  return result.ok ? 'removed' : missing(result.stderr) ? 'absent' : 'rm failed';
}

function warnCleanup(container: ContainerIdentity, reason: string): void {
  logger.warn(`Docker cleanup failed for ${container.name}: ${reason}`);
}

const pollMs = 100;
const maxRetries = 3;
const maxPending = 100;

interface PendingCleanup extends ContainerIdentity {
  instance: symbol;
  retries: number;
  nextRetryAt: number;
}

// Keep identity data only, never the launcher, its buffers or the sandbox.
const pendingCleanup = new Set<PendingCleanup>();

function rememberCleanup({ name, owner, confirmedId }: ContainerIdentity, instance: symbol): void {
  if (pendingCleanup.size >= maxPending) {
    const oldest = pendingCleanup.values().next().value!;
    const evicted = Array.from(pendingCleanup).find((e) => e.retries >= maxRetries) ?? oldest;
    pendingCleanup.delete(evicted);
    warnCleanup(evicted, 'pending cleanup limit reached, giving up');
  }
  pendingCleanup.add({ name, owner, confirmedId, instance, retries: 0, nextRetryAt: 0 });
}

async function attemptCleanup(
  container: ContainerIdentity,
  deadline: number,
  allowMissing = false
): Promise<CleanupResult> {
  const run = (args: string[]) =>
    new Promise<DockerReply>((resolve) => {
      const timeout = deadline - Date.now();
      if (timeout <= 0) return resolve({ ok: false, stdout: '', stderr: '', timedOut: true });
      execFile('docker', args, { ...cleanupOptions, timeout }, (error, stdout, stderr) => {
        resolve({ ok: !error, stdout, stderr, timedOut: error?.killed });
      });
    });
  try {
    const args = removalArgs(container, await run(inspectArgs(container)), allowMissing);
    return Array.isArray(args) ? removalResult(await run(args)) : args;
  } catch {
    return 'timed out';
  }
}

async function removeContainer(
  container: ContainerIdentity,
  interrupted: boolean
): Promise<CleanupResult> {
  const deadline = Date.now() + 2000;
  let result: CleanupResult;
  do {
    result = await attemptCleanup(container, deadline, !interrupted);
    if (finishedCleanup(result)) break;
    const delay = Math.min(pollMs, deadline - Date.now());
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  } while (Date.now() < deadline);
  return result;
}

async function retryCleanup(instance?: symbol): Promise<number> {
  let count = 0;
  // One budget for the whole pass: a hung daemon must not hold Node open per entry.
  const deadline = Date.now() + 2000;
  for (const entry of pendingCleanup) {
    if (Date.now() >= deadline) break;
    if (
      (instance && entry.instance !== instance) ||
      entry.retries >= maxRetries ||
      Date.now() < entry.nextRetryAt
    )
      continue;
    entry.nextRetryAt = Infinity; // concurrent callers must not claim the same attempt
    const result = await attemptCleanup(entry, deadline);
    entry.retries++;
    entry.nextRetryAt = Date.now() + 500;
    if (result === 'removed') count++;
    if (!finishedCleanup(result) || !pendingCleanup.delete(entry)) continue;
    if (result === 'foreign') warnCleanup(entry, 'ownership not confirmed');
  }
  return count;
}

// Node cannot await promises on exit. Give each identity one turn per round.
function cleanupOnExit(): void {
  const deadline = Date.now() + 3000;
  const waiting = new Map<ContainerIdentity, CleanupResult>();
  for (const container of [...globalActiveContainers, ...pendingCleanup])
    waiting.set(container, 'timed out');
  for (const container of globalActiveContainers) void container.stop();
  const run = (args: string[]): DockerReply => {
    const timeout = Math.min(500, deadline - Date.now());
    if (timeout <= 0) return { ok: false, stdout: '', stderr: '', timedOut: true };
    try {
      const result = spawnSync('docker', args, { ...cleanupOptions, timeout });
      return {
        ok: result.status === 0,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
      };
    } catch {
      return { ok: false, stdout: '', stderr: '' };
    }
  };
  while (waiting.size && Date.now() < deadline) {
    for (const container of waiting.keys()) {
      if (Date.now() >= deadline) break;
      const args = removalArgs(container, run(inspectArgs(container)), false);
      const result = Array.isArray(args) ? removalResult(run(args)) : args;
      if (finishedCleanup(result)) {
        waiting.delete(container);
        if (result === 'foreign') warnCleanup(container, 'ownership not confirmed on exit');
      } else if (result !== 'timed out' || Date.now() < deadline) {
        // A truncated last turn must not hide a previous Docker diagnostic.
        waiting.set(container, result);
      }
    }
    const delay = Math.min(pollMs, deadline - Date.now());
    if (waiting.size && delay > 0)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
  for (const [container, reason] of waiting) warnCleanup(container, reason + ' on exit');
}

function installProcessCleanup(): void {
  if (processCleanupInstalled) return;
  processCleanupInstalled = true;
  process.once('exit', cleanupOnExit);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const onSignal = () => {
      if (process.listenerCount(signal) > 1) {
        void retryCleanup();
        for (const container of globalActiveContainers) void container.stop();
        return;
      }
      // Restore Node's default disposition only after synchronous cleanup.
      cleanupOnExit();
      process.off(signal, onSignal);
      process.kill(process.pid, signal);
    };
    // Observe existing once listeners before Node removes them.
    process.prependListener(signal, onSignal);
  }
}

export class DockerSandbox extends EventEmitter implements SandboxBackendInterface {
  readonly name = 'docker';
  private config: SandboxConfig;
  private activeContainers = new Map<string, Container>();
  private readonly instance = Symbol();

  constructor(config?: Partial<SandboxConfig>) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    // Install module-level cleanup the first time any DockerSandbox is
    // constructed so we don't pay the cost when Docker isn't used at all.
    installProcessCleanup();
  }

  /**
   * Check if Docker is available on the system.
   *
   * The sandbox only ever runs Linux images with Linux-only flags
   * (`--read-only`, `--tmpfs`, `--cap-drop`, `--pids-limit`), so a daemon in
   * Windows-containers mode (the default on Windows CI runners) is reported as
   * unavailable instead of failing every command with
   * "read-only mode is not supported for Windows containers".
   */
  static isAvailable(): boolean {
    try {
      const output = execSync('docker info --format {{.OSType}}', {
        stdio: 'pipe',
        timeout: 10000,
      });
      // Only an explicit Windows daemon degrades; an empty answer (older
      // daemons, partial output) keeps "daemon answered ⇒ available".
      return (
        String(output ?? '')
          .trim()
          .toLowerCase() !== 'windows'
      );
    } catch {
      // The format probe itself may be unsupported (a docker→podman shim
      // answers "can't evaluate field OSType", exit 125): fall back to the
      // historical liveness probe so such daemons stay available.
      try {
        execSync('docker info', { stdio: 'pipe', timeout: 10000 });
        return true;
      } catch {
        return false;
      }
    }
  }

  /**
   * Cached Docker daemon probe for hot command paths. Only successful probes
   * are cached, and a launcher failure invalidates that success immediately.
   */
  static async isAvailableCached(options: DockerProbeOptions = {}): Promise<boolean> {
    const key = dockerProbeContextKey();
    const now = Date.now();
    const ttlMs = resolveProbeTtlMs(options);
    if (
      !options.force &&
      availabilityProbeCache?.key === key &&
      availabilityProbeCache.expiresAt > now
    ) {
      return true;
    }
    if (availabilityProbeInFlight?.key === key) {
      return availabilityProbeInFlight.promise;
    }

    const generation = probeCacheGeneration;
    const promise = runSingleFlightProbe(() => DockerSandbox.isAvailable())
      .then((available) => {
        if (available && ttlMs > 0 && generation === probeCacheGeneration) {
          availabilityProbeCache = { key, expiresAt: Date.now() + ttlMs };
        }
        return available;
      })
      .finally(() => {
        if (availabilityProbeInFlight?.promise === promise) {
          availabilityProbeInFlight = null;
        }
      });
    availabilityProbeInFlight = { key, promise };
    return promise;
  }

  /** Check for a pre-built local image without pulling or invoking a shell. */
  static hasLocalImage(image: string): boolean {
    if (!image || image.includes('\0') || image.includes('\n') || image.includes('\r')) {
      return false;
    }
    try {
      const result = spawnSync('docker', ['image', 'inspect', image], {
        stdio: 'ignore',
        timeout: 10000,
      });
      return result.status === 0;
    } catch {
      return false;
    }
  }

  /** Cached, single-flight variant used by the workspace fallback selector. */
  static async hasLocalImageCached(
    image: string,
    options: DockerProbeOptions = {}
  ): Promise<boolean> {
    if (!image || image.includes('\0') || image.includes('\n') || image.includes('\r')) {
      return false;
    }
    const key = `${dockerProbeContextKey()}\0${image}`;
    const now = Date.now();
    const ttlMs = resolveProbeTtlMs(options);
    pruneImageProbeCache(now);
    if (!options.force && (imageProbeCache.get(key)?.expiresAt ?? 0) > now) {
      return true;
    }
    const inFlight = imageProbeInFlight.get(key);
    if (inFlight) return inFlight;

    const generation = probeCacheGeneration;
    const promise = runSingleFlightProbe(() => DockerSandbox.hasLocalImage(image))
      .then((available) => {
        if (available && ttlMs > 0 && generation === probeCacheGeneration) {
          imageProbeCache.delete(key);
          imageProbeCache.set(key, { expiresAt: Date.now() + ttlMs });
          pruneImageProbeCache(Date.now());
        }
        return available;
      })
      .finally(() => {
        if (imageProbeInFlight.get(key) === promise) imageProbeInFlight.delete(key);
      });
    imageProbeInFlight.set(key, promise);
    return promise;
  }

  /** Drop cached Docker assumptions after a daemon/launcher failure. */
  static invalidateProbeCache(image?: string): void {
    probeCacheGeneration++;
    availabilityProbeCache = null;
    availabilityProbeInFlight = null;
    imageProbeInFlight.clear();
    if (!image) {
      imageProbeCache.clear();
      return;
    }
    const suffix = `\0${image}`;
    for (const key of imageProbeCache.keys()) {
      if (key.endsWith(suffix)) imageProbeCache.delete(key);
    }
  }

  /**
   * Instance-level availability check (satisfies SandboxBackendInterface).
   */
  async isAvailable(): Promise<boolean> {
    return DockerSandbox.isAvailable();
  }

  /**
   * Execute a command in a sandboxed container.
   */
  async execute(
    command: string,
    opts?: Partial<SandboxConfig> | SandboxExecOptions
  ): Promise<SandboxResult> {
    return this.run(
      command,
      { ...this.config, ...opts },
      opts && 'signal' in opts ? opts.signal : undefined
    );
  }

  private run(
    command: string,
    config: SandboxConfig,
    signal?: AbortSignal,
    onData?: (data: Buffer) => void
  ): Promise<SandboxResult> {
    if (signal?.aborted) {
      return Promise.resolve({
        success: false,
        output: '',
        error: 'Command aborted by user',
        exitCode: 130,
        durationMs: 0,
      });
    }
    void retryCleanup();
    const name = `codebuddy-sandbox-${randomUUID()}`;
    const owner = randomUUID();
    const start = Date.now();
    const args = this.buildDockerArgs(name, config, command, owner);
    const stdout = new BoundedOutput(config.maxOutputSize);
    const stderr = new BoundedOutput(config.maxOutputSize);
    const proc = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    return new Promise((resolve) => {
      let reason: 'timeout' | 'abort' | undefined;
      let finished = false;
      let complete!: (removed: boolean) => void;
      const cleaned = new Promise<boolean>((done) => {
        complete = done;
      });
      const stop = (cause: 'timeout' | 'abort' = 'abort') => {
        if (!reason && !finished) {
          reason = cause;
          clearTimeout(timer);
          proc.kill('SIGKILL');
        }
        return cleaned;
      };
      const container: Container = { name, owner, stop };
      const timer = setTimeout(() => void stop('timeout'), config.timeout);
      const onAbort = () => {
        void stop();
      };

      const finish = async (code: number | null, error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const durationMs = Date.now() - start;
        if (error || code === 125) DockerSandbox.invalidateProbeCache(config.image);
        const interrupted = !!reason || code === null;
        // Only the explicit pre-connection failure rules out creation. A bare
        // 125 can also mean the daemon failed after creating the container.
        const unreachable =
          code === 125 &&
          !interrupted &&
          !stdout.retainedBytes &&
          /^docker: Cannot connect to the Docker daemon at [^\r\n]+\. Is the docker daemon running\?$/.test(
            stderr.text().trim()
          );
        const needsCleanup =
          !unreachable &&
          (!error || proc.pid !== undefined) &&
          (interrupted || code === 125 || code === 126 || code === 127);
        const outcome = needsCleanup ? await removeContainer(container, interrupted) : 'absent';
        const removed = outcome === 'removed' || outcome === 'absent';
        if (outcome === 'foreign') warnCleanup(container, 'ownership not confirmed');
        else if (!removed) rememberCleanup(container, this.instance);
        globalActiveContainers.delete(container);
        this.activeContainers.delete(name);
        complete(removed);
        this.emit('container:stopped', name);
        resolve({
          success: !reason && !error && code === 0,
          output: truncateOutput(stdout.text(), config.maxOutputSize),
          error:
            reason === 'abort'
              ? 'Command aborted by user'
              : reason === 'timeout'
                ? `Command timed out after ${config.timeout}ms`
                : error?.message ||
                  truncateOutput(stderr.text(), config.maxOutputSize) ||
                  undefined,
          exitCode: reason === 'abort' ? 130 : (code ?? 1),
          durationMs,
          containerId: name,
        });
      };

      proc.stdout.on('data', (data: Buffer) => {
        stdout.append(data);
        onData?.(data);
      });
      proc.stderr.on('data', (data: Buffer) => stderr.append(data));
      proc.once('close', (code) => void finish(code));
      proc.once('error', (error) => void finish(null, error));
      this.activeContainers.set(name, container);
      globalActiveContainers.add(container);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.emit('container:started', name);
      if (signal?.aborted) onAbort();
    });
  }

  async *executeStreaming(
    command: string,
    opts?: Partial<SandboxConfig> & Pick<SandboxExecOptions, 'signal'>
  ): AsyncGenerator<string, SandboxResult> {
    const config = { ...this.config, ...opts };
    const decoder = new StringDecoder('utf8');
    const controller = new AbortController();
    const signal = opts?.signal
      ? AbortSignal.any([controller.signal, opts.signal])
      : controller.signal;
    const chunks: string[] = [];
    let remaining = config.maxOutputSize;
    let wake: (() => void) | undefined;
    let done = false;
    const enqueue = (text: string) => {
      if (remaining > 0 && text) {
        const chunk = truncateOutput(text, remaining);
        remaining -= Buffer.byteLength(chunk);
        if (chunk) chunks.push(chunk);
      }
      wake?.();
    };
    const result = this.run(command, config, signal, (data) =>
      enqueue(decoder.write(data))
    ).finally(() => {
      done = true;
      enqueue(decoder.end());
    });
    try {
      while (!done || chunks.length) {
        if (chunks.length) yield chunks.shift()!;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
      return await result;
    } finally {
      if (!done) {
        controller.abort();
        await result;
      }
    }
  }

  async kill(containerId: string): Promise<boolean> {
    return this.activeContainers.get(containerId)?.stop() ?? false;
  }

  /** Retry only this instance's failed cleanups. The shared label is not ownership. */
  async prune(): Promise<number> {
    return retryCleanup(this.instance);
  }

  /**
   * Get list of active sandbox container names.
   */
  getActive(): string[] {
    return Array.from(this.activeContainers.keys());
  }

  /**
   * Cleanup all active containers.
   */
  async dispose(): Promise<void> {
    const containers = Array.from(this.activeContainers.keys());
    await Promise.all(containers.map((c) => this.kill(c)));
    void retryCleanup();
    this.removeAllListeners();
  }

  /**
   * Clean up resources (satisfies SandboxBackendInterface).
   */
  async cleanup(): Promise<void> {
    await this.dispose();
  }

  /**
   * Build docker run arguments.
   */
  private buildDockerArgs(
    containerName: string,
    config: SandboxConfig,
    command: string,
    owner: string
  ): string[] {
    const workspace = config.workspaceMount ? path.resolve(config.workspaceMount) : null;
    const containerWorkspace = workspace
      ? config.preserveWorkspacePath && process.platform !== 'win32'
        ? workspace
        : '/workspace'
      : null;
    const args = [
      'run',
      '--rm',
      '--name',
      containerName,
      '--label',
      'codebuddy-sandbox=true',
      '--label',
      `codebuddy.owner=${owner}`,
      '--init',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--pids-limit',
      '512',
      '-m',
      config.memoryLimit,
      '--cpus',
      config.cpuLimit,
    ];

    // A caller may intentionally select /tmp itself as the workspace. Docker
    // rejects two mounts with that exact destination, so in that one case the
    // bind mount supplies writable temporary storage instead of a tmpfs.
    if (containerWorkspace !== '/tmp') {
      args.push('--tmpfs', '/tmp:rw,nosuid,nodev,size=512m');
    }

    if (!config.networkEnabled) {
      args.push('--network', 'none');
    }

    if (config.readOnly) {
      args.push('--read-only');
    }

    if (
      config.runAsHostUser &&
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      typeof process.getgid === 'function'
    ) {
      args.push('--user', `${process.getuid()}:${process.getgid()}`);
    }

    const mounts: DockerReadOnlyMount[] = [];
    if (workspace && containerWorkspace) {
      if (config.workspaceMount!.includes('..') || workspace.includes('\0')) throw new Error('Invalid workspace mount path');
      // The entire bind is read-only, including all metadata below it.
      args.push('-v', `${workspace}:${containerWorkspace}:ro`, '-w', containerWorkspace);
      if (fs.existsSync(workspace)) mounts.push({ source: realPathOf(workspace), target: containerWorkspace });
    }

    for (const mount of config.readOnlyMounts ?? []) {
      const source = path.resolve(mount.source);
      const rawTarget = mount.target.replace(/\\/g, '/');
      if (
        !path.isAbsolute(rawTarget) ||
        rawTarget.includes('\0') ||
        rawTarget.split('/').includes('..') ||
        !fs.existsSync(source)
      ) {
        continue;
      }
      const target = path.posix.normalize(rawTarget);
      mounts.push({ source: realPathOf(source), target });
    }

    const destinations = new Set<string>();
    const hidden = credentialMounts(workspaceSandboxMasks(mounts.map(m => m.source)));
    for (const mount of mounts) {
      if (hidden.some(({ file }) => restrictionPath(mount.source).relativeTo(file) !== null)) {
        if (mount.target === containerWorkspace) throw new Error('A private path cannot be the Docker workspace');
        continue;
      }
      if (mount.target !== containerWorkspace) args.push('--mount', `type=bind,source=${mount.source},target=${mount.target},readonly`);
      for (const { file, directory } of hidden) {
        const relative = restrictionPath(file).relativeTo(mount.source);
        if (relative === null) continue;
        if (/[:,\\\r\n]/.test(relative)) throw new Error('Invalid Docker profile path or credential mount');
        const target = path.posix.join(mount.target, relative);
        if (destinations.has(target)) continue;
        destinations.add(target);
        if (directory) args.push('--tmpfs', target + ':ro,nosuid,nodev,noexec');
        else args.push('--mount', `type=bind,source=/dev/null,target=${target},readonly`);
      }
    }

    for (const file of config.visibleFiles ?? []) {
      const mount = mounts.find(m => relativeInsideRoot(m.source, file) !== null);
      const target = mount ? path.posix.join(mount.target, relativeInsideRoot(mount.source, file)!) : file;
      if (/[:,\\\r\n]/.test(target)) throw new Error('Invalid Docker script mount');
      args.push('--mount', `type=bind,source=${file},target=${target},readonly`);
    }

    for (const mountPoint of config.tmpfsMounts ?? []) {
      const target = mountPoint.replace(/\\/g, '/');
      if (!path.isAbsolute(target) || target.includes('\0') || target.split('/').includes('..')) {
        continue;
      }
      const ownership =
        process.platform !== 'win32' &&
        typeof process.getuid === 'function' &&
        typeof process.getgid === 'function'
          ? `,uid=${process.getuid()},gid=${process.getgid()}`
          : '';
      args.push('--tmpfs', `${path.posix.normalize(target)}:rw,nosuid,nodev,size=64m${ownership}`);
    }

    // Inject CODEBUDDY_CLI env vars so child processes know they're inside Code Buddy
    args.push('-e', `CODEBUDDY_CLI=${process.env.CODEBUDDY_CLI || '1'}`);
    if (process.env.CODEBUDDY_CLI_VERSION) {
      args.push('-e', `CODEBUDDY_CLI_VERSION=${process.env.CODEBUDDY_CLI_VERSION}`);
    }
    for (const [key, value] of Object.entries(config.environment ?? {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !value.includes('\0')) {
        args.push('-e', `${key}=${value}`);
      }
    }

    // Timezone override (Native Engine v2026.3.8 — CODEBUDDY_TZ env)
    const tz = config.timezone || process.env.CODEBUDDY_TZ;
    if (tz) {
      // Validate IANA timezone format (Continent/City)
      if (/^[A-Z][a-zA-Z]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?$/.test(tz)) {
        args.push('-e', `TZ=${tz}`);
      }
    }

    // End Docker option parsing before the configurable image name. This
    // prevents a value such as `--privileged` from being interpreted as a
    // daemon flag even though spawn() itself does not invoke a shell.
    const { executable, argsPrefix } = config.shell ?? { executable: 'sh', argsPrefix: ['-c'] };
    args.push('--', config.image, executable, ...argsPrefix, command);

    return args;
  }
}
