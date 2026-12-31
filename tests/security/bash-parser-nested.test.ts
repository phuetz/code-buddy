import { describe, expect, it } from 'vitest';
import { parseBashCommand } from '../../src/security/bash-parser.js';

const cases = [
  'echo $(rm -rf x)', 'echo "$(rm -rf x)"', 'ls\nrm -rf x', 'ls & rm -rf x',
  'echo <(rm y)', 'rm\t-rf x', 'x=$(rm y)', 'echo $(ls\nrm y)', 'echo $(a $(b) && rm y)', 'echo $(echo ")" ; rm y)',
];
const names = (command: string) => parseBashCommand(command).commands.map((found) => found.command);
const check = () => {
  for (const command of cases) expect(names(command), JSON.stringify(command)).toContain('rm');
  expect(names('echo "a # b" # don\'t\nprintf ok')).toContain('printf');
  expect(names('echo "$(case $a in "a\'b") printf ok;; esac)"')).toContain('printf');
  for (const command of [
    'echo "$(# don\'t trim the newline\nprintf ok)"',
    'echo "$(echo "$(# don\'t trim\nprintf ok)")"',
    'echo "$(# don\'t trim\ncase x in x) printf ok;; esac)"',
    'echo "`# don\'t trim\nprintf ok`"',
  ]) expect(names(command), command).toContain('printf');
  expect(names('echo "$(# don\'t trim\nprintf ok)"').sort()).toEqual(['echo', 'printf']);
  expect(names('echo "don\'t # split"')).toEqual(['echo']);
  expect(names("echo 'text # literal'")).toEqual(['echo']);
  expect(names('echo "$(printf "issue #42")"').sort()).toEqual(['echo', 'printf']);
  expect(names('git commit -m "fix #42"')).toEqual(['git']);
  expect(names('echo a 2>&1')).toEqual(['echo']);
  expect(names('echo a &> log')).toEqual(['echo']);
  expect(names("echo 'a & b'")).toEqual(['echo']);
};

describe('every command of a line is reported', () => {
  it('on the first call', () => {
    expect(parseBashCommand('ls').usedTreeSitter).toBe(false);
    check();
  });

  it('keeps the same results after optional modules load', async ctx => {
    try { await import('tree-sitter'); await import('tree-sitter-bash'); }
    catch { return ctx.skip('Optional modules absent'); }
    expect(parseBashCommand('ls').usedTreeSitter).toBe(false);
    check();
    expect(names('echo `rm -rf x`')).toContain('rm');
  });
});
