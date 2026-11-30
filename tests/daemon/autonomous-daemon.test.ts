import { afterEach, describe, it, expect, vi } from 'vitest';
import { isServiceReliabilityEnabled } from '../../src/daemon/service-reliability';
import { FleetAutonomousDaemon } from '../../src/daemon/autonomous-daemon';
import type { FleetAutonomousLoop, TickResult } from '../../src/daemon/autonomous-loop';

function fakeLoop(outcomes: TickResult['outcome'][]): { loop: FleetAutonomousLoop; ticks: () => number } {
  let i = 0;
  const loop = {
    tick: vi.fn(async (): Promise<TickResult> => {
      const outcome = outcomes[Math.min(i, outcomes.length - 1)] ?? 'idle';
      i += 1;
      return { outcome };
    }),
  } as unknown as FleetAutonomousLoop;
  return { loop, ticks: () => i };
}

describe('FleetAutonomousDaemon', () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    ['true', true], [' TRUE ', true], ['1', true], [' 1 ', true],
    ['', false], ['false', false], ['yes', false], [undefined, false],
  ])('interprets the reliability flag %s as %s', (value, expected) => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', value);
    expect(isServiceReliabilityEnabled()).toBe(expected);
  });

  it('runs a bounded number of ticks and sleeps between them', async () => {
    const { loop } = fakeLoop(['completed', 'completed', 'idle']);
    const sleep = vi.fn(async () => {});
    const seen: number[] = [];
    const daemon = new FleetAutonomousDaemon({
      loop, intervalMs: 5, sleep, onTick: (_r, n) => seen.push(n),
    });

    const summary = await daemon.run({ maxTicks: 3 });

    expect(summary.ticks).toBe(3);
    expect(summary.stoppedReason).toBe('maxTicks');
    expect(summary.outcomes).toEqual({ completed: 2, idle: 1 });
    expect(seen).toEqual([1, 2, 3]);
    // sleeps between ticks only: maxTicks - 1
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(daemon.isRunning()).toBe(false);
  });

  it('stops cleanly when stop() is called from a tick callback', async () => {
    const { loop } = fakeLoop(['idle']);
    const daemon = new FleetAutonomousDaemon({
      loop, sleep: async () => {},
      onTick: (_r, n) => { if (n === 2) daemon.stop(); },
    });
    const summary = await daemon.run({ maxTicks: 100 });
    expect(summary.ticks).toBe(2);
    expect(summary.stoppedReason).toBe('stopped');
  });

  it('wake() cuts the interval short for immediate, message-queue-style ticks', async () => {
    const { loop } = fakeLoop(['idle', 'idle']);
    // Long interval so the second tick would never arrive in time without wake().
    const daemon = new FleetAutonomousDaemon({ loop, intervalMs: 100_000 });
    const run = daemon.run({ maxTicks: 2 });
    // First tick fires immediately; daemon is now waiting ~100s. Wake it.
    await new Promise((r) => setTimeout(r, 15));
    daemon.wake();
    const summary = await run;
    expect(summary.ticks).toBe(2);
    expect(summary.stoppedReason).toBe('maxTicks');
  });

  it('ticks on an external event (eventSourceFactory) and stops the source on exit', async () => {
    const { loop } = fakeLoop(['idle', 'idle']);
    let capturedWake: (() => void) | undefined;
    const stop = vi.fn();
    const eventSourceFactory = vi.fn((wake: () => void) => { capturedWake = wake; return { stop }; });
    // Long interval so polling cannot explain the second tick (no injected sleep
    // → real interruptible wait, which wake() cuts short).
    const daemon = new FleetAutonomousDaemon({ loop, intervalMs: 100_000, eventSourceFactory });
    const run = daemon.run({ maxTicks: 2 });
    // First tick fires immediately; daemon now waiting ~100s. Fire an external event.
    await new Promise((r) => setTimeout(r, 15));
    capturedWake?.();
    const summary = await run;

    expect(summary.ticks).toBe(2);
    expect(eventSourceFactory).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1); // cleaned up on exit
  });

  it('cleans up a rejected tick in reliability mode while retaining the historical path', async () => {
    for (const reliable of [false, true]) {
      if (reliable) vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
      else vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', undefined);
      const stop = vi.fn();
      const tick = vi.fn(async () => { throw new Error('QA_AFTER_START'); });
      const daemon = new FleetAutonomousDaemon({
        loop: { tick } as unknown as FleetAutonomousLoop,
        eventSourceFactory: () => ({ stop }),
      });
      await expect(daemon.run()).rejects.toThrow('QA_AFTER_START');
      expect(tick).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(daemon.isRunning()).toBe(!reliable);
    }
  });

  it('clears the running flag when the event source factory throws in reliability mode', async () => {
    vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
    const { loop } = fakeLoop(['idle']);
    const daemon = new FleetAutonomousDaemon({ loop, eventSourceFactory: () => { throw new Error('factory failed'); } });
    await expect(daemon.run()).rejects.toThrow('factory failed');
    expect(daemon.isRunning()).toBe(false);
  });

  it('exposes the age of the tick in progress, and nothing between ticks', async () => {
    let release!: () => void;
    const loop = {
      tick: vi.fn(() => new Promise<TickResult>((resolve) => { release = () => resolve({ outcome: 'idle' }); })),
    } as unknown as FleetAutonomousLoop;
    const daemon = new FleetAutonomousDaemon({ loop, sleep: async () => {} });
    expect(daemon.currentTickAgeMs()).toBeUndefined();
    const run = daemon.run({ maxTicks: 1 });
    await vi.waitFor(() => expect(daemon.currentTickAgeMs()).toBeDefined());
    expect(daemon.currentTickAgeMs(Date.now() + 60_000)).toBeGreaterThanOrEqual(60_000);
    release();
    await run;
    expect(daemon.currentTickAgeMs()).toBeUndefined();
  });

  it('reports a stop during the wait between ticks as stopped in reliability mode only', async () => {
    for (const reliable of [false, true]) {
      vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', reliable ? 'true' : '');
      const { loop } = fakeLoop(['idle']);
      const daemon = new FleetAutonomousDaemon({ loop, intervalMs: 60_000 });
      const run = daemon.run({ maxTicks: 5 });
      await vi.waitFor(() => expect(loop.tick).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 10));
      daemon.stop();
      const summary = await run;
      expect(summary.ticks).toBe(1);
      expect(summary.stoppedReason).toBe(reliable ? 'stopped' : 'maxTicks');
    }
  });

  it('does not tick when the kill-switch is off', async () => {
    const { loop, ticks } = fakeLoop(['idle']);
    const daemon = new FleetAutonomousDaemon({ loop, enabled: () => false, sleep: async () => {} });
    const summary = await daemon.run({ maxTicks: 5 });
    expect(summary.ticks).toBe(0);
    expect(summary.stoppedReason).toBe('disabled');
    expect(ticks()).toBe(0);
  });
});
