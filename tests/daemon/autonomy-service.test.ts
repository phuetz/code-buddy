import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FleetAutonomousDaemon, type DaemonRunSummary } from '../../src/daemon/autonomous-daemon.js';
import type { FleetAutonomousLoop, TickResult } from '../../src/daemon/autonomous-loop.js';
import { runAutonomyService } from '../../src/daemon/autonomy-service.js';
import { readServiceState, type ProcessSignals } from '../../src/daemon/reliable-service.js';
import type { NotifySender } from '../../src/daemon/systemd-notifier.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

function fakeSignals(): ProcessSignals & { emit(signal: NodeJS.Signals): void } {
  const emitter = new EventEmitter();
  return {
    on: (signal, listener) => emitter.on(signal, listener),
    removeListener: (signal, listener) => emitter.removeListener(signal, listener),
    emit: (signal) => { emitter.emit(signal, signal); },
  };
}

function recorder(): { notifier: NotifySender; sent: string[][] } {
  const sent: string[][] = [];
  return {
    sent,
    notifier: { assertAvailable: async () => {}, send: async (fields) => { sent.push(fields); } },
  };
}

/** A loop whose tick runs until the service stop aborts it (a long LLM turn). */
function blockingLoop(signal: AbortSignal, started: () => void): FleetAutonomousLoop {
  return {
    tick: vi.fn(async (): Promise<TickResult> => {
      started();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { outcome: 'interrupted', taskId: 't1', detail: 'interrupted: service stopping' };
    }),
  } as unknown as FleetAutonomousLoop;
}

let dir: string;
let statePath: string;

beforeEach(() => {
  dir = makeTmpDir('autonomy-service-');
  statePath = path.join(dir, 'autonomy-service-state.json');
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTestDir(dir);
});

describe('runAutonomyService', () => {
  it('a stop cancels the running turn instead of waiting for it, then exits 0', async () => {
    const signals = fakeSignals();
    const { notifier, sent } = recorder();
    let tickStarted = false;
    let initSignal: AbortSignal | undefined;
    let finished: DaemonRunSummary | undefined | 'not-called' = 'not-called';
    const exit = runAutonomyService({
      statePath,
      notifier,
      heartbeatMs: 0,
      processSignals: signals,
      drainTimeoutMs: 5_000,
      init: async (signal) => {
        initSignal = signal;
        return new FleetAutonomousDaemon({ loop: blockingLoop(signal, () => { tickStarted = true; }), intervalMs: 60_000 });
      },
      finish: (summary) => { finished = summary; },
    });
    await vi.waitFor(() => expect(tickStarted).toBe(true));
    expect(sent[0]).toEqual(['READY=1', 'STATUS=codebuddy-autonomy ready']);
    const started = Date.now();
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(initSignal?.aborted).toBe(true);
    expect(finished).toEqual({ ticks: 1, outcomes: { interrupted: 1 }, stoppedReason: 'stopped' });
    expect(sent.at(-1)).toEqual(['STOPPING=1', 'STATUS=codebuddy-autonomy stopping']);
    expect((await readServiceState(statePath))?.state).toBe('stopped');
  });

  it('withholds the watchdog heartbeat while a tick outlives its bound', async () => {
    const signals = fakeSignals();
    const { notifier, sent } = recorder();
    let tickStarted = false;
    const exit = runAutonomyService({
      statePath,
      notifier,
      heartbeatMs: 20,
      maxTickMs: 150,
      processSignals: signals,
      init: async (signal) => new FleetAutonomousDaemon({ loop: blockingLoop(signal, () => { tickStarted = true; }), intervalMs: 60_000 }),
      finish: () => {},
    });
    await vi.waitFor(() => expect(tickStarted).toBe(true));
    const pulses = () => sent.filter((fields) => fields[0] === 'WATCHDOG=1').length;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const whileYoung = pulses();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(whileYoung).toBeGreaterThanOrEqual(1);
    expect(pulses()).toBe(whileYoung);
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
  });

  it('fails closed when the init fails: no READY, journal closed, exit 1', async () => {
    const { notifier, sent } = recorder();
    const finish = vi.fn();
    const code = await runAutonomyService({
      statePath,
      notifier,
      heartbeatMs: 0,
      processSignals: fakeSignals(),
      init: async () => { throw new Error('model inventory unreadable'); },
      finish,
    });
    expect(code).toBe(1);
    expect(sent).toEqual([['STOPPING=1', 'STATUS=codebuddy-autonomy stopping']]);
    expect(finish).toHaveBeenCalledWith(undefined);
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'model inventory unreadable' });
  });

  it('exits 1 when the loop fails after READY', async () => {
    const loop = { tick: vi.fn(async () => ({ outcome: 'idle' })) } as unknown as FleetAutonomousLoop;
    const code = await runAutonomyService({
      statePath,
      notifier: recorder().notifier,
      heartbeatMs: 0,
      processSignals: fakeSignals(),
      init: async () => new FleetAutonomousDaemon({ loop, onTick: () => { throw new Error('briefing crashed'); } }),
      finish: () => {},
    });
    expect(code).toBe(1);
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'briefing crashed' });
  });
});
