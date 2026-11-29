import { describe, expect, it } from 'vitest';
import { foldUnicodeForScan } from '../../src/security/text-deobfuscation.js';

describe('Unicode folding preserves scanner evidence', () => {
  it('folds confusables before compatibility normalization without losing unmapped characters or lines', () => {
    expect(foldUnicodeForScan('例😀\nϲurl fixture\nеval(1)')).toBe('例😀\ncurl fixture\neval(1)');
  });

  it('preserves ASCII, astral characters and an unmatched surrogate', () => {
    const content = 'const match = /value/g.exec(input);\n😀例\ud800';
    expect(foldUnicodeForScan(content)).toBe(content);
  });
});
