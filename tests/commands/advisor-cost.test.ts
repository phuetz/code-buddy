import { expect, it } from 'vitest';
import { aggregateCostReport } from '../../src/analytics/cost-report.js';
import { formatCostReport } from '../../src/commands/cost.js';
it('shows separate executor and advisor costs even for the same model', () => {
  const report = aggregateCostReport([{ id: 'advisor-session', model: 'claude-sonnet-5-5', turns: [
    { costRole: 'executor', model: 'claude-sonnet-5-5', costUsd: 0.01, inputTokens: 20, outputTokens: 10 },
    { costRole: 'advisor', model: 'claude-sonnet-5-5', costUsd: 0.02, inputTokens: 100, outputTokens: 20 },
  ] }]);
  expect(report.totalCost).toBeCloseTo(0.03);
  expect(report.advisorCosts).toEqual({ executor: 0.01, advisor: 0.02 });
  expect(formatCostReport(report)).toContain('Exécutant');
  expect(formatCostReport(report)).toContain('Conseiller');
});
