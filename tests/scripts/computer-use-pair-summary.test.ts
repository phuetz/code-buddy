import { describe, it, expect } from 'vitest';
import { summarizePairs } from '../../scripts/qa/computer-use-pair-summary.mjs';
const row = (run: string, id: string, verdict: string, falseSuccess?: boolean) => ({ run, id, judgment: { verdict, falseSuccess } });
describe('paired computer use evidence', () => {
  it('counts retained, lost and gained successes without masking a regression by the aggregate', () => {
    const pairs = summarizePairs([row('A1', '04', 'S', false), row('B1', '04', 'E', true), row('A1', '09', 'E', false), row('B1', '09', 'S', false)], ['04', '09']);
    expect(pairs[0]).toMatchObject({ complete: true, pairedCases: 2, netSuccesses: 0, retained: [], lost: ['04'], gained: ['09'], falseSuccessesB: { certain: ['04'], unreviewed: [] } });
    expect(pairs[0].requiredCases[0]).toMatchObject({ id: '04', B: { verdict: 'E', falseSuccess: true } });
  });
  it('keeps missing and unreviewed outcomes out of the matched denominator', () => {
    const pairs = summarizePairs([row('A1', '04', 'S', false), row('B1', '04', 'P'), row('A1', '09', 'E', false)], ['04', '09']);
    expect(pairs[0]).toMatchObject({ complete: false, pairedCases: 1, missing: ['B1/09'], lost: ['04'], falseSuccessesB: { certain: [], unreviewed: ['04'] } });
    expect(pairs[1]).toMatchObject({ complete: false, pairedCases: 0 });
  });
  it('refuses duplicate observations and marks unexpected cases incomplete', () => {
    expect(() => summarizePairs([row('A1', '04', 'S'), row('A1', '04', 'E')], ['04'])).toThrow('Duplicate episode');
    expect(summarizePairs([row('A1', '04', 'S'), row('B1', '04', 'S'), row('B1', '09', 'S')], ['04'])[0].complete).toBe(false);
  });
});
