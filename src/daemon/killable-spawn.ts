/**
 * Asynchronous, cancellable child process for the reliable service mode.
 *
 * The historical executor used `spawnSync`, which blocks the event loop for the
 * whole agent turn (up to 10 min): no watchdog heartbeat, no SIGTERM handling.
 * Here the child runs in its own process group (POSIX), so cancellation, the
 * timeout, and the end of the turn signal the whole tree: SIGTERM, then SIGKILL
 * after a grace period. Nothing the turn started survives it.
 *
 * The result has the shape of `SpawnSyncReturns<string>` so the executor's
 * historical result handling stays unchanged.
 */

import { spawn, type SpawnSyncReturns } from 'node:child_process';

export interface KillableSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Max characters kept per stream (the tail). */
  maxBuffer: number;
  signal?: AbortSignal;
  /** Delay between SIGTERM and SIGKILL (default 2 s). */
  killGraceMs?: number;
}

export type KillableSpawnResult = SpawnSyncReturns<string> & { aborted: boolean; timedOut: boolean };

const isPosix = process.platform !== 'win32';

/** True while at least one process of group `pgid` exists. */
export function processGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function keepTail(current: string, chunk: string, max: number): string {
  const next = current + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

export function spawnKillable(command: string, args: string[], options: KillableSpawnOptions): Promise<KillableSpawnResult> {
  const grace = options.killGraceMs ?? 2_000;
  if (options.signal?.aborted) {
    return Promise.resolve({
      pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null,
      error: new Error('aborted before start'), aborted: true, timedOut: false,
    });
  }

  return new Promise<KillableSpawnResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let aborted = false;
    let timedOut = false;
    let spawnError: Error | undefined;
    let exitStatus: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: isPosix,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pid = child.pid;

    const signalTree = (signal: NodeJS.Signals): void => {
      if (!pid) return;
      try {
        if (isPosix) process.kill(-pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    };
    /** SIGTERM the tree now, SIGKILL whatever remains after the grace period. */
    const terminateTree = (): void => {
      signalTree('SIGTERM');
      const timer = setTimeout(() => {
        if (!isPosix || (pid && processGroupAlive(pid))) signalTree('SIGKILL');
      }, grace);
      timers.push(timer);
    };

    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      terminateTree();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timeout = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, options.timeoutMs);
    timers.push(timeout);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { stdout = keepTail(stdout, chunk, options.maxBuffer); });
    child.stderr?.on('data', (chunk: string) => { stderr = keepTail(stderr, chunk, options.maxBuffer); });

    const finish = (): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const error = spawnError
        ?? (timedOut ? Object.assign(new Error(`timed out after ${options.timeoutMs} ms`), { code: 'ETIMEDOUT' }) : undefined)
        ?? (aborted ? new Error('aborted') : undefined);
      resolve({
        pid: pid ?? 0,
        output: [null, stdout, stderr],
        stdout,
        stderr,
        status: exitStatus,
        signal: exitSignal,
        ...(error ? { error } : {}),
        aborted,
        timedOut,
      });
    };

    child.once('error', (error) => {
      spawnError = error;
      if (!pid) finish();
    });

    child.once('exit', (code, signal) => {
      exitStatus = code;
      exitSignal = signal;
      // Reap what the turn left behind (background jobs keep the pipes open).
      if (isPosix && pid && processGroupAlive(pid)) {
        signalTree('SIGTERM');
        timers.push(setTimeout(() => { if (processGroupAlive(pid)) signalTree('SIGKILL'); }, grace));
      }
      // A process that left the group (setsid) may hold the pipes forever:
      // settle anyway once the group had its grace period.
      timers.push(setTimeout(finish, grace + 1_000));
    });

    // 'close' = exit + both pipes closed: every holder of the pipes is gone.
    child.once('close', () => finish());
  });
}
