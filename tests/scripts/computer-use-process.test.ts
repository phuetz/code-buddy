import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { stopOwnedProcess, stopOwnedProcesses, waitForOwnedProcessReady } from '../../scripts/qa/computer-use-process.mjs';

describe('owned desktop readiness', () => {
  const alive = { exitCode: null, signalCode: null };
  it('waits through failed readiness probes before continuing', async () => {
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    await waitForOwnedProcessReady(alive, probe, { pollMs: 1 });
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it('rejects an exited service even when its old endpoint still responds', async () => {
    const probe = vi.fn().mockResolvedValue(true);
    await expect(waitForOwnedProcessReady({ exitCode: 1, signalCode: null }, probe)).rejects.toThrow('exited');
    expect(probe).not.toHaveBeenCalled();
  });
  it('bounds a service that remains alive but never ready', async () => {
    await expect(waitForOwnedProcessReady(alive, async () => false, { timeoutMs: 5, pollMs: 1 })).rejects.toThrow('timed out');
  });
});

describe.skipIf(process.platform === 'win32')('owned desktop process shutdown', () => {
  it.each([false, true])('keeps separately launched services alive until the app exits (repeated stop: %s)', async repeated => {
    const service = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const app = spawn(process.execPath, ['--input-type=module', '-e', `
      let stopping = false;
      process.on('SIGTERM', () => {
        if (stopping) process.exit(42);
        stopping = true;
        setTimeout(() => {
          try { process.kill(${service.pid}, 0); process.exit(0); }
          catch { process.exit(23); }
        }, 150);
      });
      process.stdout.write('ready\\n');
      setInterval(() => {}, 1000);
    `], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        app.once('error', reject);
        app.stdout.once('data', () => resolve());
      });
      const first = stopOwnedProcesses([service, app]);
      if (repeated) {
        await delay(30);
        await stopOwnedProcesses([service, app]);
      }
      await first;
      expect(app.exitCode).toBe(0);
      expect(app.signalCode).toBeNull();
      expect(service.exitCode !== null || service.signalCode !== null).toBe(true);
    } finally {
      for (const child of [app, service]) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Group already gone. */ }
      }
    }
  });

  it('lets the parent finish while its child service is still alive', async () => {
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `
      import { spawn } from 'node:child_process';
      const service = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      let serviceExited = false;
      service.on('exit', () => { serviceExited = true; });
      process.on('SIGTERM', () => setTimeout(() => {
        const code = serviceExited ? 23 : 0;
        service.kill('SIGTERM');
        process.exit(code);
      }, 100));
      process.stdout.write('ready\\n');
    `], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        parent.once('error', reject);
        parent.stdout.once('data', () => resolve());
      });
      await stopOwnedProcess(parent);
      expect(parent.exitCode).toBe(0);
      expect(parent.signalCode).toBeNull();
    } finally {
      try { process.kill(-parent.pid, 'SIGKILL'); } catch { /* Group already gone. */ }
    }
  });
});
