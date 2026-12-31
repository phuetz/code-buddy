import { describe, expect, it } from 'vitest';
import {
  generateCreationDiff,
  generateDeletionDiff,
  generateDiffFromStrings,
} from '../../src/utils/diff-generator.js';

// Essai réel du 21/11, point 4 : un chemin absolu donnait « --- a//data/… ».
const ABSOLUTE = '/workspace/demo/calc.js';

function headerLines(diff: string): string[] {
  return diff.split('\n').filter((line) => line.startsWith('--- ') || line.startsWith('+++ '));
}

describe('diff headers with an absolute path', () => {
  it('never doubles the slash after a/ and b/ for an edit', () => {
    const result = generateDiffFromStrings('const total = 1;\n', 'const total = 2;\n', ABSOLUTE);
    expect(headerLines(result)).toEqual([
      '--- a/workspace/demo/calc.js',
      '+++ b/workspace/demo/calc.js',
    ]);
  });

  it('never doubles the slash for a creation or a deletion', () => {
    expect(headerLines(generateCreationDiff('x', ABSOLUTE))).toEqual([
      '--- /dev/null',
      '+++ b/workspace/demo/calc.js',
    ]);
    expect(headerLines(generateDeletionDiff('x', ABSOLUTE))).toEqual([
      '--- a/workspace/demo/calc.js',
      '+++ /dev/null',
    ]);
  });

  it('keeps a relative path unchanged', () => {
    const result = generateDiffFromStrings('a\n', 'b\n', 'src/calc.js');
    expect(headerLines(result)).toEqual(['--- a/src/calc.js', '+++ b/src/calc.js']);
  });

  it('keeps the summary line with the full absolute path', () => {
    const result = generateDiffFromStrings('a\n', 'b\n', ABSOLUTE);
    expect(result.split('\n')[0]).toContain(ABSOLUTE);
  });
});
