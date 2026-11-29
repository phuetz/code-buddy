/**
 * `autonomy run --watch` under CODEBUDDY_SERVICE_RELIABILITY.
 *
 * The daemon is built inside the boot (READY=1 only once the loop exists), the
 * systemd watchdog heartbeat is withheld when a tick outlives its bound, and a
 * stop cancels the running turn (its process group included) instead of waiting
 * for it. The caller exits with the returned code.
 */

import type { DaemonRunSummary, FleetAutonomousDaemon } from './autonomous-daemon.js';
import { ReliableService, runReliableService, type ProcessSignals } from './reliable-service.js';
import type { NotifySender } from './systemd-notifier.js';

export const AUTONOMY_SERVICE_NAME = 'codebuddy-autonomy';

/**
 * Longest legitimate tick: an agent turn (10 min) plus its verify gate
 * (10 min), with margin. Past it, the tick is considered frozen.
 */
export const AUTONOMY_MAX_TICK_MS = 25 * 60_000;

export interface AutonomyServiceOptions {
  statePath: string;
  /** Builds the daemon; `signal` aborts when the service is asked to stop. */
  init: (signal: AbortSignal) => Promise<FleetAutonomousDaemon>;
  maxTicks?: number;
  /** Closes the run journal; receives the summary when the daemon returned one. */
  finish: (summary: DaemonRunSummary | undefined) => Promise<void> | void;
  /** Called once when the stop is requested (operator message). */
  onStopRequested?: () => void;
  maxTickMs?: number;
  notifier?: NotifySender;
  heartbeatMs?: number;
  drainTimeoutMs?: number;
  processSignals?: ProcessSignals;
}

export async function runAutonomyService(options: AutonomyServiceOptions): Promise<number> {
  const controller = new AbortController();
  const maxTickMs = options.maxTickMs ?? AUTONOMY_MAX_TICK_MS;
  let daemon: FleetAutonomousDaemon | undefined;
  let summary: DaemonRunSummary | undefined;

  const service = new ReliableService({
    name: AUTONOMY_SERVICE_NAME,
    statePath: options.statePath,
    ...(options.notifier ? { notifier: options.notifier } : {}),
    ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    isHealthy: () => (daemon?.currentTickAgeMs() ?? 0) < maxTickMs,
  });

  return runReliableService({
    service,
    boot: async () => {
      daemon = await options.init(controller.signal);
    },
    run: async () => {
      if (!daemon) throw new Error('autonomy daemon was not initialised');
      summary = await daemon.run(options.maxTicks !== undefined ? { maxTicks: options.maxTicks } : {});
    },
    requestStop: () => {
      options.onStopRequested?.();
      daemon?.stop();
      controller.abort();
    },
    cleanup: async () => {
      await options.finish(summary);
    },
    ...(options.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
    ...(options.processSignals ? { processSignals: options.processSignals } : {}),
  });
}
