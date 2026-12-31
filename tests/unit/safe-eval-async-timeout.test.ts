import { describe, expect, it } from 'vitest';
import { safeEvalAsync } from '../../src/sandbox/safe-eval.js';

describe('safeEvalAsync time limit', () => {
  it('rejects a promise that never settles', async () => {
    await expect(safeEvalAsync('await new Promise(() => {})', { timeout: 50 })).rejects.toThrow(/timed out/i);
  }, 3000);

  it('still returns a value that settles in time', async () => {
    await expect(safeEvalAsync('return await Promise.resolve(params.a + 1)', { context: { params: { a: 41 } }, timeout: 500 }))
      .resolves.toBe(42);
  });
});
