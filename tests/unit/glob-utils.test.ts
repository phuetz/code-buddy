import { describe, expect, it } from 'vitest';
import { expandBraces, matchGlob } from '../../src/utils/glob-utils.js';

describe('matchGlob', () => {
  it.each([
    ['src/test', 'src/**/test', true],
    ['src/a/test', 'src/**/test', true],
    ['src/a/b/test', 'src/**/test', true],
    ['src/footest', 'src/**/test', false],
    ['foo.ts', '**/foo.ts', true],
    ['a/foo.ts', '**/foo.ts', true],
    ['barfoo.ts', '**/foo.ts', false],
  ])('matches %s against %s only at a directory boundary (%s)', (file, glob, expected) => {
    expect(matchGlob(file, glob)).toBe(expected);
  });
});

describe('expandBraces', () => {
  it('expands independent groups as a Cartesian product', () => {
    expect(expandBraces('{a,b}/{c,d}')).toEqual(['a/c', 'a/d', 'b/c', 'b/d']);
    expect(matchGlob('a/c', '{a,b}/{c,d}')).toBe(true);
    expect(matchGlob('a/e', '{a,b}/{c,d}')).toBe(false);
  });

  it('expands nested groups in their respective alternatives', () => {
    expect(expandBraces('{a,{b,c}}')).toEqual(['a', 'b', 'c']);
    expect(expandBraces('src/{a{1,2}, b{3,4}}.ts')).toEqual([
      'src/a1.ts', 'src/a2.ts', 'src/b3.ts', 'src/b4.ts',
    ]);
  });

  it('keeps literal or unclosed braces and trims alternatives', () => {
    expect(expandBraces('src/{}')).toEqual(['src/{}']);
    expect(expandBraces('src/{a,b')).toEqual(['src/{a,b']);
    expect(expandBraces('*.{ ts, tsx }')).toEqual(['*.ts', '*.tsx']);
  });

  it('accepts exactly 1000 patterns', () => {
    const withinLimit = '{a,b}'.repeat(3) + '{a,b,c,d,e}'.repeat(3);
    expect(expandBraces(withinLimit)).toHaveLength(1000);
  });

  it('rejects overflow without using a partial match', () => {
    const overLimit = '{a,b}'.repeat(20);
    expect(() => expandBraces(overLimit)).toThrow(RangeError);
    expect(() => matchGlob('a'.repeat(20), overLimit)).toThrow(RangeError);
  });
});
