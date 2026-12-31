import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { recordAnalytics } = vi.hoisted(() => ({ recordAnalytics: vi.fn() }));
vi.mock('../../src/database/repositories/analytics-repository.js', () => ({
  getAnalyticsRepository: () => ({ recordAnalytics }),
  AnalyticsRepository: vi.fn(),
}));

import { CostTracker } from '../../src/utils/cost-tracker.js';

// `buddy insights cost` runs in a new process: it only knows what an earlier
// process left on disk, even after a single request.
describe('cost history across processes', () => {
  let home: string;


  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'cost-history-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([true, false])('keeps one paid request for the next process (useSQLite=%s)', useSQLite => {
    const first = new CostTracker({ useSQLite });
    const usage = first.recordUsage(1000, 500, 'grok-3-latest');
    expect(usage.cost).toBeGreaterThan(0);

    const report = new CostTracker({ useSQLite }).getReport();
    expect(report.totalCost).toBeCloseTo(usage.cost, 10);
    expect(report.dailyCost).toBeCloseTo(usage.cost, 10);
    expect(report.sessionCost).toBe(0);
  });

  it('does not overwrite what a concurrent process recorded', () => {
    const daemon = new CostTracker();
    const cli = new CostTracker();
    const a = daemon.recordUsage(1000, 500, 'grok-3-latest');
    const b = cli.recordUsage(2000, 500, 'grok-3-latest');
    const c = daemon.recordUsage(3000, 500, 'grok-3-latest');

    const report = new CostTracker().getReport();
    expect(report.totalCost).toBeCloseTo(a.cost + b.cost + c.cost, 10);
    expect(report.modelBreakdown['grok-3-latest']?.calls).toBe(3);
  });

  it('stays empty after clearHistory', () => {
    const tracker = new CostTracker();
    tracker.recordUsage(1000, 500, 'grok-3-latest');
    tracker.clearHistory();
    expect(new CostTracker().getReport().totalCost).toBe(0);
  });

  it('writes nothing when history tracking is off', () => {
    new CostTracker({ trackHistory: false }).recordUsage(1000, 500, 'grok-3-latest');
    expect(new CostTracker().getReport().totalCost).toBe(0);
  });
});
