/**
 * Reliable service lifecycle (CODEBUDDY_SERVICE_RELIABILITY, Linux systemd).
 *
 * - States `starting → ready → stopping → stopped`, or `failed`, persisted
 *   atomically to a JSON file so an operator (or the next start) can see how the
 *   previous process ended.
 * - `READY=1` is sent only after every boot hook resolved.
 * - `WATCHDOG=1` is sent from the main event loop: a frozen loop sends nothing.
 *   An optional health probe can also withhold the pulse (e.g. a turn stuck
 *   beyond its own timeout), so systemd's watchdog restarts the service.
 * - Stop is bounded: drain + cleanup always finish before systemd's
 *   `TimeoutStopSec`, and cleanup runs even if a notification fails.
 */

import { randomUUID } from 'node:crypto';
import { PrivateOutputError } from '../security/private-output.js';
import { logger } from '../utils/logger.js';
import { readJsonAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import { claimSignalHandling } from '../utils/graceful-shutdown.js';
import { NOTIFY_ENV_KEYS, SystemdNotifier, watchdogIntervalMs, type NotifySender } from './systemd-notifier.js';

export type ServiceState = 'starting' | 'ready' | 'failed' | 'stopping' | 'stopped';

/**
 * Boot hook contract (used by brique 4 for durable resumption): resolve only
 * once the resumed work is consistent and the service may announce READY;
 * reject to refuse the start (state `failed`, non-zero exit, systemd restart
 * policy applies). Hooks run sequentially, before READY=1, inside
 * TimeoutStartSec.
 */
export type ServiceBootHook = () => Promise<void>;

export interface ServiceStateRecord {
  schema: 1;
  service: string;
  state: ServiceState;
  pid: number;
  startId: string;
  updatedAt: string;
  error?: string;
  /** Previous record when the previous process did not end cleanly. */
  previous?: Omit<ServiceStateRecord, 'previous'>;
}

export interface ReliableServiceOptions {
  name: string;
  /** JSON state file (written atomically, owner-only). */
  statePath: string;
  notifier?: NotifySender;
  /** Heartbeat period; default half of systemd's WATCHDOG_USEC (none if unset). */
  heartbeatMs?: number;
  /** Withhold WATCHDOG=1 while this returns false. */
  isHealthy?: () => boolean;
  /** Upper bound for cleanup on stop (default 5 s). */
  cleanupTimeoutMs?: number;
  now?: () => Date;
}

const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStateRecord(value: unknown): value is ServiceStateRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ServiceStateRecord>;
  return record.schema === 1 && typeof record.state === 'string' && typeof record.pid === 'number';
}

/** Read a persisted service state, `undefined` when absent or invalid. */
export async function readServiceState(statePath: string): Promise<ServiceStateRecord | undefined> {
  const value = await readJsonAtomic<ServiceStateRecord | null>(statePath, null, { isValid: isStateRecord });
  return value ?? undefined;
}

/** Resolve after `ms`, or never when `ms` is not finite. The timer never keeps the process alive. */
function delay(ms: number): { promise: Promise<'timeout'>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
    timer.unref();
  });
  return { promise, cancel: () => { if (timer) clearTimeout(timer); } };
}

export class ReliableService {
  readonly startId = randomUUID();
  readonly pid = process.pid;
  state: ServiceState = 'starting';
  previous?: Omit<ServiceStateRecord, 'previous'>;
  readonly name: string;
  private readonly statePath: string;
  private readonly notifier: NotifySender;
  private readonly heartbeatMs: number | undefined;
  private readonly isHealthy: (() => boolean) | undefined;
  private readonly cleanupTimeoutMs: number;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private sending = false;
  private unhealthyLogged = false;
  private stopping: Promise<ServiceState> | undefined;
  private lastError: string | undefined;
  /** Set once `assertAvailable` passed: no STOPPING=1 through a missing notifier. */
  private notifierAvailable = false;

  constructor(options: ReliableServiceOptions) {
    this.name = options.name;
    this.statePath = options.statePath;
    this.heartbeatMs = options.heartbeatMs ?? watchdogIntervalMs();
    if (options.notifier) {
      this.notifier = options.notifier;
    } else {
      // Keep the channel for this service only, then unset it like
      // sd_notify(unset_environment=1): with NotifyAccess=all, a child that
      // inherited NOTIFY_SOCKET could report READY/WATCHDOG for a frozen parent.
      this.notifier = new SystemdNotifier({ ...process.env });
      for (const key of NOTIFY_ENV_KEYS) delete process.env[key];
    }
    this.isHealthy = options.isHealthy;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  private record(): ServiceStateRecord {
    return {
      schema: 1,
      service: this.name,
      state: this.state,
      pid: this.pid,
      startId: this.startId,
      updatedAt: this.now().toISOString(),
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.previous ? { previous: this.previous } : {}),
    };
  }

  private async persist(): Promise<void> {
    await writeJsonAtomic(this.statePath, this.record());
  }

  /** Persist without letting a write failure hide the stop path. */
  private async persistQuietly(): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      logger.error(`[service:${this.name}] cannot persist state ${this.state}: ${message(error)}`);
    }
  }

  /**
   * Refuse without systemd, record `starting`, run the boot hooks, then send
   * READY=1 and start the heartbeat. Any failure leaves the state `failed` and
   * rethrows: the caller must stop and exit non-zero.
   */
  async start(hooks: ServiceBootHook | ServiceBootHook[] = []): Promise<void> {
    const prior = await readServiceState(this.statePath);
    if (prior && prior.state !== 'stopped' && prior.state !== 'failed' && prior.pid !== this.pid) {
      const { previous: _ignored, ...rest } = prior;
      this.previous = rest;
      logger.warn(`[service:${this.name}] previous process ${prior.pid} ended in state ${prior.state} without a clean stop`);
    }
    this.state = 'starting';
    try {
      await this.persist();
      await this.notifier.assertAvailable();
      this.notifierAvailable = true;
      for (const hook of Array.isArray(hooks) ? hooks : [hooks]) {
        await hook();
      }
      await this.notifier.send(['READY=1', `STATUS=${this.name} ready`]);
      this.state = 'ready';
      await this.persist();
      this.startHeartbeat();
    } catch (error) {
      this.stopHeartbeat();
      this.state = 'failed';
      this.lastError = message(error);
      await this.persistQuietly();
      throw error;
    }
  }

  private startHeartbeat(): void {
    if (!this.heartbeatMs) return;
    this.timer = setInterval(() => this.pulse(), this.heartbeatMs);
    this.timer.unref();
  }

  private pulse(): void {
    if (this.sending || this.state !== 'ready') return;
    if (this.isHealthy && !this.isHealthy()) {
      if (!this.unhealthyLogged) {
        logger.error(`[service:${this.name}] health probe failed; withholding WATCHDOG=1 so systemd restarts the service`);
        this.unhealthyLogged = true;
      }
      return;
    }
    this.unhealthyLogged = false;
    this.sending = true;
    void this.notifier.send(['WATCHDOG=1'])
      .catch((error: unknown) => logger.error(`[service:${this.name}] watchdog notification failed: ${message(error)}`))
      .finally(() => { this.sending = false; });
  }

  private stopHeartbeat(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Bounded, idempotent stop: STOPPING=1, then `cleanup` limited to
   * `cleanupTimeoutMs`. Ends `stopped`, or `failed` when a cause is given, the
   * cleanup throws or overruns. Never throws; returns the final state.
   */
  stop(cleanup: () => Promise<void>, cause?: unknown): Promise<ServiceState> {
    this.stopping ??= this.doStop(cleanup, cause);
    return this.stopping;
  }

  private async doStop(cleanup: () => Promise<void>, cause?: unknown): Promise<ServiceState> {
    this.stopHeartbeat();
    if (cause !== undefined) this.lastError = message(cause);
    const failedBefore = this.state === 'failed' || cause !== undefined;
    this.state = 'stopping';
    await this.persistQuietly();
    if (this.notifierAvailable) {
      try {
        await this.notifier.send(['STOPPING=1', `STATUS=${this.name} stopping`]);
      } catch (error) {
        logger.error(`[service:${this.name}] STOPPING notification failed: ${message(error)}`);
      }
    }
    let cleanupFailed = false;
    const limit = delay(this.cleanupTimeoutMs);
    try {
      const outcome = await Promise.race([cleanup().then(() => 'done' as const), limit.promise]);
      if (outcome === 'timeout') {
        cleanupFailed = true;
        this.lastError ??= `cleanup exceeded ${this.cleanupTimeoutMs} ms`;
        logger.error(`[service:${this.name}] cleanup exceeded ${this.cleanupTimeoutMs} ms`);
      }
    } catch (error) {
      cleanupFailed = true;
      this.lastError ??= message(error);
      logger.error(`[service:${this.name}] cleanup failed: ${message(error)}`);
    } finally {
      limit.cancel();
    }
    this.state = failedBefore || cleanupFailed ? 'failed' : 'stopped';
    await this.persistQuietly();
    return this.state;
  }
}

export interface ProcessSignals {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  removeListener(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

export interface RunReliableServiceOptions {
  service: ReliableService;
  /** Boot hooks, before READY=1. */
  boot: ServiceBootHook | ServiceBootHook[];
  /** Called after all boot steps and the service readiness transition succeed. */
  onReady?: () => void;
  onBootFailure?: (error: unknown) => Promise<void>;
  /** The service's work: resolves once it ended normally, rejects on a fatal failure. */
  run: () => Promise<unknown>;
  /** Ask `run` to finish (stop loops, abort turns and their children). */
  requestStop: () => void;
  /** Release resources (servers, timers, PID file). Bounded by the service. */
  cleanup: () => Promise<void>;
  /** Upper bound for `run` to settle once a stop was requested (default 10 s). */
  drainTimeoutMs?: number;
  signals?: NodeJS.Signals[];
  processSignals?: ProcessSignals;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;

/**
 * Run a service under the reliable lifecycle and return its exit code:
 * 0 after a clean stop, 78 after a private output refusal during boot,
 * 1 after another refused start, a fatal failure, or a stop that overran its bounds.
 * Drain (10 s) + cleanup (5 s) stay below the unit's
 * TimeoutStopSec=20. The caller exits with the returned code.
 */
export async function runReliableService(options: RunReliableServiceOptions): Promise<number> {
  const { service } = options;
  const signals = options.signals ?? ['SIGTERM', 'SIGINT'];
  const target = options.processSignals ?? process;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  let stopRequested = false;
  let notifyStop: (() => void) | undefined;
  const stopSignal = new Promise<void>((resolve) => { notifyStop = resolve; });
  const requestStop = (): void => {
    if (stopRequested) return;
    stopRequested = true;
    try {
      options.requestStop();
    } catch (error) {
      logger.error(`[service] stop request failed: ${message(error)}`);
    }
    notifyStop?.();
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    logger.info(`[service] ${signal} received, stopping`);
    requestStop();
  };
  for (const signal of signals) target.on(signal, onSignal);
  // On the real process, the CLI's global shutdown manager also listens to these
  // signals and would `process.exit` within milliseconds, before the drain, the
  // STOPPING=1 notification and the final state. The service owns the stop.
  const releaseSignals = options.processSignals ? undefined : claimSignalHandling(service.name);

  try {
    try {
      await service.start(options.boot);
    } catch (error) {
      logger.error(`[service] start refused: ${message(error)}`);
      await options.onBootFailure?.(error);
      requestStop();
      await service.stop(options.cleanup, error);
      // Match the CLI bootstrap: systemd must not retry a private storage refusal.
      return error instanceof PrivateOutputError ? 78 : 1;
    }
    // A signal received during the boot: the work was never started, so it has
    // nothing to drain and must not start now.
    if (stopRequested) {
      return (await service.stop(options.cleanup)) === 'stopped' ? 0 : 1;
    }

    options.onReady?.();
    let fatal: unknown;
    let drainOverrun = false;
    const running = options.run().then(
      () => undefined,
      (error: unknown) => { fatal = error ?? new Error('service run failed'); },
    );
    await Promise.race([running, stopSignal]);
    if (fatal === undefined && stopRequested) {
      const limit = delay(drainTimeoutMs);
      const outcome = await Promise.race([running.then(() => 'done' as const), limit.promise]);
      limit.cancel();
      if (outcome === 'timeout') {
        drainOverrun = true;
        logger.error(`[service] work did not settle within ${drainTimeoutMs} ms after the stop request`);
      }
    }
    if (fatal !== undefined) {
      logger.error(`[service] fatal failure: ${message(fatal)}`);
      requestStop();
    }
    const cause = fatal ?? (drainOverrun ? new Error(`stop drain exceeded ${drainTimeoutMs} ms`) : undefined);
    const finalState = await service.stop(options.cleanup, cause);
    return finalState === 'stopped' ? 0 : 1;
  } finally {
    for (const signal of signals) target.removeListener(signal, onSignal);
    releaseSignals?.();
  }
}
