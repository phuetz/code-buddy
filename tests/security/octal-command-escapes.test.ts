import { describe, expect, it } from 'vitest';
import { hasUnsafeOctalEscape } from '../../src/security/octal-command-escapes.js';
import { validateCommand as validateInput } from '../../src/utils/input-validation/command-validator.js';
import { validateCommand as validateBash } from '../../src/tools/bash/command-validator.js';
import { BLOCKED_PATTERNS } from '../../src/tools/bash/security-patterns.js';

const paths = [
  String.raw`cd D:\flotte\20261108-lot`,
  String.raw`cd "D:\flotte\20261108 lot"`,
  String.raw`cd 'D:\202\workspace'`,
  String.raw`Set-Content -LiteralPath 'D:\flotte\20261108-lot\out' -Value ok`,
  String.raw`echo escaped > "D:\flotte\20261108-lot\out"`,
];
const encoded = [
  String.raw`echo $'\162\155'`,
  String.raw`echo -e '\162\155'`,
  String.raw`echo -n -e 'D:\202\162\155'`,
  String.raw`printf '%b' '\162\155'`,
  String.raw`printf '%b' 'D:\202\162\155'`,
  String.raw`echo "\101\102"`,
  String.raw`echo "\1626"`,
  String.raw`cd D:\202\workspace; echo "\101"`,
  String.raw`cd "D:\202\workspace`,
  String.raw`e'cho' -e 'D:\202\162\155'`,
  String.raw`e\cho -e 'D:\202\162\155'`,
  String.raw`echo $FLAGS 'D:\202\162\155'`,
  String.raw`alias e='echo -e'; e D:\202\162\155`,
  String.raw`node -e "console.log('D:\202\162\155')"`,
];

describe('octal command guard', () => {
  it('retains the conservative table for direct consumers outside BashTool', () => {
    for (const command of [String.raw`printf '%b' '\162\155'`, String.raw`echo "\101\102"`, ...paths]) {
      expect(BLOCKED_PATTERNS.some(pattern => pattern.test(command))).toBe(true);
    }
  });
  it.each(paths)('allows a literal drive-qualified path on Windows: %s', command => {
    expect(hasUnsafeOctalEscape(command, 'win32')).toBe(false);
  });
  it.each(paths)('preserves the historical POSIX refusal: %s', command => {
    expect(hasUnsafeOctalEscape(command, 'linux')).toBe(true);
    expect(hasUnsafeOctalEscape(command, 'darwin')).toBe(true);
  });
  it.each(encoded)('keeps encoded and ambiguous input blocked: %s', command => {
    expect(hasUnsafeOctalEscape(command, 'win32')).toBe(true);
    expect(hasUnsafeOctalEscape(command, 'linux')).toBe(true);
  });
  it.skipIf(process.platform !== 'win32')('uses the same path decision in both real validators', () => {
    const command = String.raw`cd "D:\flotte\20261108-lot"`;
    expect(validateInput(command).valid).toBe(true);
    expect(validateBash(command).valid).toBe(true);
    for (const payload of encoded) {
      expect(validateInput(payload).valid).toBe(false);
      expect(validateBash(payload).valid).toBe(false);
    }
  });
});
