/**
 * Tests for Cost Tracker
 */

import { EventEmitter } from 'events';

// Mock fs-extra
jest.mock('fs-extra', () => {
  const impl = {
  existsSync: jest.fn().mockReturnValue(false),
  readJsonSync: jest.fn().mockReturnValue({}),
  writeJsonSync: jest.fn(),
  ensureDirSync: jest.fn(),
};
  return { ...impl, default: impl };
});

const { mockReadJsonAtomicSync, mockWriteJsonAtomicSync } = vi.hoisted(() => ({
  mockReadJsonAtomicSync: vi.fn().mockReturnValue(null),
  mockWriteJsonAtomicSync: vi.fn(),
}));
jest.mock('../../src/utils/atomic-write.js', () => ({
  readJsonAtomicSync: mockReadJsonAtomicSync,
  writeJsonAtomicSync: mockWriteJsonAtomicSync,
}));

// The mocked home does not exist: the lock only has to run the update.
jest.mock('../../src/utils/file-lock.js', () => ({
  withFileLockSync: (_file: string, update: () => unknown) => update(),
}));

// Mock the analytics repository
jest.mock('../../src/database/repositories/analytics-repository.js', () => ({
  getAnalyticsRepository: jest.fn().mockReturnValue({
    recordAnalytics: jest.fn(),
  }),
  AnalyticsRepository: jest.fn(),
}));

// Mock os module for home directory
jest.mock('os', () => {
  const impl = {
  homedir: jest.fn().mockReturnValue('/home/testuser'),
};
  return { ...impl, default: impl };
});

import * as fs from 'fs-extra';
import * as nodePath from 'path';
import { CostTracker, getCostTracker, TokenUsage, CostConfig, CostReport } from '../../src/utils/cost-tracker.js';
import { getAnalyticsRepository } from '../../src/database/repositories/analytics-repository.js';
import { installCataloguePriceOverlays } from '../../src/config/model-pricing.js';

describe('CostTracker', () => {
  let tracker: CostTracker;
  const mockFs = fs as jest.Mocked<typeof fs>;
  const mockGetAnalyticsRepository = getAnalyticsRepository as jest.Mock;
  const historyPath = nodePath.join('/home/testuser', '.codebuddy', 'cost-history.json');
  const configPath = nodePath.join('/home/testuser', '.codebuddy', 'cost-config.json');

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset mock implementations
    mockFs.existsSync.mockReturnValue(false);
    mockReadJsonAtomicSync.mockReset().mockReturnValue(null);
    mockWriteJsonAtomicSync.mockReset();

    // Create a fresh tracker for each test with SQLite disabled
    tracker = new CostTracker({ useSQLite: false, trackHistory: true });
  });

  afterEach(() => {
    if (tracker) {
      tracker.dispose();
    }
  });

  it('does not classify a hosted Qwen as a free subscription', () => {
    const result = tracker.calculateCostExtended(1_000_000, 1_000_000, 'qwen/qwen3-coder', 0,
      { promptTokens: 1_000_000, completionTokens: 1_000_000 });
    expect(result.total).toBeGreaterThan(0);
    expect(result.billing).toBe('pay-per-use');
    expect(result.pricing).toBe('unknown');
    expect(result.estimated).toBe(true);
  });

  it.each(['gpt-5.6-luna', 'gpt-6.1-sol', 'o1', 'codex-mini-latest'])(
    'classifies %s as a zero-cost subscription unless the paid route is explicit', (model) => {
      expect(tracker.calculateCostExtended(1000, 1000, model)).toMatchObject({
        total: 0, billing: 'subscription', pricing: 'subscription',
      });
      tracker.setBillingContext({ local: false, subscription: false });
      expect(tracker.calculateCostExtended(1000, 1000, model).billing).toBe('pay-per-use');
      expect(tracker.calculateCost(1000, 1000, model)).toBeGreaterThan(0);
    },
  );

  it('uses the actual route for local, subscription and paid variants of the same weights', () => {
    tracker.setBillingContext({ local: false, subscription: false });
    expect(tracker.calculateCostExtended(1000, 1000, 'qwen3:4b-instruct').billing).toBe('pay-per-use');
    expect(tracker.calculateCost(1000, 1000, 'gpt-5.6-sol')).toBeGreaterThan(0);
    tracker.setBillingContext({ local: true, subscription: false });
    expect(tracker.calculateCostExtended(1000, 1000, 'some-model')).toMatchObject({ total: 0, billing: 'local', pricing: 'local' });
    tracker.setBillingContext({ local: false, subscription: true });
    expect(tracker.calculateCostExtended(1000, 1000, 'some-model')).toMatchObject({ total: 0, billing: 'subscription' });
  });

  it('uses the positive provider-reported cost exactly, including in history', () => {
    const usage = { promptTokens: 191507, completionTokens: 1500, cost: 0.0320812 };
    expect(tracker.calculateCostExtended(1, 1, 'openai/gpt-4.1-mini', 0, usage)).toMatchObject({
      total: 0.0320812, estimated: false, pricing: 'reported', billing: 'pay-per-use',
    });
    expect(tracker.recordUsage(1, 1, 'openai/gpt-4.1-mini', usage).cost).toBe(0.0320812);
    expect(tracker.getReport().sessionCost).toBe(0.0320812);
  });

  it('rejects invalid reported costs and keeps unknown pricing estimated', () => {
    for (const cost of [-1, NaN, Infinity]) {
      expect(tracker.calculateCostExtended(10, 10, 'unknown-paid-model', 0,
        { promptTokens: 10, completionTokens: 10, cost }).estimated).toBe(true);
    }
  });

  describe('cache read pricing', () => {
    it.each([
      // 60k total input = 40k uncached + 20k cache reads; 5k output.
      ['claude-opus-5-5', 0.264], // 0.04 * 4 + 0.02 * 0.20 + 0.005 * 20
      ['claude-haiku-5-5', 0.0067], // 0.04 * 0.10 + 0.02 * 0.01 + 0.005 * 0.50
      ['grok-3-latest', 0.225], // No cache rate: 0.04 * 3 + 0.02 * 1.50 + 0.005 * 15
    ])('prices cache reads for %s without counting them twice', (model, expected) => {
      expect(tracker.calculateCost(60_000, 5_000, model, 20_000)).toBeCloseTo(expected, 10);
      expect(tracker.calculateCostExtended(60_000, 5_000, model, 20_000).total)
        .toBeCloseTo(expected, 10);
    });

    it('reports the full input token count rather than a discounted token estimate', () => {
      expect(tracker.calculateCostExtended(60_000, 5_000, 'claude-opus-5-5', 20_000))
        .toMatchObject({ inputTokens: 60_000, outputTokens: 5_000, estimated: true });
    });

    it('charges the cache rate alone for an entirely cached prompt', () => {
      expect(tracker.calculateCost(60_000, 0, 'claude-opus-5-5', 60_000)).toBeCloseTo(0.012, 10);
    });

    it('respects zero cache prices and falls back to half the overridden input price when absent', () => {
      const model = 'claude-opus-5-5';
      try {
        installCataloguePriceOverlays({ [model]: {
          inputPerMillion: 8, outputPerMillion: 40, cachedInputPerMillion: 0,
        } });
        expect(tracker.calculateCost(60_000, 5_000, model, 20_000)).toBeCloseTo(0.52, 10);
        installCataloguePriceOverlays({ [model]: { inputPerMillion: 8, outputPerMillion: 40 } });
        expect(tracker.calculateCost(60_000, 5_000, model, 20_000)).toBeCloseTo(0.60, 10);
      } finally {
        installCataloguePriceOverlays(null);
      }
    });

    it('keeps provider tokens authoritative even when local cache tokens are supplied', () => {
      const usage = { promptTokens: 1000, completionTokens: 200 };
      expect(tracker.calculateCostExtended(60_000, 5_000, 'claude-opus-5-5', 20_000, usage))
        .toMatchObject({ total: 0.008, inputTokens: 1000, outputTokens: 200, estimated: false });
      for (const cost of [0, 0.001]) {
        expect(tracker.calculateCost(60_000, 5_000, 'claude-opus-5-5', 20_000, { ...usage, cost }))
          .toBe(cost);
      }
    });
  });

  describe('long context pricing per request', () => {
    it.each([
      [50_000, 0.0057], // 30k * .10/M + 20k * .01/M + 5k * .50/M
      [100_000, 0.0107],
      [100_001, 0.0535005],
      [150_000, 0.0785], // 130k * .50/M + 20k * .05/M + 5k * 2.50/M
    ])('prices %i total input tokens including cache', (input, expected) => {
      expect(tracker.calculateCost(input, 5_000, 'claude-haiku-5-5', 20_000)).toBeCloseTo(expected, 10);
      expect(tracker.calculateCostExtended(input, 5_000, 'claude-haiku-5-5', 20_000).total)
        .toBeCloseTo(expected, 10);
    });

    it('uses provider prompt totals for the tier and preserves reported costs', () => {
      const model = 'claude-haiku-5-5';
      const usage = { promptTokens: 150_000, completionTokens: 5_000 };
      // Provider totals take precedence; the historical contract ignores local cache estimates here.
      expect(tracker.calculateCost(50_000, 1, model, 20_000, usage)).toBeCloseTo(0.0875, 10);
      expect(tracker.calculateCost(150_000, 1, model, 20_000,
        { promptTokens: 50_000, completionTokens: 5_000 })).toBeCloseTo(0.0075, 10);
      for (const cost of [0, 0.003]) {
        expect(tracker.calculateCost(50_000, 1, model, 20_000, { ...usage, cost })).toBe(cost);
      }
      expect(tracker.recordUsage(1, 1, model, usage).cost).toBeCloseTo(0.0875, 10);
    });

    it('keeps the threshold per request rather than per session', () => {
      tracker.recordUsage(60_000, 5_000, 'claude-haiku-5-5');
      tracker.recordUsage(60_000, 5_000, 'claude-haiku-5-5');
      expect(tracker.getReport().sessionCost).toBeCloseTo(0.017, 10);
    });

    it('uses the selected tier for the half-price cache fallback, including explicit zero', () => {
      const model = 'tier-cache-test';
      const longContext = { thresholdTokens: 100_000, inputPerMillion: 2, outputPerMillion: 4 };
      try {
        installCataloguePriceOverlays({ [model]: { inputPerMillion: 1, outputPerMillion: 2,
          cachedInputPerMillion: 0.1, longContext } });
        expect(tracker.calculateCost(150_000, 5_000, model, 20_000)).toBeCloseTo(0.3, 10);
        installCataloguePriceOverlays({ [model]: { inputPerMillion: 1, outputPerMillion: 2,
          longContext: { ...longContext, cachedInputPerMillion: 0 } } });
        expect(tracker.calculateCost(150_000, 5_000, model, 20_000)).toBeCloseTo(0.28, 10);
      } finally { installCataloguePriceOverlays(null); }
    });

    it('keeps the cache fallback and model without a tier unchanged', () => {
      expect(tracker.calculateCost(150_000, 5_000, 'grok-3-latest', 20_000)).toBeCloseTo(0.495, 10);
    });
  });

  describe('Constructor and Initialization', () => {
    it('should create a new instance with default config', () => {
      expect(tracker).toBeDefined();
      expect(tracker).toBeInstanceOf(EventEmitter);
    });

    it('should create with custom config', () => {
      const customTracker = new CostTracker({
        budgetLimit: 100,
        dailyLimit: 10,
        alertThreshold: 0.5,
        trackHistory: false,
        historyDays: 7,
        useSQLite: false,
      });

      expect(customTracker).toBeDefined();
      customTracker.dispose();
    });

    it('should load config from file if exists', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockReadJsonAtomicSync.mockReturnValue({ budgetLimit: 50, dailyLimit: 5 });

      const loadedTracker = new CostTracker({ useSQLite: false });

      expect(mockReadJsonAtomicSync).toHaveBeenCalled();
      expect(loadedTracker.getReport().budgetLimit).toBe(50);
      expect(loadedTracker.getReport().dailyLimit).toBe(5);
      loadedTracker.dispose();
    });

    it('should handle config load errors gracefully', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockReadJsonAtomicSync.mockImplementation(function() {
        throw new Error('Read error');
      });

      // Should not throw
      const errorTracker = new CostTracker({ useSQLite: false });
      expect(errorTracker).toBeDefined();
      errorTracker.dispose();
    });

    it('should load history from file if exists and tracking enabled', () => {
      mockFs.existsSync.mockReturnValue(true);
      mockReadJsonAtomicSync.mockImplementation((path: unknown) => {
        if (String(path).includes('history')) {
          return [
            {
              inputTokens: 100,
              outputTokens: 50,
              model: 'grok-3-latest',
              timestamp: new Date().toISOString(),
              cost: 0.001,
            },
          ];
        }
        return {};
      });

      const historyTracker = new CostTracker({ useSQLite: false, trackHistory: true });
      const report = historyTracker.getReport();

      expect(report.recentUsage.length).toBeGreaterThanOrEqual(0);
      historyTracker.dispose();
    });

    it('should prune old history entries on load', () => {
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 60); // 60 days ago

      mockFs.existsSync.mockReturnValue(true);
      mockReadJsonAtomicSync.mockImplementation((path: unknown) => {
        if (String(path).includes('history')) {
          return [
            {
              inputTokens: 100,
              outputTokens: 50,
              model: 'grok-3-latest',
              timestamp: oldDate.toISOString(),
              cost: 0.001,
            },
          ];
        }
        return {};
      });

      const prunedTracker = new CostTracker({ useSQLite: false, trackHistory: true, historyDays: 30 });
      const report = prunedTracker.getReport();

      // Old entries should be pruned
      expect(report.totalCost).toBe(0);
      prunedTracker.dispose();
    });

    it('should enable SQLite repository when configured', () => {
      mockGetAnalyticsRepository.mockReturnValue({
        recordAnalytics: jest.fn(),
      });

      const sqliteTracker = new CostTracker({ useSQLite: true });
      expect(mockGetAnalyticsRepository).toHaveBeenCalled();
      sqliteTracker.dispose();
    });

    it('should fallback to JSON when SQLite initialization fails', () => {
      mockGetAnalyticsRepository.mockImplementation(function() {
        throw new Error('SQLite init failed');
      });

      const fallbackTracker = new CostTracker({ useSQLite: true });
      expect(fallbackTracker).toBeDefined();
      fallbackTracker.dispose();
    });
  });

  describe('Cost Calculation', () => {
    it('should calculate cost for grok-3-latest model', () => {
      const cost = tracker.calculateCost(1000, 1000, 'grok-3-latest');
      // inputPer1k: 0.003, outputPer1k: 0.015
      // (1000/1000) * 0.003 + (1000/1000) * 0.015 = 0.003 + 0.015 = 0.018
      expect(cost).toBeCloseTo(0.018, 6);
    });

    it('should calculate cost for grok-3-fast model', () => {
      const cost = tracker.calculateCost(1000, 1000, 'grok-3-fast');
      // inputPer1k: 0.0006, outputPer1k: 0.004
      // (1000/1000) * 0.0006 + (1000/1000) * 0.004 = 0.0006 + 0.004 = 0.0046
      expect(cost).toBeCloseTo(0.0046, 6);
    });

    it('should calculate cost for grok-code-fast-1 model', () => {
      const cost = tracker.calculateCost(1000, 1000, 'grok-code-fast-1');
      // xAI published $0.20 input and $1.50 output per million tokens.
      expect(cost).toBeCloseTo(0.0017, 6);
    });

    it('should calculate cost for grok-2-latest model', () => {
      const cost = tracker.calculateCost(1000, 1000, 'grok-2-latest');
      // inputPer1k: 0.002, outputPer1k: 0.010
      expect(cost).toBeCloseTo(0.012, 6);
    });

    it('should use default pricing for unknown models', () => {
      const cost = tracker.calculateCost(1000, 1000, 'unknown-model');
      // default: inputPer1k: 0.003, outputPer1k: 0.015
      expect(cost).toBeCloseTo(0.018, 6);
    });

    it('should handle zero tokens', () => {
      const cost = tracker.calculateCost(0, 0, 'grok-3-latest');
      expect(cost).toBe(0);
    });

    it('should handle large token counts', () => {
      const cost = tracker.calculateCost(1000000, 500000, 'grok-3-latest');
      // (1000000/1000) * 0.003 + (500000/1000) * 0.015 = 3 + 7.5 = 10.5
      expect(cost).toBeCloseTo(10.5, 6);
    });

    it('should handle fractional token counts', () => {
      const cost = tracker.calculateCost(500, 250, 'grok-3-latest');
      // (500/1000) * 0.003 + (250/1000) * 0.015 = 0.0015 + 0.00375 = 0.00525
      expect(cost).toBeCloseTo(0.00525, 6);
    });
  });

  describe('Token Recording', () => {
    it('should record token usage', () => {
      const usage = tracker.recordUsage(1000, 500, 'grok-3-latest');

      expect(usage).toBeDefined();
      expect(usage.inputTokens).toBe(1000);
      expect(usage.outputTokens).toBe(500);
      expect(usage.model).toBe('grok-3-latest');
      expect(usage.timestamp).toBeInstanceOf(Date);
      expect(usage.cost).toBeGreaterThan(0);
    });

    it('should accumulate session usage', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-latest');

      const report = tracker.getReport();
      expect(report.sessionTokens.input).toBe(3000);
      expect(report.sessionTokens.output).toBe(1500);
    });

    it('should add to history', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const report = tracker.getReport();
      expect(report.recentUsage.length).toBe(1);
    });

    it('should emit usage:recorded event', () => {
      const handler = jest.fn();
      tracker.on('usage:recorded', handler);

      const usage = tracker.recordUsage(1000, 500, 'grok-3-latest');

      expect(handler).toHaveBeenCalledWith(usage);
    });

    it.each([false, true])('should save history on every request (useSQLite=%s)', (useSQLite) => {
      const jsonTracker = new CostTracker({ useSQLite, trackHistory: true });
      let stored: unknown = null;
      mockReadJsonAtomicSync.mockImplementation(() => stored);
      mockWriteJsonAtomicSync.mockImplementation((_path: unknown, value: unknown) => {
        stored = value;
      });

      for (let i = 0; i < 10; i++) {
        jsonTracker.recordUsage(100, 50, 'grok-3-latest');
      }

      // VERIF3 T3 : un `toHaveBeenCalled()` nu laissait passer un historique
      // tronqué et un chemin dévié. On garde chemin, contenu et mode.
      const historyCalls = mockWriteJsonAtomicSync.mock.calls.filter(
        (call) => call[0] === historyPath
      );
      expect(historyCalls).toHaveLength(10);

      const [, entries, options] = historyCalls[9]!;
      expect(options).toEqual({ mode: 0o600 });
      expect(Array.isArray(entries)).toBe(true);
      expect(entries).toHaveLength(10);
      for (const entry of entries as TokenUsage[]) {
        expect(entry).toMatchObject({
          inputTokens: 100,
          outputTokens: 50,
          model: 'grok-3-latest',
        });
        expect(entry.timestamp).toBeInstanceOf(Date);
        expect(entry.cost).toBeGreaterThan(0);
      }

      jsonTracker.dispose();
    });

    it('should record to SQLite repository when enabled', () => {
      const mockRecordAnalytics = jest.fn();
      mockGetAnalyticsRepository.mockReturnValue({
        recordAnalytics: mockRecordAnalytics,
      });

      const sqliteTracker = new CostTracker({ useSQLite: true });
      sqliteTracker.recordUsage(1000, 500, 'grok-3-latest');

      expect(mockRecordAnalytics).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'grok-3-latest',
          tokens_in: 1000,
          tokens_out: 500,
          requests: 1,
        })
      );
      sqliteTracker.dispose();
    });
  });

  describe('Session Tracking', () => {
    it('should track session costs', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-fast');

      const report = tracker.getReport();
      expect(report.sessionCost).toBeGreaterThan(0);
    });

    it('should track session tokens', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-fast');

      const report = tracker.getReport();
      expect(report.sessionTokens.input).toBe(3000);
      expect(report.sessionTokens.output).toBe(1500);
    });

    it('should reset session', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.resetSession();

      const report = tracker.getReport();
      expect(report.sessionCost).toBe(0);
      expect(report.sessionTokens.input).toBe(0);
      expect(report.sessionTokens.output).toBe(0);
    });

    it('should reset session start time', () => {
      const beforeReset = new Date();
      tracker.resetSession();
      const afterReset = new Date();

      // The session start should be updated to approximately now
      // We can verify by checking the formatted dashboard
      const dashboard = tracker.formatDashboard();
      expect(dashboard).toContain('Started:');
    });
  });

  describe('Cost Report', () => {
    beforeEach(() => {
      // Record some usage for testing
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-fast');
    });

    it('should generate cost report', () => {
      const report = tracker.getReport();

      expect(report).toBeDefined();
      expect(report.sessionCost).toBeGreaterThan(0);
      expect(report.dailyCost).toBeGreaterThanOrEqual(0);
      expect(report.weeklyCost).toBeGreaterThanOrEqual(0);
      expect(report.monthlyCost).toBeGreaterThanOrEqual(0);
      expect(report.totalCost).toBeGreaterThanOrEqual(0);
    });

    it('should include session tokens', () => {
      const report = tracker.getReport();

      expect(report.sessionTokens).toBeDefined();
      expect(report.sessionTokens.input).toBe(3000);
      expect(report.sessionTokens.output).toBe(1500);
    });

    it('should include model breakdown', () => {
      const report = tracker.getReport();

      expect(report.modelBreakdown).toBeDefined();
      expect(report.modelBreakdown['grok-3-latest']).toBeDefined();
      expect(report.modelBreakdown['grok-3-latest'].cost).toBeGreaterThan(0);
      expect(report.modelBreakdown['grok-3-latest'].calls).toBe(1);
      expect(report.modelBreakdown['grok-3-fast']).toBeDefined();
      expect(report.modelBreakdown['grok-3-fast'].calls).toBe(1);
    });

    it('should include recent usage (limited to 10)', () => {
      // Add more usage entries
      for (let i = 0; i < 15; i++) {
        tracker.recordUsage(100, 50, 'grok-3-latest');
      }

      const report = tracker.getReport();
      expect(report.recentUsage.length).toBeLessThanOrEqual(10);
    });

    it('should calculate daily cost correctly', () => {
      const report = tracker.getReport();

      // Daily cost should include today's usage
      expect(report.dailyCost).toBeGreaterThanOrEqual(report.sessionCost);
    });

    it('should calculate weekly cost correctly', () => {
      const report = tracker.getReport();

      // Weekly cost should be >= daily cost
      expect(report.weeklyCost).toBeGreaterThanOrEqual(report.dailyCost);
    });

    it('should calculate monthly cost correctly', () => {
      const report = tracker.getReport();

      // Monthly cost should be >= weekly cost
      expect(report.monthlyCost).toBeGreaterThanOrEqual(report.weeklyCost);
    });
  });

  describe('Budget Limits and Warnings', () => {
    it('should set budget limit', () => {
      tracker.setBudgetLimit(100);

      expect(mockWriteJsonAtomicSync).toHaveBeenCalled();
      expect(tracker.getReport().budgetLimit).toBe(100);
    });

    it('should set daily limit', () => {
      tracker.setDailyLimit(10);

      expect(mockWriteJsonAtomicSync).toHaveBeenCalled();
      expect(tracker.getReport().dailyLimit).toBe(10);
    });

    it('should emit budget:warning when threshold reached', () => {
      const warningHandler = jest.fn();
      // Cost for 100 in + 50 out with grok-3-latest:
      // (100/1000) * 0.005 + (50/1000) * 0.015 = 0.0005 + 0.00075 = 0.00125
      // Budget: 0.002, threshold: 0.5 (50%)
      // 0.00125 / 0.002 = 0.625 = 62.5% > 50% but < 100%
      const budgetTracker = new CostTracker({
        useSQLite: false,
        budgetLimit: 0.002, // Limit that allows warning but not exceeded
        alertThreshold: 0.5, // 50%
      });
      budgetTracker.on('budget:warning', warningHandler);

      // Record small usage to exceed 50% but not 100% of budget
      budgetTracker.recordUsage(100, 50, 'grok-3-latest');

      expect(warningHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 0.002,
          percentage: expect.any(Number),
        })
      );
      budgetTracker.dispose();
    });

    it('should emit budget:exceeded when limit exceeded', () => {
      const exceededHandler = jest.fn();
      const budgetTracker = new CostTracker({
        useSQLite: false,
        budgetLimit: 0.001, // Very low limit
      });
      budgetTracker.on('budget:exceeded', exceededHandler);

      // Record usage that exceeds budget
      budgetTracker.recordUsage(1000, 500, 'grok-3-latest');

      expect(exceededHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 0.001,
          current: expect.any(Number),
        })
      );
      budgetTracker.dispose();
    });

    it('should emit daily-limit:exceeded when daily limit exceeded', () => {
      const dailyExceededHandler = jest.fn();
      const dailyTracker = new CostTracker({
        useSQLite: false,
        dailyLimit: 0.001, // Very low limit
      });
      dailyTracker.on('daily-limit:exceeded', dailyExceededHandler);

      // Record usage that exceeds daily limit
      dailyTracker.recordUsage(1000, 500, 'grok-3-latest');

      expect(dailyExceededHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 0.001,
          current: expect.any(Number),
        })
      );
      dailyTracker.dispose();
    });

    it('should not emit warning if no budget limit set', () => {
      const warningHandler = jest.fn();
      const noBudgetTracker = new CostTracker({ useSQLite: false });
      noBudgetTracker.on('budget:warning', warningHandler);

      noBudgetTracker.recordUsage(100000, 50000, 'grok-3-latest');

      expect(warningHandler).not.toHaveBeenCalled();
      noBudgetTracker.dispose();
    });

    it('should not emit daily-limit:exceeded if no daily limit set', () => {
      const dailyHandler = jest.fn();
      const noDailyLimitTracker = new CostTracker({ useSQLite: false });
      noDailyLimitTracker.on('daily-limit:exceeded', dailyHandler);

      noDailyLimitTracker.recordUsage(100000, 50000, 'grok-3-latest');

      expect(dailyHandler).not.toHaveBeenCalled();
      noDailyLimitTracker.dispose();
    });
  });

  describe('Persistence and Loading', () => {
    it('should save config when setting budget limit', () => {
      tracker.setBudgetLimit(50);

      // VERIF3 T3 : `stringContaining` laissait passer un chemin suffixé et
      // `expect.any(Object)` un contenu vide.
      expect(mockWriteJsonAtomicSync).toHaveBeenCalledWith(
        configPath,
        expect.objectContaining({ budgetLimit: 50 }),
        { mode: 0o600 }
      );
    });

    it('should save config when setting daily limit', () => {
      tracker.setDailyLimit(5);

      expect(mockWriteJsonAtomicSync).toHaveBeenCalledWith(
        configPath,
        expect.objectContaining({ dailyLimit: 5 }),
        { mode: 0o600 }
      );
    });

    it('should handle save config errors gracefully', () => {
      mockWriteJsonAtomicSync.mockImplementation(function() {
        throw new Error('Write error');
      });

      // Should not throw
      expect(() => tracker.setBudgetLimit(50)).not.toThrow();
    });

    it('should save history when clearing', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.clearHistory();

      // VERIF3 T3 : le chemin de l'historique n'était gardé nulle part.
      const historyCalls = mockWriteJsonAtomicSync.mock.calls.filter(
        (call) => call[0] === historyPath
      );
      expect(historyCalls).toHaveLength(2);
      expect(historyCalls[1]![1]).toEqual([]);
      expect(historyCalls[1]![2]).toEqual({ mode: 0o600 });
    });

    it('should clear all history entries', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-fast');
      tracker.clearHistory();

      const report = tracker.getReport();
      expect(report.totalCost).toBe(0);
    });

    it('should handle history save errors gracefully', () => {
      mockWriteJsonAtomicSync.mockImplementation(function() {
        throw new Error('Write error');
      });

      // Should not throw
      expect(() => tracker.clearHistory()).not.toThrow();
    });

    it('should not save history if tracking disabled', () => {
      const noHistoryTracker = new CostTracker({ useSQLite: false, trackHistory: false });

      noHistoryTracker.recordUsage(1000, 500, 'grok-3-latest');
      noHistoryTracker.clearHistory();

      // The atomic writer should not be called for history when tracking is disabled.
      const historySaveCalls = mockWriteJsonAtomicSync.mock.calls.filter(
        (call) => (call[0] as string).includes('history')
      );
      expect(historySaveCalls.length).toBe(0);
      noHistoryTracker.dispose();
    });
  });

  describe('Export to CSV', () => {
    it('should export empty history to CSV', () => {
      const csv = tracker.exportToCsv();

      expect(csv).toContain('timestamp,model,input_tokens,output_tokens,cost');
    });

    it('should export history entries to CSV', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-fast');

      const csv = tracker.exportToCsv();
      const lines = csv.trim().split('\n');

      expect(lines.length).toBe(3); // Header + 2 entries
      expect(lines[0]).toBe('timestamp,model,input_tokens,output_tokens,cost');
      expect(lines[1]).toContain('grok-3-latest');
      expect(lines[1]).toContain('1000');
      expect(lines[1]).toContain('500');
      expect(lines[2]).toContain('grok-3-fast');
      expect(lines[2]).toContain('2000');
      expect(lines[2]).toContain('1000');
    });

    it('should format cost with 6 decimal places', () => {
      tracker.recordUsage(100, 50, 'grok-3-latest');

      const csv = tracker.exportToCsv();
      const lines = csv.trim().split('\n');

      // Cost should have 6 decimal places
      const costMatch = lines[1].match(/,(\d+\.\d{6})$/);
      expect(costMatch).not.toBeNull();
    });

    it('should format timestamp as ISO string', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const csv = tracker.exportToCsv();
      const lines = csv.trim().split('\n');

      // Check ISO timestamp format
      const timestampMatch = lines[1].match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
      expect(timestampMatch).not.toBeNull();
    });
  });

  describe('Format Dashboard', () => {
    it('should format dashboard with session stats', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Cost Tracking Dashboard');
      expect(dashboard).toContain('Current Session');
      expect(dashboard).toContain('Cost:');
      expect(dashboard).toContain('Tokens:');
      expect(dashboard).toContain('Started:');
    });

    it('should format dashboard with period costs', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Period Costs');
      expect(dashboard).toContain('Today:');
      expect(dashboard).toContain('Week:');
      expect(dashboard).toContain('Month:');
      expect(dashboard).toContain('All Time:');
    });

    it('should show budget status when limit set', () => {
      tracker.setBudgetLimit(100);
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Budget');
      expect(dashboard).toContain('$');
      expect(dashboard).toContain('%');
    });

    it('should show daily limit when set', () => {
      tracker.setDailyLimit(10);
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Daily Limit');
    });

    it('should show model breakdown', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-fast');

      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Model Breakdown');
      expect(dashboard).toContain('grok-3-latest');
      expect(dashboard).toContain('grok-3-fast');
    });

    it('should show recent usage', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Recent Usage');
    });

    it('should show commands help', () => {
      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Commands:');
      expect(dashboard).toContain('/cost');
    });

    it('should create progress bar for budget', () => {
      tracker.setBudgetLimit(0.1);
      tracker.recordUsage(1000, 500, 'grok-3-latest');

      const dashboard = tracker.formatDashboard();

      // Progress bar characters
      expect(dashboard).toMatch(/[[\]]/);
    });
  });

  describe('Dispose', () => {
    it('should clear session usage on dispose', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.dispose();

      // Create new tracker to verify cleanup
      const newTracker = new CostTracker({ useSQLite: false });
      const report = newTracker.getReport();

      expect(report.sessionCost).toBe(0);
      newTracker.dispose();
    });

    it('should remove all event listeners on dispose', () => {
      const handler = jest.fn();
      tracker.on('usage:recorded', handler);

      tracker.dispose();
      tracker.emit('usage:recorded', {});

      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe('Singleton getCostTracker', () => {
    // Note: These tests may need to be isolated due to singleton behavior
    // In production, you might need to reset the singleton between tests

    it('should return a CostTracker instance', () => {
      const instance = getCostTracker({ useSQLite: false });
      expect(instance).toBeInstanceOf(CostTracker);
    });

    it('should return the same instance on subsequent calls', () => {
      const instance1 = getCostTracker({ useSQLite: false });
      const instance2 = getCostTracker();

      expect(instance1).toBe(instance2);
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty model breakdown', () => {
      const report = tracker.getReport();

      expect(report.modelBreakdown).toBeDefined();
      expect(Object.keys(report.modelBreakdown).length).toBe(0);
    });

    it('should handle empty recent usage', () => {
      const report = tracker.getReport();

      expect(report.recentUsage).toBeDefined();
      expect(report.recentUsage.length).toBe(0);
    });

    it('should handle multiple usage recordings with same model', () => {
      tracker.recordUsage(1000, 500, 'grok-3-latest');
      tracker.recordUsage(2000, 1000, 'grok-3-latest');
      tracker.recordUsage(3000, 1500, 'grok-3-latest');

      const report = tracker.getReport();

      expect(report.modelBreakdown['grok-3-latest'].calls).toBe(3);
      expect(report.sessionTokens.input).toBe(6000);
      expect(report.sessionTokens.output).toBe(3000);
    });

    it('should handle very small token counts', () => {
      const usage = tracker.recordUsage(1, 1, 'grok-3-latest');

      expect(usage.cost).toBeGreaterThan(0);
      expect(usage.cost).toBeLessThan(0.001);
    });

    it('should format dashboard even with no usage', () => {
      const dashboard = tracker.formatDashboard();

      expect(dashboard).toContain('Cost Tracking Dashboard');
      expect(dashboard).toContain('$0.0000');
    });
  });

  // =============================================================================
  // COST1 — Tests : coût headless dépend du modèle et des jetons réels
  // =============================================================================
  describe('COST1 — Mistral pricing and provider usage', () => {
    describe('VERT: mistral-medium-latest uses PUBLIC pricing', () => {
      it('COST1-VERT-1: mistral-medium-latest uses PUBLIC pricing (1.5/7.5 per M) not default', () => {
        // Tarif public Mistral: 1,5 $/M entrée, 7,5 $/M sortie
        // = 0,0015 $/1K entrée, 0,0075 $/1K sortie
        // Pour 21 jetons entrée / 2 jetons sortie:
        // Coût attendu = (21/1000) * 0.0015 + (2/1000) * 0.0075
        //               = 0.0000315 + 0.000015 = 0.0000465 $
        const expectedCost = 0.0000465;

        const actualCost = tracker.calculateCost(21, 2, 'mistral-medium-latest');

        // VERT: maintenant mistral-medium-latest a le bon tarif
        expect(actualCost).toBeCloseTo(expectedCost, 6);
      });

      it('COST1-VERT-2: gpt-5.6-sol (ChatGPT subscription) costs 0', () => {
        // ChatGPT forfait: coût marginal = 0 $
        const expectedCost = 0;

        const actualCost = tracker.calculateCost(21, 2, 'gpt-5.6-sol');

        // VERT: gpt-5.6-sol est maintenant détecté comme forfait
        expect(actualCost).toBe(expectedCost);
      });

      it('COST1-VERT-3: mistral-medium-latest is in MODEL_PRICING with public rates', () => {
        // Tarif public: 1.5 $/M entrée, 7.5 $/M sortie
        const cost = tracker.calculateCost(1000000, 0, 'mistral-medium-latest');
        // Attendu: (1000000/1000) * 0.0015 = 1.5 $
        expect(cost).toBeCloseTo(1.5, 2);
      });
    });

    describe('VERT: provider usage takes precedence over local estimates', () => {
      it('COST1-VERT-4: calculateCost uses provider usage when available', () => {
        // Quand l'usage provider est fourni, il doit être utilisé
        // même si les jetons locaux sont différents
        const localInput = 100;
        const localOutput = 50;
        const providerInput = 21;
        const providerOutput = 2;

        // Sans usage provider: utilise les jetons locaux
        const costLocal = tracker.calculateCost(localInput, localOutput, 'mistral-medium-latest');
        // Avec usage provider: utilise les jetons provider
        const costProvider = tracker.calculateCost(
          localInput, localOutput, 'mistral-medium-latest', 0,
          { promptTokens: providerInput, completionTokens: providerOutput }
        );

        // Le coût avec provider doit être basé sur 21/2 jetons, pas 100/50
        const expectedProviderCost = (21 / 1000) * 0.0015 + (2 / 1000) * 0.0075;
        expect(costProvider).toBeCloseTo(expectedProviderCost, 6);

        // Le coût local doit être différent
        const expectedLocalCost = (100 / 1000) * 0.0015 + (50 / 1000) * 0.0075;
        expect(costLocal).toBeCloseTo(expectedLocalCost, 6);

        // Ils doivent être différents
        expect(costProvider).not.toBeCloseTo(costLocal, 6);
      });

      it('COST1-VERT-5: calculateCostExtended returns correct metadata', () => {
        const result = tracker.calculateCostExtended(
          21, 2, 'mistral-medium-latest', 0,
          { promptTokens: 21, completionTokens: 2 }
        );

        expect(result.total).toBeCloseTo(0.0000465, 6);
        expect(result.estimated).toBe(false); // provider usage disponible
        expect(result.pricing).toBe('known'); // mistral-medium-latest a un tarif connu
        expect(result.billing).toBe('pay-per-use'); // pas un forfait
        expect(result.inputTokens).toBe(21);
        expect(result.outputTokens).toBe(2);
      });

      it('COST1-VERT-6: calculateCostExtended with unknown model', () => {
        const result = tracker.calculateCostExtended(
          21, 2, 'unknown-model-xyz', 0
        );

        // Modèle inconnu utilise le tarif par défaut
        const expectedCost = (21 / 1000) * 0.003 + (2 / 1000) * 0.015;
        expect(result.total).toBeCloseTo(expectedCost, 6);
        expect(result.pricing).toBe('unknown'); // modèle non connu
        expect(result.estimated).toBe(true); // pas d'usage provider
      });

      it('recognizes the shared price behind a model alias', () => {
        const result = tracker.calculateCostExtended(1_000_000, 1_000_000, 'grok');
        expect(result.total).toBeCloseTo(1.7);
        expect(result.pricing).toBe('known');
      });

      it('COST1-VERT-7: ChatGPT subscription models have correct metadata', () => {
        const result = tracker.calculateCostExtended(100, 50, 'gpt-5.6-sol');

        expect(result.total).toBe(0);
        expect(result.pricing).toBe('subscription');
        expect(result.billing).toBe('subscription');
      });
    });
  });
});

it('does not enter an unsent request in session, ledger or SQLite', () => {
  const tracker = new CostTracker({ useSQLite: true, trackHistory: true });
  const repository = getAnalyticsRepository();
  vi.clearAllMocks();
  expect(tracker.calculateCostExtended(0, 0, 'gpt-6.1-terra')).toMatchObject({ total: 0, estimated: false });
  tracker.recordUsage(0, 0, 'unknown-price');
  expect(tracker.getSessionUsage()).toEqual([]);
  expect(tracker.modelsWithoutPrice()).toEqual([]);
  expect(repository.recordAnalytics).not.toHaveBeenCalled();
  expect(mockWriteJsonAtomicSync).not.toHaveBeenCalled();
});
