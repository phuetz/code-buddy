import { describe, expect, it } from 'vitest';
import { buildExcludeMatcher } from '../../src/tools/archive-exclude.js';

describe('archive exclude patterns', () => {
  const cases: Array<[string, string[], string[]]> = [
    ['private', ['private', 'a/private/x.txt'], ['privateer/x', 'a/notprivate']],
    ['private/*', ['a/private/x', 'private/d/e'], ['a/private']],
    ['./build/', ['build/a', 'a/build/b'], ['rebuild/a']],
    ['**/*.log', ['x.log', 'a/b/x.log'], ['x.logs']],
    ['src/**', ['src', 'src/a/b'], ['srcs/a']],
    ['a?.[ch]', ['ab.c', 'd/ab.h'], ['abc.c', 'ab.o']],
    ['*.{key,pem}', ['k.key', 'd/k.pem'], ['k.pub']],
    ['a+(1).txt', ['a+(1).txt'], ['aa1.txt']],
  ];
  for (const [pattern, excluded, kept] of cases) {
    it(`reads ${pattern}`, () => {
      const matches = buildExcludeMatcher([pattern], false);
      for (const p of excluded) expect(matches(p), p).toBe(true);
      for (const p of kept) expect(matches(p), p).toBe(false);
    });
  }

  it('accepts Windows separators in patterns on Windows only', () => {
    expect(buildExcludeMatcher(['private\\*'], true)('private/x')).toBe(true);
    expect(buildExcludeMatcher(['private\\*'], false)('private/x')).toBe(false);
  });
});
