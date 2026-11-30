/**
 * Unit tests for the no-effect game input detector (reimplemented cleanly from
 * the still-input concept with configurable JSON thresholds and edge-case safety).
 * One `it()` per behavior.
 */
import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import {
  loadInputEffectConfig,
  parseInputEffectConfig,
} from '../../src/config/input-effect-config.js';
import {
  computeGameStateFingerprint,
  createInputEffectDetector,
} from '../../src/browser-automation/input-effect-detector.js';

describe('InputEffectDetector', () => {
  it('loads default threshold (3) and volatile/clock field lists from validated JSON config', () => {
    const config = loadInputEffectConfig({ HOME: tmpdir() });
    expect(config.consecutiveThreshold).toBe(3);
    expect(config.volatileKeys).toContain('fps');
    expect(config.volatileKeys).toContain('clock');
    expect(config.clockKeys).toContain('gameSeconds');
  });

  it('rejects invalid threshold values with clear error messages', () => {
    const valid = loadInputEffectConfig({ HOME: tmpdir() });
    expect(() => parseInputEffectConfig({ ...valid, consecutiveThreshold: 0 })).toThrow(
      /consecutiveThreshold/,
    );
    expect(() => parseInputEffectConfig({ ...valid, consecutiveThreshold: 2.5 })).toThrow(
      /consecutiveThreshold/,
    );
    expect(() => parseInputEffectConfig({ ...valid, clockKeys: [] })).toThrow(/clockKeys/);
  });

  it('stays ok for 2 no-effect inputs then signals unchanged on the 3rd when only clock and FPS vary', () => {
    const detector = createInputEffectDetector(undefined, { HOME: tmpdir() });
    detector.observe({ player: { x: 10, y: 5 }, menuOpen: true, gameSeconds: 1.0, fps: 60.0 });

    const r1 = detector.recordAction({
      player: { x: 10, y: 5 },
      menuOpen: true,
      gameSeconds: 1.2,
      fps: 59.7,
    });
    expect(r1.status).toBe('ok');
    expect(r1.stepOutcome).toBe('unchanged');
    expect(r1.consecutiveNoEffect).toBe(1);

    const r2 = detector.recordAction({
      player: { x: 10, y: 5 },
      menuOpen: true,
      gameSeconds: 1.4,
      fps: 60.3,
    });
    expect(r2.status).toBe('ok');
    expect(r2.consecutiveNoEffect).toBe(2);

    const r3 = detector.recordAction({
      player: { x: 10, y: 5 },
      menuOpen: true,
      gameSeconds: 1.6,
      fps: 60.1,
    });
    expect(r3.status).toBe('unchanged');
    expect(r3.consecutiveNoEffect).toBe(3);
    expect(r3.message).toMatch(/unchanged/i);
  });

  it('signals frozen after 3 consecutive no-effect inputs when the game clock does not advance', () => {
    const detector = createInputEffectDetector(undefined, { HOME: tmpdir() });
    detector.observe({ player: { x: 0, hp: 100 }, paused: true, gameSeconds: 12.5, fps: 60 });

    expect(
      detector.recordAction({ player: { x: 0, hp: 100 }, paused: true, gameSeconds: 12.5, fps: 0 })
        .status,
    ).toBe('ok');
    expect(
      detector.recordAction({ player: { x: 0, hp: 100 }, paused: true, gameSeconds: 12.5, fps: 0 })
        .status,
    ).toBe('ok');

    const third = detector.recordAction({
      player: { x: 0, hp: 100 },
      paused: true,
      gameSeconds: 12.5,
      fps: 0,
    });
    expect(third.status).toBe('frozen');
    expect(third.stepOutcome).toBe('frozen');
    expect(third.consecutiveNoEffect).toBe(3);
    expect(third.message).toMatch(/frozen/i);
  });

  it('resets the consecutive counter as soon as an action changes game state while keeping cumulative total', () => {
    const detector = createInputEffectDetector(undefined, { HOME: tmpdir() });
    detector.observe({ score: 0, x: 0, clock: 1.0 });

    detector.recordAction({ score: 0, x: 0, clock: 1.1 });
    detector.recordAction({ score: 0, x: 0, clock: 1.2 });

    const moved = detector.recordAction({ score: 1, x: 2, clock: 1.3 });
    expect(moved.status).toBe('ok');
    expect(moved.stepOutcome).toBe('changed');
    expect(moved.consecutiveNoEffect).toBe(0);
    expect(moved.totalNoEffect).toBe(2);

    const next = detector.recordAction({ score: 1, x: 2, clock: 1.4 });
    expect(next.status).toBe('ok');
    expect(next.consecutiveNoEffect).toBe(1);
    expect(next.totalNoEffect).toBe(3);
  });

  it('ignores nested volatile metrics (stats.fps, timing.deltaTime) and key insertion order', () => {
    const a = computeGameStateFingerprint(
      {
        entities: [{ id: 'kart', pos: { y: 2, x: 1 } }],
        stats: { fps: 58.9, frameCount: 400 },
        timing: { deltaTime: 0.0167, timestamp: 1700000001 },
      },
      undefined,
      { HOME: tmpdir() },
    );
    const b = computeGameStateFingerprint(
      {
        timing: { timestamp: 1700000555, deltaTime: 0.0172 },
        stats: { frameCount: 405, fps: 61.2 },
        entities: [{ pos: { x: 1, y: 2 }, id: 'kart' }],
      },
      undefined,
      { HOME: tmpdir() },
    );

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.fingerprint).toBe(b.fingerprint);
    }
  });

  it('handles circular references and BigInt values safely without throwing', () => {
    const detector = createInputEffectDetector(undefined, { HOME: tmpdir() });

    const makeCircularState = (clock: number) => {
      const world: Record<string, unknown> = { seed: 9007199254740993n, level: 1, clock };
      world.self = world;
      return world;
    };

    detector.observe(makeCircularState(1.0));
    expect(() => detector.recordAction(makeCircularState(1.1))).not.toThrow();
    detector.recordAction(makeCircularState(1.2));
    const third = detector.recordAction(makeCircularState(1.3));

    expect(third.status).toBe('unchanged');
    expect(third.warnings).toContain('circular_reference');
  });

  it('returns a clear unserializable outcome instead of throwing when state is opaque or throws on access', () => {
    const detector = createInputEffectDetector(undefined, { HOME: tmpdir() });
    detector.observe({ x: 1, clock: 0.5 });

    const brokenState = {};
    Object.defineProperty(brokenState, 'player', {
      enumerable: true,
      get() {
        throw new Error('Detached WebGL context');
      },
    });

    const res = detector.recordAction(brokenState);
    expect(res.status).toBe('ok');
    expect(res.stepOutcome).toBe('unserializable');
    expect(res.message).toMatch(/Detached WebGL context/);

    const fnRes = detector.recordTransition(() => {}, { x: 1 });
    expect(fnRes.stepOutcome).toBe('unserializable');
    expect(fnRes.message).toMatch(/function/i);
  });

  it('honors a custom configurable consecutive threshold', () => {
    const detector = createInputEffectDetector({ consecutiveThreshold: 5 }, { HOME: tmpdir() });
    detector.observe({ x: 3, gameSeconds: 0 });

    for (let i = 1; i <= 4; i++) {
      const step = detector.recordAction({ x: 3, gameSeconds: i });
      expect(step.status).toBe('ok');
    }
    const fifth = detector.recordAction({ x: 3, gameSeconds: 5 });
    expect(fifth.status).toBe('unchanged');
    expect(fifth.threshold).toBe(5);
  });
});
