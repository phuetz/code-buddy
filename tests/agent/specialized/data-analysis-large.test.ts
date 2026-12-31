import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DataAnalysisAgent } from '../../../src/agent/specialized/data-analysis-agent.js';
let dir: string; let cwd: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-large-')); cwd = process.cwd(); process.chdir(dir); });
afterEach(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
it('describes the 55,195,019-byte / 665,000-row CSV from the counter-audit scale', async () => {
  const csv = 'value,descriptions\n' + ('42,' + 'x'.repeat(79) + '\n').repeat(665000);
  fs.writeFileSync('large.csv', csv); expect(fs.statSync('large.csv').size).toBe(55195019);
  const result = await new DataAnalysisAgent().execute({ action: 'describe', inputFiles: ['large.csv'] });
  expect(result.success, result.error).toBe(true); expect(result.data).toMatchObject({ value: { count: 665000, min: 42, max: 42, mean: 42 } });
}, 30000);
for (const action of ['analyze', 'describe', 'histogram']) {
  it(`handles 200,000 values for ${action}`, async () => {
    const data = Array.from({ length: 200000 }, (_, i) => ({ value: i % 1000 }));
    const result = await new DataAnalysisAgent().execute({ action, data, params: { column: 'value', bins: 10 } });
    expect(result.success, result.error).toBe(true);
    if (action === 'analyze') expect(result.data).toMatchObject({ numericStats: { value: { min: 0, max: 999 } } });
    if (action === 'describe') expect(result.data).toMatchObject({ value: { min: 0, max: 999, count: 200000 } });
    if (action === 'histogram') expect((result.data as Array<{ count: number }>).reduce((sum, bin) => sum + bin.count, 0)).toBe(200000);
  });
}
for (const func of ['min', 'max']) {
  it(`aggregates ${func} over 200,000 values`, async () => {
    const data = Array.from({ length: 200000 }, (_, i) => ({ group: 'all', value: i % 1000 }));
    const result = await new DataAnalysisAgent().execute({ action: 'aggregate', data, params: { groupBy: ['group'], aggregations: { value: func } } });
    expect(result.success, result.error).toBe(true); expect(result.data).toEqual([{ group: 'all', [`value_${func}`]: func === 'min' ? 0 : 999 }]);
  });
}
it('counts every row in a constant-valued histogram', async () => {
  const result = await new DataAnalysisAgent().execute({ action: 'histogram', data: [{ value: 42 }, { value: 42 }, { value: 42 }], params: { column: 'value', bins: 3 } });
  expect(result.success, result.error).toBe(true);
  expect((result.data as Array<{ count: number }>).reduce((sum, bin) => sum + bin.count, 0)).toBe(3);
});
