import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { DaemonManager as Manager } from '../../src/daemon/daemon-manager.js';

const source = process.env.TEST_DAEMON_MANAGER_SOURCE ?? '../../src/daemon/daemon-manager.js';
const { DaemonManager } = await import(/* @vite-ignore */ source) as typeof import('../../src/daemon/daemon-manager.js');

describe('démarrage détaché par le vrai parent et fork', () => {
  let dir: string;
  let manager: Manager;
  let previousArg: string | undefined;
  let previousMode: string | undefined;
  let previousPidPath: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'daemon-parent-'));
    manager = new DaemonManager({ pidFile: path.join(dir, 'pid'), logFile: path.join(dir, 'log'), startupTimeoutMs: 1200 });
    previousArg = process.argv[1];
    previousMode = process.env.TEST_DAEMON_CHILD;
    previousPidPath = process.env.TEST_CHILD_PID;
    process.env.TEST_CHILD_PID = path.join(dir, 'child-pid');
    process.argv[1] = path.resolve('tests/fixtures/daemon/startup-child.cjs');
  });
  afterEach(async () => {
    // Only a child from this test can own this private PID file.
    const pid = Number(await readFile(path.join(dir, 'pid'), 'utf8').catch(() => '0'));
    if (pid > 0) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
      await expect.poll(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { timeout: 5000 }).toBe(true);
    }
    process.argv[1] = previousArg!;
    if (previousPidPath === undefined) delete process.env.TEST_CHILD_PID;
    else process.env.TEST_CHILD_PID = previousPidPath;
    if (previousMode === undefined) delete process.env.TEST_DAEMON_CHILD;
    else process.env.TEST_DAEMON_CHILD = previousMode;
    await rm(dir, { recursive: true, force: true });
  });
  it.each([
    ['private', /78.*Refus privé.*Aucun droit/, 78],
    ['guard', /78.*Restart loop detected/, 78],
    ['unknown78', /78.*refus permanent.*journal/i, 78],
    ['error', /startup \(1\)/, 1],
  ] as const)('rejette %s après la sortie réelle du fils', async (mode, message, code) => {
    process.env.TEST_DAEMON_CHILD = mode;
    const outcome = await manager.start(true).then(() => null, (error: unknown) => error);
    // Confirm the real child exited before checking the parent's result, including on the baseline.
    await expect.poll(async () => {
      const pid = Number(await readFile(path.join(dir, 'child-pid'), 'utf8').catch(() => '0'));
      if (!pid) return false;
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, { timeout: 5000 }).toBe(true);
    expect(outcome).toMatchObject({ message: expect.stringMatching(message), exitCode: code });
    expect(await manager.readPid()).toBeNull();
  }, 10000);
  it('observe une sortie du fils pendant une écriture de PID retardée', async () => {
    process.env.TEST_DAEMON_CHILD = 'error';
    const internal = manager as unknown as { writePid(pid: number): Promise<void> };
    const writePid = internal.writePid.bind(manager);
    const spy = vi.spyOn(internal, 'writePid').mockImplementation(async (pid) => {
      await new Promise(resolve => setTimeout(resolve, 400));
      await writePid(pid);
    });
    try {
      await expect(manager.start(true)).rejects.toMatchObject({ exitCode: 1, message: expect.stringMatching(/startup \(1\)/) });
      expect(await manager.readPid()).toBeNull();
    } finally { spy.mockRestore(); }
  }, 10000);
  it('attend le message prêt avant de résoudre', async () => {
    process.env.TEST_DAEMON_CHILD = 'ready';
    const start = Date.now();
    await manager.start(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(100);
    expect(await manager.readPid()).toBeGreaterThan(0);
  }, 10000);
  it('arrête le fils muet au délai et retire le PID', async () => {
    process.env.TEST_DAEMON_CHILD = 'silent';
    await expect(manager.start(true)).rejects.toThrow(/timed out/);
    const pid = Number(await readFile(path.join(dir, 'child-pid'), 'utf8'));
    await expect.poll(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, { timeout: 5000 }).toBe(true);
    expect(await manager.readPid()).toBeNull();
  }, 10000);
});
