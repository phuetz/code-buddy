/**
 * `daemon __run__` under CODEBUDDY_SERVICE_RELIABILITY.
 *
 * Boot (before READY=1): claim the PID file, start the local API server, start
 * the cron wiring. Any of them failing refuses the start (exit 78 for private output, otherwise 1, state
 * `failed`) instead of leaving a half-alive daemon. After READY, the server
 * failing or closing on its own is fatal; a SIGTERM stops the cron scheduler,
 * closes the server and releases the PID file within the bounded cleanup. The
 * watchdog heartbeat is withheld while the server is not listening.
 *
 * An HTTP request still in flight at the stop (a long agent turn on /api/chat)
 * gets `requestGraceMs` to finish, then its socket is cut: otherwise
 * server.close() waits for it past the cleanup bound and the stop ends `failed`
 * with the PID file left behind. The agent turn itself runs in this process
 * and ends with it.
 */

import path from 'node:path';
import type { Server } from 'node:http';
import { logger } from '../utils/logger.js';
import { ReliableService, runReliableService, type ProcessSignals } from './reliable-service.js';
import type { NotifySender } from './systemd-notifier.js';

export const DAEMON_SERVICE_NAME = 'codebuddy-daemon';
/** Grace for in-flight HTTP requests at the stop; well under the 5 s cleanup bound. */
export const DEFAULT_REQUEST_GRACE_MS = 2_000;

export interface DaemonCronHandle {
  stop(): Promise<void> | void;
}

export interface DaemonServiceDeps {
  /** Write this process's PID file; rejects if another daemon owns it. */
  claimPid(): Promise<void>;
  /** Remove the PID file only if it is still ours. */
  releasePid(): Promise<void>;
  startServer(port: number): Promise<Server>;
  stopServer(server: Server): Promise<void>;
}

export interface DaemonServiceOptions {
  port: number;
  onReady?: () => void;
  onBootFailure?: (error: unknown) => Promise<void>;
  /** Cron wiring of the daemon; must reject when the reliable cron cannot start. */
  startCron: () => Promise<DaemonCronHandle | undefined>;
  statePath?: string;
  deps?: Partial<DaemonServiceDeps>;
  notifier?: NotifySender;
  heartbeatMs?: number;
  drainTimeoutMs?: number;
  /** Grace before cutting HTTP requests still in flight at the stop. */
  requestGraceMs?: number;
  processSignals?: ProcessSignals;
}

async function defaultDeps(port: number): Promise<DaemonServiceDeps & { pidFile: string }> {
  const { getDaemonManager } = await import('./daemon-manager.js');
  const manager = getDaemonManager({ port });
  return {
    pidFile: manager.getConfig().pidFile,
    claimPid: () => manager.start(false),
    releasePid: async () => { await manager.releaseOwnPid(); },
    startServer: async (serverPort) => {
      const { startServer } = await import('../server/index.js');
      const started = await startServer({
        port: serverPort,
        // No HTTP authentication here: loopback only, as in the historical path.
        host: '127.0.0.1',
        authEnabled: false,
        daemonHeartbeatControl: true,
      });
      return started.server;
    },
    stopServer: async (server) => {
      const { stopServer } = await import('../server/index.js');
      await stopServer(server);
    },
  };
}

export async function runDaemonService(options: DaemonServiceOptions): Promise<number> {
  const defaults = await defaultDeps(options.port);
  const deps: DaemonServiceDeps = { ...defaults, ...options.deps };
  const statePath = options.statePath ?? path.join(path.dirname(defaults.pidFile), 'daemon-service-state.json');

  let server: Server | undefined;
  let cron: DaemonCronHandle | undefined;
  let stopping = false;
  let settle!: { resolve: () => void; reject: (error: unknown) => void };
  const serving = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
  // The server can fail or close before `run()` subscribes (during the cron
  // boot step, or right after READY=1): mark the promise as observed so that
  // early rejection is not unhandled. `run()` still receives it and the
  // service ends `failed` through its bounded stop.
  serving.catch(() => {});

  const service = new ReliableService({
    name: DAEMON_SERVICE_NAME,
    statePath,
    ...(options.notifier ? { notifier: options.notifier } : {}),
    ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    isHealthy: () => server?.listening ?? false,
  });

  return runReliableService({
    service,
    onReady: options.onReady,
    onBootFailure: options.onBootFailure,
    boot: [
      () => deps.claimPid(),
      async () => {
        server = await deps.startServer(options.port);
        server.on('error', (error) => settle.reject(error));
        server.on('close', () => {
          if (!stopping) settle.reject(new Error('daemon server closed unexpectedly'));
        });
      },
      async () => {
        cron = await options.startCron();
        if (!server?.listening) throw new Error('daemon server closed unexpectedly');
      },
    ],
    run: () => serving,
    requestStop: () => {
      stopping = true;
      settle.resolve();
    },
    cleanup: async () => {
      stopping = true;
      const failures: unknown[] = [];
      try { await cron?.stop(); } catch (error) { failures.push(error); }
      if (server?.listening) {
        const open = server;
        const graceMs = options.requestGraceMs ?? DEFAULT_REQUEST_GRACE_MS;
        // A request still in flight would hold close() until the bound: cut it after the grace.
        const grace = setTimeout(() => {
          logger.warn(`[service:${DAEMON_SERVICE_NAME}] cutting HTTP requests still in flight after ${graceMs} ms`);
          open.closeAllConnections?.();
        }, graceMs);
        grace.unref();
        try {
          const closing = deps.stopServer(open);
          // Idle keep-alive sockets would hold close() until the bound.
          open.closeIdleConnections?.();
          await closing;
        } catch (error) {
          failures.push(error);
        } finally {
          clearTimeout(grace);
        }
      }
      try { await deps.releasePid(); } catch (error) { failures.push(error); }
      if (failures.length > 0) throw failures[0];
    },
    ...(options.drainTimeoutMs !== undefined ? { drainTimeoutMs: options.drainTimeoutMs } : {}),
    ...(options.processSignals ? { processSignals: options.processSignals } : {}),
  });
}
