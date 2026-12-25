import { describe, expect, it } from 'vitest';
import { assessMeasuredFallback } from '../helpers/mobile-lisa-3d-probe.mjs';

const windows = (cadences: number[]) => cadences.map((fps, index) => ({
  // The review published rounded FPS, not its raw frame counters. Reconstruct
  // coherent synthetic windows with integer intervals for those same cadences.
  sequence: index + 1, elapsedMs: Math.ceil(fps * 4) * 1000 / fps, intervals: Math.ceil(fps * 4),
  fps, eligible: index > 0,
}));

describe('Lisa 3D — verdict de recette fondé sur les mesures', () => {
  it('accepts the independent review trace without requiring fallback', () => {
    const trace = windows([19.92, 19.92, 12.95, 16.68, 16.68, 16.68, 16.54, 15.44]);
    expect(assessMeasuredFallback({ failed: false, performanceWindows: trace }).conditionReached).toBe(false);
  });

  it('accepts a fast CPU profile without treating its throttle multiplier as FPS', () => {
    expect(assessMeasuredFallback({ failed: false, performanceWindows: windows([30, 30, 30]) }).conditionReached).toBe(false);
  });

  it('requires fallback once two eligible windows are actually slow', () => {
    const trace = windows([30, 8, 7]);
    expect(() => assessMeasuredFallback({ failed: false, performanceWindows: trace })).toThrow('did not trigger');
    expect(assessMeasuredFallback({ failed: true, fallbackStats: { performanceWindows: trace } }).conditionReached).toBe(true);
  });

  it('does not count warm-up, one slow window, an interrupted streak, or exactly 12 FPS', () => {
    for (const cadences of [[5, 6, 30], [30, 5, 20, 6], [30, 12, 12]]) {
      expect(assessMeasuredFallback({ failed: false, performanceWindows: windows(cadences) }).conditionReached).toBe(false);
    }
  });

  it('rejects a false fallback above the threshold', () => {
    expect(() => assessMeasuredFallback({ failed: true, performanceWindows: windows([30, 20, 20]) })).toThrow('without two');
  });

  it('labels an insufficient QA workload separately from a product defect', () => {
    expect(() => assessMeasuredFallback({ failed: false, performanceWindows: windows([30, 20, 20]) }, { requireSlow: true })).toThrow('QA workload');
  });

  it('requires observed frames and time instead of accepting an arbitrary FPS field', () => {
    const trace = windows([30, 8, 7]);
    trace[1]!.intervals = 120;
    expect(() => assessMeasuredFallback({ failed: true, performanceWindows: trace })).toThrow('measured frames/time');
  });
});
