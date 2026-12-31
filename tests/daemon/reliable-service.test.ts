import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ReliableService,
  readServiceState,
  runReliableService,
  type ProcessSignals,
} from '../../src/daemon/reliable-service.js';
import { ServiceReliabilityRefusedError, type NotifySender } from '../../src/daemon/systemd-notifier.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const hasSystemdNotify = process.platform === 'linux'
  && spawnSync('systemd-notify', ['--version'], { env: { PATH: process.env.PATH ?? '' } }).status === 0;

function fakeNotifier(overrides: Partial<NotifySender> = {}) {
  const sent: string[][] = [];
  const notifier: NotifySender = {
    assertAvailable: vi.fn(async () => {}),
    send: vi.fn(async (fields: string[]) => { sent.push(fields); }),
    ...overrides,
  };
  return { notifier, sent };
}

function fakeSignals(): ProcessSignals & { emit(signal: NodeJS.Signals): void; count(signal: NodeJS.Signals): number } {
  const emitter = new EventEmitter();
  return {
    on: (signal, listener) => emitter.on(signal, listener),
    removeListener: (signal, listener) => emitter.removeListener(signal, listener),
    emit: (signal) => { emitter.emit(signal, signal); },
    count: (signal) => emitter.listenerCount(signal),
  };
}

let dir: string;
let statePath: string;

beforeEach(() => {
  dir = makeTmpDir('reliable-service-');
  statePath = path.join(dir, 'state', 'service-state.json');
});

afterEach(() => {
  vi.useRealTimers();
  removeTestDir(dir);
});

describe('ReliableService', () => {
  it('waits for the boot hooks before READY and persists each state', async () => {
    const { notifier, sent } = fakeNotifier();
    const service = new ReliableService({ name: 'svc', statePath, notifier });
    const seen: string[] = [];
    await service.start([
      async () => { seen.push(`boot1:${(await readServiceState(statePath))?.state}`); expect(sent).toEqual([]); },
      async () => { seen.push('boot2'); },
    ]);
    expect(seen).toEqual(['boot1:starting', 'boot2']);
    expect(sent).toEqual([['READY=1', 'STATUS=svc ready']]);
    expect((await readServiceState(statePath))?.state).toBe('ready');
    expect(await service.stop(async () => { seen.push('cleanup'); })).toBe('stopped');
    expect(sent.at(-1)).toEqual(['STOPPING=1', 'STATUS=svc stopping']);
    const record = await readServiceState(statePath);
    expect(record).toMatchObject({ schema: 1, service: 'svc', state: 'stopped', pid: process.pid, startId: service.startId });
    if (process.platform !== 'win32') expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
  });

  it('refuses the start explicitly without systemd and records failed', async () => {
    const { notifier, sent } = fakeNotifier({
      assertAvailable: vi.fn(async () => { throw new ServiceReliabilityRefusedError('refused: NOTIFY_SOCKET is not set'); }),
    });
    const boot = vi.fn(async () => {});
    const service = new ReliableService({ name: 'svc', statePath, notifier });
    await expect(service.start(boot)).rejects.toThrow('NOTIFY_SOCKET');
    expect(boot).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'refused: NOTIFY_SOCKET is not set' });
  });

  it('fails closed if a boot hook fails, without READY', async () => {
    const { notifier, sent } = fakeNotifier();
    const service = new ReliableService({ name: 'svc', statePath, notifier });
    await expect(service.start(async () => { throw new Error('boot'); })).rejects.toThrow('boot');
    expect(service.state).toBe('failed');
    expect(sent).toEqual([]);
  });

  it('records the previous unclean end', async () => {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ schema: 1, service: 'svc', state: 'ready', pid: 999_999_999, startId: 'old', updatedAt: 'x' }));
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    await service.start();
    expect((await readServiceState(statePath))?.previous).toMatchObject({ state: 'ready', pid: 999_999_999, startId: 'old' });
    await service.stop(async () => {});
  });

  it('sends heartbeats from the main loop, withholds them when unhealthy, stops them on stop', async () => {
    vi.useFakeTimers();
    const { notifier, sent } = fakeNotifier();
    let healthy = true;
    const service = new ReliableService({ name: 'svc', statePath, notifier, heartbeatMs: 10_000, isHealthy: () => healthy });
    await service.start();
    const pulses = () => sent.filter((fields) => fields[0] === 'WATCHDOG=1').length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pulses()).toBe(2);
    healthy = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pulses()).toBe(2);
    healthy = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pulses()).toBe(3);
    await service.stop(async () => {});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pulses()).toBe(3);
  });

  it('sends no heartbeat without a watchdog period', async () => {
    vi.useFakeTimers();
    const { notifier, sent } = fakeNotifier();
    const service = new ReliableService({ name: 'svc', statePath, notifier, heartbeatMs: 0 });
    await service.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent.filter((fields) => fields[0] === 'WATCHDOG=1')).toHaveLength(0);
    await service.stop(async () => {});
  });

  it('still cleans up when STOPPING notification fails', async () => {
    const { notifier } = fakeNotifier({
      send: vi.fn(async (fields: string[]) => { if (fields[0] === 'STOPPING=1') throw new Error('notify failed'); }),
    });
    const cleanup = vi.fn(async () => {});
    const service = new ReliableService({ name: 'svc', statePath, notifier });
    await service.start();
    expect(await service.stop(cleanup)).toBe('stopped');
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('bounds a cleanup that hangs and ends failed', async () => {
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier, cleanupTimeoutMs: 50 });
    await service.start();
    const started = Date.now();
    expect(await service.stop(() => new Promise<void>(() => {}))).toBe('failed');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'cleanup exceeded 50 ms' });
  });

  it.skipIf(!hasSystemdNotify)('keeps the notification channel for itself and unsets it for children', async () => {
    vi.stubEnv('NOTIFY_SOCKET', path.join(dir, 'no-manager.sock'));
    vi.stubEnv('WATCHDOG_USEC', '30000000');
    try {
      const service = new ReliableService({ name: 'qa', statePath });
      const seen = execFileSync(process.execPath, ['-e', 'process.stdout.write(process.env.NOTIFY_SOCKET ?? "unset")'], { encoding: 'utf8' });
      expect(seen).toBe('unset');
      expect(process.env.WATCHDOG_USEC).toBeUndefined();
      // The service still holds the channel: it reaches the socket (absent here),
      // instead of refusing for a missing NOTIFY_SOCKET.
      await expect(service.start()).rejects.toThrow(/systemd-notify failed/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stop is idempotent', async () => {
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    await service.start();
    const cleanup = vi.fn(async () => {});
    await Promise.all([service.stop(cleanup), service.stop(cleanup)]);
    expect(cleanup).toHaveBeenCalledOnce();
  });
});

describe('runReliableService', () => {
  it('stops on SIGTERM: request, drain, cleanup, exit 0, handlers removed', async () => {
    const signals = fakeSignals();
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    let finish!: () => void;
    const order: string[] = [];
    const exit = runReliableService({
      service,
      boot: async () => { order.push('boot'); },
      run: () => new Promise<void>((resolve) => { finish = resolve; order.push('run'); }),
      requestStop: () => { order.push('requestStop'); setTimeout(() => finish(), 10); },
      cleanup: async () => { order.push('cleanup'); },
      processSignals: signals,
    });
    await vi.waitFor(() => expect(order).toContain('run'));
    signals.emit('SIGTERM');
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
    expect(order).toEqual(['boot', 'run', 'requestStop', 'cleanup']);
    expect(signals.count('SIGTERM')).toBe(0);
    expect(signals.count('SIGINT')).toBe(0);
    expect((await readServiceState(statePath))?.state).toBe('stopped');
  });

  it('exits 1 when the work fails after start, and still cleans up', async () => {
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    const cleanup = vi.fn(async () => {});
    const requestStop = vi.fn();
    const code = await runReliableService({
      service,
      boot: async () => {},
      run: async () => { throw new Error('cron engine crashed'); },
      requestStop,
      cleanup,
      processSignals: fakeSignals(),
    });
    expect(code).toBe(1);
    expect(requestStop).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'cron engine crashed' });
  });

  it('exits 1 when the start is refused, without running the work', async () => {
    const { notifier, sent } = fakeNotifier({ assertAvailable: vi.fn(async () => { throw new ServiceReliabilityRefusedError('refused'); }) });
    const service = new ReliableService({ name: 'svc', statePath, notifier });
    const run = vi.fn(async () => {});
    const cleanup = vi.fn(async () => {});
    expect(await runReliableService({ service, boot: async () => {}, run, requestStop: () => {}, cleanup, processSignals: fakeSignals() })).toBe(1);
    expect(run).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    // No STOPPING=1 through a notifier that was just found missing (a second, misleading error).
    expect(sent).toEqual([]);
  });

  it('still announces STOPPING=1 when the notifier is available but a boot hook fails', async () => {
    const { notifier, sent } = fakeNotifier();
    const service = new ReliableService({ name: 'svc', statePath, notifier });
    expect(await runReliableService({
      service, boot: async () => { throw new Error('boot'); }, run: async () => {}, requestStop: () => {}, cleanup: async () => {}, processSignals: fakeSignals(),
    })).toBe(1);
    expect(sent.map((fields) => fields[0])).toEqual(['STOPPING=1']);
  });

  it('bounds a drain that never settles and exits 1', async () => {
    const signals = fakeSignals();
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    const cleanup = vi.fn(async () => {});
    let running = false;
    const exit = runReliableService({
      service,
      boot: async () => {},
      run: () => { running = true; return new Promise<void>(() => {}); },
      requestStop: () => {},
      cleanup,
      drainTimeoutMs: 50,
      processSignals: signals,
    });
    await vi.waitFor(() => expect(running).toBe(true));
    signals.emit('SIGTERM');
    expect(await exit).toBe(1);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'stop drain exceeded 50 ms' });
  });

  it('does not start the work when the stop arrives during the boot', async () => {
    const signals = fakeSignals();
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    const run = vi.fn(async () => {});
    const requestStop = vi.fn();
    const cleanup = vi.fn(async () => {});
    const code = await runReliableService({
      service,
      boot: async () => { signals.emit('SIGTERM'); },
      run,
      requestStop,
      cleanup,
      drainTimeoutMs: 50,
      processSignals: signals,
    });
    expect(code).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(requestStop).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect((await readServiceState(statePath))?.state).toBe('stopped');
  });

  it('exits 0 when the work ends by itself (kill-switch)', async () => {
    const service = new ReliableService({ name: 'svc', statePath, notifier: fakeNotifier().notifier });
    expect(await runReliableService({
      service, boot: async () => {}, run: async () => {}, requestStop: () => {}, cleanup: async () => {}, processSignals: fakeSignals(),
    })).toBe(0);
  });
});

describe('runReliableService in a real process with the CLI shutdown manager', () => {
  // The CLI installs a global SIGTERM handler that calls process.exit within
  // milliseconds; found by the end-to-end run: the stop never reached STOPPING=1,
  // the state stayed "ready" and the interrupted task was never released.
  it.skipIf(process.platform === 'win32')('finishes its own stop (drain, cleanup, final state) before the process exits', async () => {
    const fixture = path.join(import.meta.dirname, '..', 'fixtures', 'reliable-service-signal-owner.ts');
    const marker = path.join(dir, 'cleanup.marker');
    const child = spawn(process.execPath, ['--import', 'tsx', fixture, statePath, marker], {
      cwd: path.join(import.meta.dirname, '..', '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('RUNNING')) resolve();
      });
      child.once('exit', () => reject(new Error(`child exited before RUNNING:\n${output}`)));
    });
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect((await readServiceState(statePath))?.state).toBe('stopped');
  }, 30_000);
});
