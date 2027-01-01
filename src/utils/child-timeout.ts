import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { logger } from './logger.js';
import { windowsJobCommand } from './windows-job.js';

const owned = new WeakSet<ChildProcess>();
const stopping = new WeakMap<ChildProcess, Promise<void>>();

/** Keep the spawn overloads (in particular the types of the three pipes). */
export const spawnTimed = ((file: string, argv: string[] | SpawnOptions = [], opts: SpawnOptions = {}, requireJob = false) => {
  const args = Array.isArray(argv) ? argv : [];
  const options = Array.isArray(argv) ? opts : argv;
  const windows = process.platform === 'win32';
  const plan = windows ? windowsJobCommand(file, args, options) : undefined;
  if (plan) {
    try {
      const child = spawn(plan.command, plan.args, plan.options);
      if (child.pid || !child.spawnfile || !guardUnavailable(plan.command)) {
        owned.add(child);
        return child;
      }
      // libuv also reports some failed launches on the next tick. A missing
      // pid here means CreateProcess failed. Never retry a started process.
      child.once('error', () => {});
    } catch (error) {
      if (!isLaunchRefusal(error) || !guardUnavailable(plan.command)) throw error;
    }
    plan.disableGuard();
  }
  if (windows && requireJob) throw new Error('Windows job supervision unavailable');
  const child = spawn(file, args, windows ? options : { ...options, detached: true });
  if (!windows) owned.add(child);
  return child;
}) as typeof spawn & ((file: string, args: string[], options: SpawnOptions, requireJob: true) => ChildProcess);

function isLaunchRefusal(error: unknown): boolean {
  return ['EACCES', 'EPERM', 'ENOENT', 'ENOEXEC', 'UNKNOWN'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

// A failed CreateProcess can also mean an invalid cwd or command line.
// Probe the guard alone, without any arguments or options from the caller.
function guardUnavailable(command: string): boolean {
  try {
    const probe = spawnSync(command, [], {
      cwd: path.dirname(command), windowsHide: true, timeout: 1000, stdio: 'ignore',
    });
    return probe.error ? isLaunchRefusal(probe.error) : probe.status !== 0;
  } catch (error) {
    return isLaunchRefusal(error);
  }
}

// Direct Windows launches and caller-supplied children outside a managed job.
type TreeStop = 'stopped' | 'gone' | 'attempted' | 'unavailable';

function processGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

function stopExternalWindowsTree(pid: number): TreeStop {
  const root = process.env.SystemRoot;
  const programs = process.env.ProgramW6432 || process.env.ProgramFiles;
  const options = { windowsHide: true, timeout: 600, stdio: 'ignore' as const };
  const commands: [string, string[]][] = [];
  if (root) commands.push([path.join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F']]);
  if (programs) commands.push([path.join(programs, 'PowerShell', '7', 'pwsh.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference='Stop'; [Diagnostics.Process]::GetProcessById(${pid}).Kill($true)`,
  ]]);
  for (const [command, args] of commands) {
    if (processGone(pid)) return 'gone';
    try {
      const result = spawnSync(command, args, options);
      // A started tool may already have stopped the tree, even on timeout or
      // nonzero exit. Never send another stop to a potentially recycled PID.
      if (!result.pid && result.status == null && isLaunchRefusal(result.error)) continue;
      if (result.status === 0) return 'stopped';
      return processGone(pid) ? 'gone' : 'attempted';
    } catch (error) {
      if (!isLaunchRefusal(error)) return 'attempted';
    }
  }
  return processGone(pid) ? 'gone' : 'unavailable';
}

/** Every caller waits for the same termination, even when a pipe closes
 * immediately. Install listeners before sending a signal. */
export function stopTimedOutChild(
  child: ChildProcess, group = owned.has(child), signal?: NodeJS.Signals,
  graceMs = 0, force: NodeJS.Signals = 'SIGKILL',
): Promise<void> {
  const prior = stopping.get(child);
  if (prior) return prior;
  let finish!: () => void;
  const gone = new Promise<void>(resolve => { finish = resolve; });
  stopping.set(child, gone);
  const windows = process.platform === 'win32';
  let bound: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  const release = () => {
    child.stdin?.destroy?.();
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
    child.unref?.();
    finish();
  };
  const done = () => {
    clearTimeout(bound);
    clearTimeout(escalation);
    child.removeListener?.('exit', done);
    child.removeListener?.('close', done);
    release();
  };
  if (child.exitCode != null || child.signalCode != null) {
    done();
    return gone;
  }
  const wait = child.pid && typeof child.once === 'function';
  if (wait) {
    // Windows job descendants can still hold the pipes after the guard exits.
    if (!windows) child.once('exit', done);
    child.once('close', done);
    bound = setTimeout(done, windows ? 250 : graceMs + 1000);
  }
  try {
    let signalled = false;
    let groupPid: number | undefined;
    if (child.pid && group && !windows) {
      try {
        process.kill(-child.pid, signal ?? 'SIGKILL');
        groupPid = child.pid;
        signalled = true;
      } catch { /* try the direct handle */ }
    }
    if (child.pid && windows && !owned.has(child)) {
      const stop = stopExternalWindowsTree(child.pid);
      signalled = stop === 'stopped' || stop === 'gone';
    }
    if (!signalled && !child.kill(signal ?? 'SIGTERM')) logger.warn('Could not confirm process termination');
    if (graceMs && signal !== force && !windows && wait) {
      escalation = setTimeout(() => {
        if (child.exitCode != null || child.signalCode != null) return;
        try {
          if (groupPid) process.kill(-groupPid, force);
          else child.kill(force);
        } catch { /* already reaped */ }
      }, graceMs);
      escalation.unref();
      child.once('exit', () => clearTimeout(escalation));
      child.once('close', () => clearTimeout(escalation));
    }
  } catch {
    logger.warn('Could not stop timed out child');
  }
  if (!wait) release();
  return gone;
}

interface WindowsCommandOptions {
  input?: string; timeout: number; env?: NodeJS.ProcessEnv; cwd?: string; maxBuffer?: number; verbatim?: boolean;
}

// spawnSync kills the parent before taskkill can find its descendants.
// Let a worker drain pipes while the synchronous caller enforces the limits.
function runDirectSync(command: string, args: string[], options: WindowsCommandOptions) {
  // Node worker_threads needs real files, including its --import preload.
  // Keep the URLs relative to this module, outside Vite's Web Worker transform.
  const base = new URL(import.meta.url);
  base.pathname = base.pathname.replace(/\/app\.asar\/dist-electron\/main\/[^/]+$/, '/app.asar.unpacked/dist-electron/main/');
  const ext = base.pathname.endsWith('.ts') ? 'ts' : 'js';
  const preload = new URL(`./windows-tree-exit.${ext}`, base);
  const entry = new URL(`./windows-tree-worker.${ext}`, base);
  // An incomplete installation must fail before waiting for a missing notifier.
  accessSync(fileURLToPath(preload), constants.R_OK);
  const { port1, port2 } = new MessageChannel();
  const state = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
  // -1 until the exit notifier is installed. Parent-side events cannot run
  // during Atomics.wait, including an error loading the preload itself.
  Atomics.store(state, 0, -1);
  const worker = new Worker(entry, {
    workerData: { port: port2, state, command, args, options }, transferList: [port2], execArgv: ['--import', preload.href],
  });
  worker.on('error', () => { /* reported through shared state or the startup deadline */ });
  let terminate = true;
  try {
    const started = performance.now();
    Atomics.wait(state, 0, -1, 2000);
    if (Atomics.compareExchange(state, 0, -1, 3) === -1) {
      throw Object.assign(new Error('Windows command worker preload failed'), { code: 'EIO' });
    }
    // Preserve the original overall deadline, including worker startup.
    Atomics.wait(state, 0, 0, Math.max(0, options.timeout + 2000 - (performance.now() - started)));
    const status = Atomics.load(state, 0);
    let pid = Atomics.load(state, 1);
    let stopped = false;
    if (status !== 1) {
      // Cancel before spawn, or wait for an in-flight spawn to publish its PID.
      // Never terminate the worker between CreateProcess and publication.
      pid = Atomics.compareExchange(state, 1, 0, -2);
      if (pid === -1 && status !== 3) {
        Atomics.wait(state, 1, -1, 500);
        pid = Atomics.compareExchange(state, 1, -1, -2);
        if (pid === -1) {
          // Native spawn is still blocked. The worker now owns cancellation.
          terminate = false;
          // Keep the worker referenced until it has stopped the child.
          pid = 0;
        }
      }
      if (pid > 0) {
        const stop = stopExternalWindowsTree(pid);
        stopped = stop === 'stopped';
        let confirmed = stopped || stop === 'gone';
        // Only the live worker can still stop this child without reusing its PID.
        if (stop === 'attempted' && status !== 3) port1.postMessage('kill');
        if (stop === 'unavailable') {
          try { stopped = process.kill(pid, 'SIGKILL'); }
          catch (error) { confirmed = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        }
        if (status !== 3 && !confirmed) Atomics.wait(state, 0, status, 500);
      } else if ((status === 0 && terminate) || (status === 2 && pid === 0)) {
        // Allow cancellation before spawn, or the final pipe data between exit and close.
        Atomics.wait(state, 0, status, 500);
      }
    }
    // A stop snapshot precedes the final reply if the pipes also closed.
    const first = receiveMessageOnPort(port1);
    const reply = (receiveMessageOnPort(port1) ?? first)?.message as {
      pid: number; status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string;
      error?: { code?: string; message: string };
    } | undefined;
    const missingReply = status === 0 ? 'ETIMEDOUT' : 'EIO';
    // The close reply can arrive before the worker publishes completion,
    // or while the parent is trying to stop an already exited child.
    // A successful tree stop can truncate a descendant's output even if
    // the direct child exited with zero. A missing PID alone proves no stop.
    const cleanExit = !stopped && reply?.status === 0 && reply.signal === null;
    const code = reply?.error ? reply.error.code ?? 'EIO' : !reply || (status === 0 && !cleanExit) ? missingReply : undefined;
    const message = reply?.error?.message ?? (status === 3 ? 'Windows command worker exited without a reply' : code);
    const error = code ? Object.assign(new Error(message), { code }) : undefined;
    const stdout: string = reply?.stdout ?? '';
    const stderr: string = reply?.stderr ?? '';
    return { pid: reply?.pid ?? Math.max(0, pid), status: error ? null : reply?.status ?? null, signal: reply?.signal ?? null,
      output: [null, stdout, stderr], stdout, stderr, error };
  } finally {
    port1.close();
    if (terminate) void worker.terminate();
  }
}

export function runWindowsCommandSync(command: string, args: string[], options: WindowsCommandOptions) {
  const { input, timeout, env, cwd, maxBuffer, verbatim } = options;
  try {
    const plan = windowsJobCommand(command, args, { env, cwd, windowsVerbatimArguments: verbatim });
    if (!plan) return runDirectSync(command, args, options);
    try {
      const result = spawnSync(plan.command, plan.args, {
        env, cwd, input, timeout, maxBuffer, encoding: 'utf8', windowsHide: true,
        argv0: plan.options.argv0, windowsVerbatimArguments: verbatim,
      });
      if (result.pid || !isLaunchRefusal(result.error) || !guardUnavailable(plan.command)) {
        const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
        // A clean child may close stdin before the last write completes.
        if ((code === 'EOF' || code === 'EPIPE') && result.status === 0 && result.signal === null) {
          delete result.error;
        } else if (result.error) result.status = null;
        return result;
      }
    } catch (error) {
      if (!isLaunchRefusal(error) || !guardUnavailable(plan.command)) throw error;
    }
    plan.disableGuard();
    return runDirectSync(command, args, options);
  } catch (error) {
    return { pid: 0, output: [], status: null, signal: null, error: error as NodeJS.ErrnoException, stdout: '', stderr: '' };
  }
}
