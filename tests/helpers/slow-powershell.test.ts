import { expect, it } from 'vitest';
import { answered } from './slow-powershell.js';

const slow = { valid: false, reason: 'PowerShell parser refused command: PowerShell parser timed out' };

it('asks again only when PowerShell ran out of time, and never more than allowed', () => {
  const run = (...answers: unknown[]) => {
    let asked = 0;
    const answer = answered(() => answers[Math.min(asked++, answers.length - 1)], 3);
    return { asked, answer };
  };
  const refused = { valid: false, reason: 'useradd is refused' };
  expect(run(refused, slow)).toEqual({ asked: 1, answer: refused });
  expect(run(slow, slow, refused)).toEqual({ asked: 3, answer: refused });
  expect(run(slow)).toEqual({ asked: 3, answer: slow });
  expect(run({ valid: true })).toEqual({ asked: 1, answer: { valid: true } });
  expect(run(undefined)).toEqual({ asked: 1, answer: undefined });
});
