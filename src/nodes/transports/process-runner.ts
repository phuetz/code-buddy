import { importedHostRefusal } from '../../security/imported-skill-host.js';
import { checkAutomaticNetwork } from '../../providers/model-egress.js';
import { spawn, spawnSync, type SpawnOptions } from 'child_process';
import type { ExecuteResult } from './base-transport.js';

const TERMINATION_GRACE_MS = 300;
const WINDOWS_TERMINATION_TIMEOUT_MS = 5000;

interface RunningProcess {
  stop(exitCode: number, message: string): void;
  done: Promise<ExecuteResult>;
}

/** Owns the client-side processes started by one device transport. */
export class TransportProcessRunner {
  private readonly running = new Set<RunningProcess>();

  run(binary: string, args: string[], timeout: number, options?: Pick<SpawnOptions, 'cwd' | 'env'>): Promise<ExecuteResult> {
    const refusal = importedHostRefusal();
    if (refusal) return Promise.resolve({ exitCode: 1, stdout: '', stderr: refusal.error });
    if (binary === 'ssh' || binary === 'scp' || binary === 'adb') checkAutomaticNetwork('remote device transfer');
    const group = process.platform !== 'win32';
    const child = spawn(binary, args, { ...options, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let exitCode: number | undefined;
    let stopped: number | undefined;
    let terminatingTree = false;
    let resolve!: (result: ExecuteResult) => void;
    const done = new Promise<ExecuteResult>(settle => { resolve = settle; });
    const entry: RunningProcess = { stop, done };
    const running = this.running;
    running.add(entry);

    const deadline = setTimeout(() => stop(124, `Command timed out after ${timeout} ms`), timeout);
    function finish(): void {
      if (exitCode === undefined || terminatingTree) return;
      clearTimeout(deadline);
      running.delete(entry);
      resolve({ exitCode: stopped ?? exitCode, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() });
    }

    function stop(status: number, message: string): void {
      if (stopped !== undefined || exitCode !== undefined) return;
      stopped = status;
      stderr += stderr ? `\n${message}` : message;
      clearTimeout(deadline);
      const pid = child.pid;
      if (pid === undefined) return;
      if (!group) {
        const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore', windowsHide: true, timeout: WINDOWS_TERMINATION_TIMEOUT_MS,
        });
        if (result.status !== 0) child.kill();
        return;
      }
      // A shell may exit on SIGTERM while its descendants keep running. Keep
      // the escalation until the whole group has received the final signal.
      terminatingTree = true;
      signalGroup(pid, 'SIGTERM');
      setTimeout(() => {
        signalGroup(pid, 'SIGKILL');
        terminatingTree = false;
        finish();
      }, TERMINATION_GRACE_MS);
    }

    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.once('error', error => {
      stderr += error.message;
      exitCode = 1;
      finish();
    });
    child.once('close', code => {
      exitCode = code ?? 1;
      finish();
    });
    return done;
  }

  async stopAll(): Promise<void> {
    const entries = [...this.running];
    for (const entry of entries) entry.stop(130, 'Transport disconnected');
    await Promise.all(entries.map(entry => entry.done));
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
