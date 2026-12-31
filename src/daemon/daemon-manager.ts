/**
 * Daemon Manager
 *
 * Manages the Code Buddy daemon process lifecycle:
 * - Start/stop/restart daemon as a detached background process
 * - PID file management (~/.codebuddy/daemon/codebuddy.pid)
 * - Log file management (~/.codebuddy/daemon/codebuddy.log)
 * - Auto-restart on crash (max 3 attempts)
 */

import { fork, ChildProcess } from 'child_process';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { EventEmitter } from 'events';
import { logger } from '../utils/logger.js';
import { writeJsonAtomic } from '../utils/atomic-write.js';

// ============================================================================
// Types
// ============================================================================

export interface DaemonConfig {
  /** PID file path */
  pidFile: string;
  /** Log file path */
  logFile: string;
  /** Max auto-restart attempts */
  maxRestarts: number;
  /** Services to auto-start */
  autoStart: ('server' | 'scheduler' | 'channels')[];
  /** Server port */
  port: number;
  /** Maximum wait for detached startup (default 60 seconds). */
  startupTimeoutMs?: number;
  /** Health check interval in ms */
  healthCheckIntervalMs: number;
}

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  uptime?: number;
  startedAt?: Date;
  services: ServiceStatus[];
  restartCount: number;
}

export interface ServiceStatus {
  name: string;
  running: boolean;
  startedAt?: Date;
  error?: string;
}

/** What a later CLI process needs to know about the running daemon. */
interface DaemonRunState {
  pid: number;
  port: number;
  startedAt: string;
}

export const DEFAULT_DAEMON_CONFIG: DaemonConfig = {
  pidFile: path.join(homedir(), '.codebuddy', 'daemon', 'codebuddy.pid'),
  logFile: path.join(homedir(), '.codebuddy', 'daemon', 'codebuddy.log'),
  maxRestarts: 3,
  autoStart: ['server', 'scheduler'],
  port: 3000,
  healthCheckIntervalMs: 30000,
};

export class DaemonStartupError extends Error {
  constructor(message: string, readonly exitCode: number = 1) { super(message); }
}

/** Wait for the child to finish server and cron startup, not merely fork. */
export function waitForDaemonReady(child: ChildProcess, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    let failure: { reason: string; diagnostic?: string } | undefined;
    const onMessage = (message: unknown) => {
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'codebuddy-daemon-startup-failed' && 'reason' in message && (message.reason === 'private-storage' || message.reason === 'restart-loop' || message.reason === 'other')) {
        failure = { reason: message.reason, ...('diagnostic' in message && typeof message.diagnostic === 'string' ? { diagnostic: message.diagnostic.slice(0, 2000) } : {}) };
      }
      if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'codebuddy-daemon-ready') {
        cleanup(); resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      const detail = code === 78 && failure?.reason === 'private-storage'
        ? ` ${failure.diagnostic || 'Refus du stockage privé ; consulter le journal. Aucun droit existant n’a été modifié.'}`
        : code === 78 && failure?.reason === 'restart-loop'
          ? ` ${failure.diagnostic || 'Boucle de redémarrage détectée ; consulter le journal.'}`
          : code === 78 ? ' Refus permanent (78), consulter le journal du démon.'
            : ' Consulter le journal du démon.';
      reject(new DaemonStartupError(`Daemon exited during startup (${code ?? signal}).${detail}`, code === 78 ? 78 : 1));
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const timer = setTimeout(() => {
      cleanup(); child.kill('SIGKILL');
      reject(new DaemonStartupError(`Daemon startup timed out after ${timeoutMs} ms; child stopped.`));
    }, timeoutMs);
    child.on('message', onMessage); child.once('exit', onExit); child.once('error', onError);
  });
}

export function isValidDaemonPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function invalidDaemonPortMessage(value: string | number): string {
  return `Invalid daemon port "${value}": expected an integer between 1 and 65535`;
}

// ============================================================================
// Daemon Manager
// ============================================================================

export class DaemonManager extends EventEmitter {
  private config: DaemonConfig;
  private childProcess: ChildProcess | null = null;
  private restartCount: number = 0;
  private startedAt: Date | null = null;

  constructor(config: Partial<DaemonConfig> = {}) {
    super();
    this.config = { ...DEFAULT_DAEMON_CONFIG, ...config };
  }

  /**
   * Start the daemon process
   */
  async start(detach: boolean = false): Promise<void> {
    // Check if already running
    const existingPid = await this.readPid();
    const adoptingForkedProcess = !detach && process.env.CODEBUDDY_DAEMON === 'true'
      && existingPid === process.pid;
    if (existingPid && this.isProcessRunning(existingPid) && !adoptingForkedProcess) {
      throw new Error(`Daemon already running (PID: ${existingPid})`);
    }

    // Remove stale PID file if process is no longer running
    if (existingPid && !this.isProcessRunning(existingPid)) {
      await this.removePid();
    }

    // Ensure directories exist
    await fs.mkdir(path.dirname(this.config.pidFile), { recursive: true });
    await fs.mkdir(path.dirname(this.config.logFile), { recursive: true });

    if (detach) {
      await this.startDetached();
    } else {
      await this.startForeground();
    }
  }

  /**
   * Start daemon as a detached background process
   */
  private async startDetached(): Promise<void> {
    const logFd = fsSync.openSync(this.config.logFile, 'a');

    try {
      // Resolve the entry point for the forked daemon process
      // Use process.argv[1] (the CLI entry point) to find index.js
      // This avoids import.meta.url which is not supported by ts-jest
      const entryPoint = process.argv[1] || path.resolve(process.cwd(), 'dist', 'index.js');

      const child = fork(
        entryPoint,
        ['daemon', '__run__', '--port', String(this.config.port)],
        {
          detached: true,
          stdio: ['ignore', logFd, logFd, 'ipc'],
          env: {
            ...process.env,
            CODEBUDDY_DAEMON: 'true',
            CODEBUDDY_DAEMON_CONFIG: JSON.stringify(this.config),
          },
        }
      );

      const readiness = waitForDaemonReady(child, this.config.startupTimeoutMs);
      // Observe rejection even if PID creation is still in progress.
      void readiness.catch(() => {});
      if (child.pid) {
        try {
          await this.writePid(child.pid);
        } catch (error) {
          child.kill('SIGKILL');
          await readiness.catch(() => {});
          throw error;
        }
        try {
          await readiness;
        } catch (error) {
          await this.releaseOwnPid(child.pid);
          throw error;
        }
        this.startedAt = new Date();
        await this.writeRunState(child.pid, this.startedAt);
        child.unref();
        if (child.connected) {
          try { child.disconnect(); } catch { /* child exited after readiness */ }
        }
        logger.info(`Daemon started (PID: ${child.pid})`);
        this.emit('started', { pid: child.pid, detached: true });
      } else {
        await readiness.catch(() => {});
        throw new DaemonStartupError('Failed to spawn daemon process');
      }
    } finally {
      fsSync.closeSync(logFd);
    }
  }

  /**
   * Start daemon in the foreground (for __run__ mode)
   */
  private async startForeground(): Promise<void> {
    const pid = process.pid;
    if (await this.readPid() !== pid) await this.writePid(pid);
    this.startedAt = new Date();
    await this.writeRunState(pid, this.startedAt);
    logger.info(`Daemon started in foreground (PID: ${pid})`);
    this.emit('started', { pid, detached: false });
  }

  /** Stop the current foreground process without signalling its own PID. */
  async stopForeground(): Promise<void> {
    if (await this.readPid() === process.pid) await this.removePid();
    this.emit('stopped', { pid: process.pid });
  }

  /**
   * Stop the daemon process
   */
  async stop(): Promise<void> {
    const pid = await this.readPid();
    if (!pid) {
      throw new Error('Daemon is not running (no PID file)');
    }

    if (!this.isProcessRunning(pid)) {
      await this.removePid();
      throw new Error('Daemon process not found (stale PID file removed)');
    }

    try {
      process.kill(pid, 'SIGTERM');
      // Wait for process to exit
      await this.waitForExit(pid, 10000);
    } catch {
      // Force kill if graceful shutdown fails
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process already gone
      }
    }

    await this.removePid();
    logger.info(`Daemon stopped (PID: ${pid})`);
    this.emit('stopped', { pid });
  }

  /**
   * Restart the daemon on the requested port, else on the port it runs on
   */
  async restart(options: { port?: number } = {}): Promise<void> {
    // Checked first: a port the new daemon cannot take must not cost the running one.
    if (options.port !== undefined && !isValidDaemonPort(options.port)) {
      throw new Error(invalidDaemonPortMessage(options.port));
    }
    const pid = await this.readPid();
    const port = options.port ?? (pid ? (await this.readRunState(pid))?.port : undefined);
    if (port !== undefined) this.config = { ...this.config, port };
    try {
      await this.stop();
    } catch {
      // Ignore stop errors during restart
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
    await this.start(true);
  }

  /**
   * Get daemon status
   */
  async status(): Promise<DaemonStatus> {
    const pid = await this.readPid();

    if (!pid || !this.isProcessRunning(pid)) {
      return {
        running: false,
        services: [],
        restartCount: this.restartCount,
      };
    }

    const recorded = await this.readRunState(pid);
    const startedAt = recorded ? new Date(recorded.startedAt) : this.startedAt;
    const uptime = startedAt ? Date.now() - startedAt.getTime() : undefined;

    return {
      running: true,
      pid,
      uptime,
      startedAt: startedAt || undefined,
      services: [], // Populated by DaemonLifecycle
      restartCount: this.restartCount,
    };
  }

  /**
   * Get recent log lines
   */
  async logs(lines: number = 50): Promise<string> {
    try {
      const content = await fs.readFile(this.config.logFile, 'utf-8');
      const allLines = content.trim().split('\n');
      return allLines.slice(-lines).join('\n');
    } catch {
      return '(no logs available)';
    }
  }

  /**
   * Attempt auto-restart if crashes
   */
  async attemptAutoRestart(): Promise<boolean> {
    if (this.restartCount >= this.config.maxRestarts) {
      logger.error(`Max restart attempts reached (${this.config.maxRestarts})`);
      this.emit('max-restarts', { count: this.restartCount });
      return false;
    }

    this.restartCount++;
    logger.warn(`Auto-restart attempt ${this.restartCount}/${this.config.maxRestarts}`);

    try {
      await this.start(true);
      return true;
    } catch (error) {
      logger.error('Auto-restart failed', error as Error);
      return false;
    }
  }

  // ==========================================================================
  // PID management
  // ==========================================================================

  private async writePid(pid: number): Promise<void> {
    try {
      // Atomic exclusive-create: fails if PID file already exists (prevents race)
      const fd = fsSync.openSync(this.config.pidFile, 'wx', 0o600);
      fsSync.writeSync(fd, String(pid));
      fsSync.closeSync(fd);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('PID file already exists — daemon may already be starting');
      }
      throw err;
    }
  }

  async readPid(): Promise<number | null> {
    try {
      const content = await fs.readFile(this.config.pidFile, 'utf-8');
      const pid = parseInt(content.trim(), 10);
      return Number.isFinite(pid) ? pid : null;
    } catch {
      return null;
    }
  }

  private runStateFile(): string {
    return `${this.config.pidFile}.state.json`;
  }

  private async writeRunState(pid: number, startedAt: Date): Promise<void> {
    const state: DaemonRunState = { pid, port: this.config.port, startedAt: startedAt.toISOString() };
    try {
      await writeJsonAtomic(this.runStateFile(), state);
    } catch (error) {
      logger.warn('Daemon run state not saved; restart and status will not know port or uptime', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The record of the daemon `pid`, or undefined (absent, unreadable, or another daemon's). */
  private async readRunState(pid: number): Promise<DaemonRunState | undefined> {
    try {
      const state = JSON.parse(await fs.readFile(this.runStateFile(), 'utf-8')) as Partial<DaemonRunState>;
      const { port, startedAt } = state;
      if (state.pid !== pid || typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
        return undefined;
      }
      if (typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))) return undefined;
      return { pid, port, startedAt };
    } catch {
      return undefined;
    }
  }

  /** Remove only this process's PID file during foreground shutdown. */
  async releaseCurrentPid(): Promise<void> {
    if (await this.readPid() === process.pid) {
      await fs.unlink(this.config.pidFile);
    }
  }

  /**
   * Remove the PID file only while it still names `pid`: a service's own
   * cleanup must never delete the record of another daemon.
   */
  async releaseOwnPid(pid: number = process.pid): Promise<boolean> {
    if (await this.readPid() !== pid) return false;
    await this.removePid();
    return true;
  }

  private async removePid(): Promise<void> {
    try {
      await fs.unlink(this.config.pidFile);
    } catch {
      // Ignore if already removed
    }
  }

  isProcessRunning(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private async waitForExit(pid: number, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!this.isProcessRunning(pid)) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('Process did not exit in time');
  }

  getConfig(): DaemonConfig {
    return { ...this.config };
  }
}

// ============================================================================
// Singleton
// ============================================================================

let instance: DaemonManager | null = null;

export function getDaemonManager(config?: Partial<DaemonConfig>): DaemonManager {
  if (!instance) {
    instance = new DaemonManager(config);
  }
  return instance;
}

export function resetDaemonManager(): void {
  instance = null;
}
