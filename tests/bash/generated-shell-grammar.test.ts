import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseShellCommand } from '../../src/security/bash-parser.js';
import { windowsCases } from './windows-grammar.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { answered, onWindows } from '../helpers/slow-powershell.js';

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

function corpus() {
  let seed = 0x20cb;
  function pick(values: string[]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(seed / 2 ** 32 * values.length)]!;
  }
  return Array.from({ length: 2304 }, (_, n) => {
    const name = pick(['cb-left', 'cb-right']);
    const program = pick([name, quote(name), '"' + name + '"', 'c\\b' + name.slice(2),
      "c'b'" + name.slice(2), 'cb"-"' + name.slice(3), '$WITNESS']);
    const value = pick(["'a b'", '"a b"', 'a\\ b', 'a\\;b', 'a:\\(b\\)', "'a#b'", "a''b", '""']);
    const launcher = pick(['', 'env ', 'env -- ', 'env -u OMIT ', 'env X=ok ', 'command ',
      'command -- ', 'env -u c:\\;# ', 'exec ', 'env -i PATH=/usr/bin:/bin:. ']);
    let line = launcher + program + ' ' + n + ' ' + value;
    const wrapper = pick(['', '', '', 'sh -c ', 'sh -eu -c ', 'bash -ec ', 'sh +e -fc ']);
    if (wrapper) line = wrapper + quote(line);
    return pick(['', 'true && ', 'false || ', ':; ', 'printf ok | ', 'true\n']) +
      pick(['', 'X=1 ', '2>err ']) + line + pick(['', ' >out', ' 2>&1']);
  });
}

// Both shells execute only this closed corpus. The witness records the program
// that actually ran and its positional arguments independently of the parser.
it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash'))(
  'agrees with both POSIX shells on generated literal programs', () => {
    const cwd = makeTmpDir('shell-grammar-');
    try {
      for (const name of ['cb-left', 'cb-right']) {
        writeFileSync(join(cwd, name), '#!/bin/sh\nprintf "%s\\t%s\\t%s\\t%s\\n" "${0##*/}" "$#" "$1" "$2" >>trace\n', { mode: 0o755 });
      }
      const inputs = corpus();
      for (const shell of ['/bin/sh', '/bin/bash']) {
        writeFileSync(join(cwd, 'trace'), '');
        // Thousands of subshells plus witnesses can exceed a single spawn
        // deadline on Darwin. Keep the whole ordered trace across batches.
        for (let offset = 0; offset < inputs.length; offset += 256) {
          const script = inputs.slice(offset, offset + 256).map(line => '(' + line + ') || exit 1').join('\n');
          const actual = spawnSync(shell, [], {
            cwd, env: { PATH: '.:/usr/bin:/bin', WITNESS: 'cb-left', HOME: cwd },
            input: script, encoding: 'utf8', timeout: 27000,
          });
          expect(actual.error, shell + ' at ' + offset).toBeUndefined();
          expect(actual.status, actual.stderr).toBe(0);
        }
        const rows = readFileSync(join(cwd, 'trace'), 'utf8').trimEnd().split('\n');
        expect(rows).toHaveLength(inputs.length);
        let checked = 0;
        for (const [i, line] of inputs.entries()) {
          const parsed = parseShellCommand(line, { shell });
          const [name, count, id, value = ''] = rows[i]!.split('\t');
          expect(id).toBe(String(i));
          expect(count).toBe('2');
          expect(parsed.warnings.length).toBeGreaterThan(0);
          // The synthetic programs have no production form. Check the grammar independently.
          if (parsed.warnings.some(w => w !== 'Unknown command form')) continue;
          checked++;
          const programs = parsed.commands.filter(c => !['env', 'command', 'exec', 'sh', 'bash',
            'true', 'false', ':', 'printf'].includes(c.command));
          expect(programs.map(c => [c.command, ...c.args]), shell + ' ' + line).toEqual([[name, id, value]]);
        }
        expect(checked).toBeGreaterThan(1500);
        expect(checked).toBeLessThan(inputs.length);
      }
    } finally { removeTmpDir(cwd); }
  }, process.platform === 'darwin' ? 240_000 : onWindows(180_000, 60_000));

const witness = 'node tests/bash/argv-witness.cjs';
const cmdFacts: [string, string[], boolean][] = [
  [witness + ' alpha beta', ['alpha', 'beta'], true],
  [witness + ' "two words" ""', ['two words', ''], false],
  [witness + ' "a,b" "a=b"', ['a,b', 'a=b'], true],
  [witness + ' /flag D:\\work', ['/flag', 'D:\\work'], true],
  [witness + ' a,b', ['a,b'], false],
  [witness + ' a=b', ['a=b'], false],
  [witness + ' a;b', ['a;b'], false],
  [witness + ' a^b', ['ab'], false],
  [witness + ' %CB_WITNESS%', ['fixture'], false],
  [witness + ' "two"words', ['twowords'], false],
  [witness + ' sample 2>nul', ['sample'], false],
  [',' + witness + ' sample', ['sample'], false],
  ['cmd/d/c ' + witness + ' sample', ['sample'], false],
];

it('checks the cmd.exe witness table against the static grammar', () => {
  for (const [line, args, known] of cmdFacts) {
    const parsed = parseShellCommand(line, { shell: 'cmd.exe' });
    expect(parsed.warnings.length === 0, line).toBe(known);
    if (known) expect(parsed.commands.map(c => [c.command, ...c.args])).toEqual([['node', 'tests/bash/argv-witness.cjs', ...args]]);
  }
});

it.skipIf(process.platform !== 'win32')('replays the cmd.exe witness table on Windows', () => {
  const cmd = join(process.env.SystemRoot!, 'System32', 'cmd.exe');
  for (const [line, args] of cmdFacts) {
    const result = spawnSync(cmd, ['/d', '/v:off', '/s', '/c', '"' + line + '"'], {
      env: { ...process.env, CB_WITNESS: 'fixture' }, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 5000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout), line).toEqual(args);
  }
}, 180_000);

it('compares both Windows grammars with independently generated words', async () => {
  const { validateCommand } = await import('../../src/tools/bash/command-validator.js');
  const { literalWindowsList } = await import('../../src/security/normalized-command-paths.js');
  for (const { text, args, outside } of windowsCases()) {
    const line = witness + ' ' + text;
    const parsed = parseShellCommand(line, { shell: 'cmd.exe' });
    expect(parsed.warnings, line).toEqual([]);
    expect(parsed.commands.map(c => c.args)).toEqual([['tests/bash/argv-witness.cjs', ...args]]);
    expect(validateCommand(outside, 'cmd.exe'), outside).toMatchObject({ valid: false, unknown: true });
    const [command, ...words] = outside.split(' ');
    expect(literalWindowsList(outside, false, [{ command: command!, args: words.map(w => w.replaceAll('"', '')) }]), outside).toBe(false);
  }
});

it('compares generated native PowerShell arguments to a witness', async ctx => {
  const { validateCommand } = await import('../../src/tools/bash/command-validator.js');
  const probe = answered(() => parseShellCommand('Get-Date', { shell: 'pwsh' }));
  if (probe.warnings[0]?.includes('ENOENT')) return ctx.skip('pwsh absent');
  expect(probe.warnings).toEqual([]);
  const rows = windowsCases();
  const lines = rows.map(row => witness + ' ' + row.text);
  const parsed = answered(() => parseShellCommand(lines.join(' | '), { shell: 'pwsh' }));
  expect(parsed.warnings).toEqual([]);
  expect(parsed.commands.map(c => [c.command, ...c.args])).toEqual(
    rows.map(row => ['node', 'tests/bash/argv-witness.cjs', ...row.args]));
  const actual = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(lines.join('; '), 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30000 });
  expect(actual.status, actual.stderr).toBe(0);
  expect(actual.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))).toEqual(rows.map(row => row.args));
  for (const { outside } of rows.slice(0, 16)) {
    const result = answered(() => validateCommand(outside, 'pwsh'));
    expect(result, outside).toMatchObject({ valid: false, unknown: true });
    expect(result.reason).not.toMatch(/unavailable|timed out|exited|stderr/);
  }
  const computed = Array.from({ length: 32 }, (_, i) => witness + ' ' + i + ' ' +
    ['"v$null"', '$(Write-Output ok)', '"$(1)"', '$true'][i % 4]);
  expect(answered(() => parseShellCommand(computed.join(' | '), { shell: 'pwsh' })).warnings.join()).toMatch(/incomplete AST/);
}, onWindows(300_000, 150000));

it('retains the strongest verdict in generated mixed lists without running them', async () => {
  const { validateCommand } = await import('../../src/tools/bash/command-validator.js');
  const decision = 'buddy lessons candidate approve item';
  const matrix = [
    ['bash', ['ls *.ts', 'echo ~name'], ['env useradd fixture', 'sh -c "' + decision + '"'], [';', '&&', '||', '|']],
    ['cmd.exe', ['echo %TEMP%', 'echo a,b'], ['format.com', 'cmd /c ' + decision], ['&', '&&', '||', '|']],
  ] as const;
  for (const [shell, uncertain, blocked, ops] of matrix) {
    for (const a of uncertain) for (const b of blocked) for (const op of ops) {
      for (const parts of [[a, 'echo ok', b], [b, a, 'echo ok'], ['echo ok', b, a]]) {
        const input = parts.join(' ' + op + ' ');
        expect(parseShellCommand(input, { shell }).warnings.length).toBeGreaterThan(0);
        const verdict = validateCommand(input, shell);
        expect(verdict.valid, input).toBe(false);
        expect(verdict.unknown, input).toBeUndefined();
      }
    }
  }
}, process.platform === 'win32' ? 300_000 : undefined);

it('retains native refusals at every position in a generated PowerShell list', async ctx => {
  const { validateCommand } = await import('../../src/tools/bash/command-validator.js');
  if (parseShellCommand('Get-Date', { shell: 'pwsh' }).warnings[0]?.includes('ENOENT')) return ctx.skip('pwsh absent');
  const parts = ['Write-Output $value', 'Get-Date', 'buddy.ps1 lessons candidate approve item'];
  for (let n = 0; n < parts.length; n++) {
    parts.push(parts.shift()!);
    const input = parts.join('; ');
    const verdict = answered(() => validateCommand(input, 'pwsh'));
    expect(verdict.valid, input).toBe(false);
    expect(verdict.unknown, input).toBeUndefined();
  }
}, onWindows(120_000, 30000));
