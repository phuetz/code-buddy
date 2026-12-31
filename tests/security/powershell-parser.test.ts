import { describe, expect, it, vi } from 'vitest';

import {
  parsePowerShellCommand,
  type PowerShellParserRunner,
} from '../../src/security/powershell-parser.js';
import { onWindows } from '../helpers/slow-powershell.js';

function successfulRunner(
  payload: unknown,
  inspect?: (executable: string, args: readonly string[], env: NodeJS.ProcessEnv) => void
): PowerShellParserRunner {
  return (executable, args, options) => {
    inspect?.(executable, args, options.env);
    return {
      status: 0,
      signal: null,
      stdout: JSON.stringify(payload),
      stderr: '',
    };
  };
}

describe('parsePowerShellCommand', () => {
  // Windows PowerShell 5.1 reports module loading as progress on redirected stderr.
  it('silences progress and limits module lookup first, and still refuses real errors', () => {
    const payload = {
      success: true, commands: [{ name: 'ls', text: 'ls', args: [] }], hasRedirection: false,
    };
    let script = '';
    parsePowerShellCommand('ls', {
      executable: 'powershell',
      runner: successfulRunner(payload, (_executable, args) => {
        script = Buffer.from(args.at(-1) ?? '', 'base64').toString('utf16le');
      }),
    });
    // The module path must shrink before the first cmdlet, or its lookup scans every installed module.
    expect(script.trimStart().split(/\r?\n/).slice(0, 2)).toEqual([
      "$ProgressPreference = 'SilentlyContinue'",
      "$env:PSModulePath = [System.IO.Path]::Combine($PSHOME, 'Modules')",
    ]);
    const refused = parsePowerShellCommand('ls', {
      executable: 'powershell',
      runner: () => ({ status: 0, signal: null, stdout: JSON.stringify(payload), stderr: 'failure' }),
    });
    expect(refused).toMatchObject({ commands: [], warnings: ['PowerShell parser wrote to stderr'] });
  });

  it.runIf(process.platform === 'win32')('parses with the PowerShell shipped with Windows', () => {
    for (const command of ['ls', 'git status', 'echo fixture']) {
      const result = parsePowerShellCommand(command, { executable: 'powershell', timeoutMs: 20_000 });
      expect(result.warnings, command).toEqual([]);
      expect(result.commands[0]?.raw).toBe(command);
    }
  }, 180_000);

  it('maps the native PowerShell AST result to the shared ParseResult contract', () => {
    const result = parsePowerShellCommand('Get-Content .\\README.md | Select-String Code', {
      executable: 'pwsh',
      runner: successfulRunner({
        success: true,
        commands: [
          { name: 'Get-Content', text: 'Get-Content .\\README.md', args: ['.\\README.md'] },
          { name: 'Select-String', text: 'Select-String Code', args: ['Code'] },
        ],
        hasRedirection: false,
      }),
    });

    expect(result).toEqual({
      commands: [
        {
          command: 'get-content',
          args: ['.\\README.md'],
          raw: 'Get-Content .\\README.md',
          connector: null,
          isSubshell: false,
        },
        {
          command: 'select-string',
          args: ['Code'],
          raw: 'Select-String Code',
          connector: null,
          isSubshell: false,
        },
      ],
      usedTreeSitter: false,
      warnings: [],
      hasRedirection: false,
    });
  });

  it('passes the command only through an environment variable and encodes a fixed UTF-16LE script', () => {
    const command = 'Get-Content C:\\Users\\me\\file.txt; Write-Output `"ok`"';
    let encodedScript = '';

    const result = parsePowerShellCommand(command, {
      executable: 'pwsh',
      runner: successfulRunner(
        {
          success: true,
          commands: [{ name: 'Get-Content', text: command, args: ['C:\\Users\\me\\file.txt'] }],
          hasRedirection: false,
        },
        (_executable, args, env) => {
          expect(args).toContain('-EncodedCommand');
          encodedScript = Buffer.from(args.at(-1) ?? '', 'base64').toString('utf16le');
          expect(Object.values(env)).toContain(command);
          expect(args.join(' ')).not.toContain(command);
        }
      ),
    });

    expect(result.warnings).toEqual(['PowerShell parser returned an incomplete AST result']);
    expect(result.commands[0]?.command).toBe('get-content');
    expect(encodedScript).toContain('[System.Management.Automation.Language.Parser]::ParseInput');
    expect(encodedScript).not.toContain(command);
  });

  it('bounds the native parser to four seconds and never invokes a shell', () => {
    const result = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: (executable, args, options) => {
        expect(executable).toBe('pwsh');
        expect(args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
        expect(options.env.NoDefaultCurrentDirectoryInExePath).toBe('1');
        expect(options.timeout).toBe(4_000);
        expect(options.shell).toBe(false);
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify({
            success: true,
            commands: [{ name: 'Get-ChildItem', text: 'Get-ChildItem', args: [] }],
            hasRedirection: false,
          }),
          stderr: '',
        };
      },
    });

    expect(result.warnings).toEqual([]);
    expect(result.commands[0]?.command).toBe('get-childitem');
  });

  it('fails closed when PowerShell is absent on this Linux machine', () => {
    const result = parsePowerShellCommand('Get-ChildItem', {
      executable: '__codebuddy_missing_powershell__',
    });

    expect(result.commands).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/unavailable|ENOENT/i);
  });

  it('fails closed on timeout without trying a second executable', () => {
    const runner = vi.fn<PowerShellParserRunner>(() => ({
      error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
      status: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
    }));

    const result = parsePowerShellCommand('Get-ChildItem', { runner });

    expect(result.commands).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/timed out/i);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('fails closed on invalid JSON', () => {
    const result = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: () => ({ status: 0, signal: null, stdout: '{not-json', stderr: '' }),
    });

    expect(result.commands).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/invalid JSON/i);
  });

  it.each([
    { success: false, commands: [], hasRedirection: false },
    { success: true, commands: [], hasRedirection: false },
    {
      success: true,
      commands: [{ name: '', text: 'Get-ChildItem', args: [] }],
      hasRedirection: false,
    },
    {
      success: true,
      commands: [{ name: 'Get-ChildItem', text: 42, args: [] }],
      hasRedirection: false,
    },
    {
      success: true,
      commands: [{ name: 'Get-ChildItem', text: 'Get-ChildItem', args: [42] }],
      hasRedirection: false,
    },
  ])('fails closed on an incomplete AST payload: %j', (payload) => {
    const result = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: successfulRunner(payload),
    });

    expect(result.commands).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('fails closed on stderr or a non-zero parser exit', () => {
    const stderr = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: () => ({ status: 0, signal: null, stdout: '{}', stderr: 'parser warning' }),
    });
    const nonZero = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: () => ({ status: 1, signal: null, stdout: '', stderr: '' }),
    });

    expect(stderr.commands).toEqual([]);
    expect(stderr.warnings.join(' ')).toMatch(/stderr/i);
    expect(nonZero.commands).toEqual([]);
    expect(nonZero.warnings.join(' ')).toMatch(/exit/i);
  });

  it('fails closed when the parser process is terminated by a signal', () => {
    const result = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }),
    });

    expect(result.commands).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/terminated/i);
  });

  it('fails closed when the parser runner throws', () => {
    const result = parsePowerShellCommand('Get-ChildItem', {
      executable: 'pwsh',
      runner: () => {
        throw new Error('runner failure');
      },
    });

    expect(result.commands).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/threw/i);
  });
});

it('requires a complete command even for literals and preserves native arguments', ctx => {
  const parse = (input: string) => parsePowerShellCommand(input, { executable: 'pwsh', timeoutMs: 20_000 });
  const literal = parse('"Get-Date"');
  if (literal.warnings.some(w => w.includes('unavailable (ENOENT)'))) return ctx.skip('pwsh unavailable');
  expect(literal.warnings.join(' ')).toMatch(/incomplete AST/);
  expect(parse('& $cmd "arg"').warnings.join(' ')).toMatch(/incomplete AST/);
  const output = parse('Write-Output "two words" > out');
  const diagnostic = output.warnings.join(' | ');
  expect(output.hasRedirection, diagnostic).toBe(true);
  expect(output.commands[0]?.args, diagnostic).toEqual(['two words']);
  expect(parse('& $cmd "arg" > out').warnings.join(' ')).toMatch(/incomplete AST/);
}, onWindows(120_000, 20_000));

it('retries failures, isolates cached arguments and evicts old successes', async () => {
  const success = successfulRunner({
    success: true, commands: [{ name: 'Write-Output', text: 'Write-Output ok', args: ['ok'] }], hasRedirection: false,
  });
  const spawn = vi.fn(success)
    .mockReturnValueOnce({ error: Object.assign(new Error(), { code: 'ETIMEDOUT' }),
      signal: null, status: null, stdout: '', stderr: '' })
    .mockReturnValueOnce({ signal: null, status: 0, stdout: '{}', stderr: '' });
  vi.resetModules();
  vi.doMock('node:child_process', () => ({ spawnSync: spawn }));
  try {
    const { parsePowerShellCommand: parse } = await import('../../src/security/powershell-parser.js');
    const text = 'Write-Output ok';
    expect(parse(text).warnings[0]).toMatch(/timed out/);
    expect(parse(text).warnings[0]).toMatch(/incomplete/);
    parse(text).commands[0]!.args.push('changed');
    parse(text).commands[0]!.args.push('changed again');
    expect(parse(text).commands[0]?.args).toEqual(['ok']);
    expect(spawn).toHaveBeenCalledTimes(3);
    parse(text, { executable: 'powershell' });
    expect(spawn).toHaveBeenCalledTimes(4);
    for (let i = 0; i < 127; i++) parse(text + ' '.repeat(i + 1));
    parse(text);
    expect(spawn).toHaveBeenCalledTimes(132);
  } finally { vi.doUnmock('node:child_process'); vi.resetModules(); }
});

it('bounds cached input plus output independently of the search path and temp directory', async () => {
  const payload = {
    success: true, commands: [{ name: 'Write-Output', text: 'Write-Output ok', args: ['ok'] }], hasRedirection: false,
  };
  const success = successfulRunner(payload);
  const spawn = vi.fn(success);
  vi.resetModules();
  vi.doMock('node:child_process', () => ({ spawnSync: spawn }));
  try {
    const { parsePowerShellCommand: parse } = await import('../../src/security/powershell-parser.js');
    vi.stubEnv('PATH', 'x'.repeat(17000));
    const size = JSON.stringify(payload).length;
    const input = 'Write-Output ok'.padEnd(16384 - size);
    parse(input);
    vi.stubEnv('TEMP', 'different');
    parse(input);
    expect(spawn).toHaveBeenCalledTimes(1);
    parse(input + ' ');
    parse(input + ' ');
    expect(spawn).toHaveBeenCalledTimes(3);
    vi.stubEnv('PATHEXT', '.fixture');
    parse(input);
    expect(spawn).toHaveBeenCalledTimes(4);
    parse(input, { executable: '/fixture/pwsh' });
    vi.stubEnv('PATH', 'other');
    parse(input, { executable: '/fixture/pwsh' });
    expect(spawn).toHaveBeenCalledTimes(5);
    parse(input);
    expect(spawn).toHaveBeenCalledTimes(6);
  } finally { vi.unstubAllEnvs(); vi.doUnmock('node:child_process'); vi.resetModules(); }
});

it('marks a PowerShell redirection as ineligible for automatic approval', async () => {
  const { parseShellCommand } = await import('../../src/security/bash-parser.js');
  const text = 'git status > report';
  const parsed = parseShellCommand(text, { shell: 'pwsh', powershell: { runner: successfulRunner({
    success: true, commands: [{ name: 'git', text, args: ['status'] }], hasRedirection: true,
  }) } });
  expect(parsed.hasRedirection).toBe(true);
  expect(parsed.unsafeForAllow).toBe(true);
  expect(parsed.writes).toBe(true);
});
