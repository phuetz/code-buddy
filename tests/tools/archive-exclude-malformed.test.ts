import { describe, expect, it } from 'vitest';
import { buildExcludeMatcher } from '../../src/tools/archive-exclude.js';

describe('malformed exclude pattern', () => {
  it.each(['[[a[b]*.log', '[![a[b]*.log', '{{a,b}', 'file{1{2}.txt', '[z-a]', '*.{env,key', 'secret[0-9', '[]', 'secret[]_[0-9].env', 'secret[0-9/file[1].env', '[!]', '[^]', 'a[0-9b[1].txt'])('is refused by name: %s', (pattern) => {
    expect(() => buildExcludeMatcher([pattern])).toThrow(`Invalid exclude pattern '${pattern}'`);
  });

  it.each(['[![]*.log', '[^[]*.log'])('reads a set that leaves out the opening bracket: %s', (pattern) => {
    const excluded = buildExcludeMatcher([pattern], false);
    expect(excluded('a.log')).toBe(true);
    expect(excluded('[.log')).toBe(false);
  });

  it.each(['a[!x]b', 'a[^x]b'])('keeps %s within a path segment', (pattern) => {
    const excluded = buildExcludeMatcher([pattern]);
    expect(excluded('a/b')).toBe(false);
    expect(excluded('dir/ayb')).toBe(true);
    expect(excluded('axb')).toBe(false);
  });

  it('still reads an escaped bracket or brace as text', () => {
    const excluded = buildExcludeMatcher(['a\\[1.txt', 'b\\{2.txt', 'c}.txt', '[[]d', 'e{f,g}'], false);
    for (const name of ['a[1.txt', 'b{2.txt', 'c}.txt', '[d', 'eg']) expect(excluded(name), name).toBe(true);
  });

  it('reads an escaped bracket or brace on Windows, where `\\` also separates folders', () => {
    const excluded = buildExcludeMatcher(['a\\[1.txt', 'b\\{2.txt', 'src\\{x,y}.log', 'lib\\[ab].js', 'out\\*.map'], true);
    for (const name of ['a[1.txt', 'b{2.txt', 'src/x.log', 'src/y.log', 'lib/a.js', 'out/z.map']) expect(excluded(name), name).toBe(true);
    expect(excluded('src/z.log')).toBe(false);
  });
});
