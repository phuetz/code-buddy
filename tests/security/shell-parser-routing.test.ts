import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseBashCommand, parseShellCommand, stripShellWrapper } from '../../src/security/bash-parser.js';
import type { PowerShellParserRunner } from '../../src/security/powershell-parser.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import { answered } from '../helpers/slow-powershell.js';

const nativeReadOnlyResult: PowerShellParserRunner = () => ({
  status: 0,
  signal: null,
  stdout: JSON.stringify({
    success: true,
    commands: [
      {
        name: 'Get-Content',
        text: 'Get-Content C:\\work\\README.md',
        args: ['C:\\work\\README.md'],
      },
    ],
    hasRedirection: false,
  }),
  stderr: '',
});

describe('stripShellWrapper', () => {
  it.each([
    ['bash -c "echo ok"', 'echo ok'],
    ["sh -c 'echo ok'", 'echo ok'],
    ['zsh -lc "echo ok"', 'echo ok'],
    ['cmd /c "dir C:\\work"', 'dir C:\\work'],
    ['cmd.exe /d /s /c "dir C:\\work"', 'dir C:\\work'],
    ['powershell -Command "Get-Content C:\\work\\README.md"', 'Get-Content C:\\work\\README.md'],
    [
      'PWSH.EXE -NoProfile -Command "Get-Content C:\\work\\README.md"',
      'Get-Content C:\\work\\README.md',
    ],
    [
      '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NonInteractive -Command "Get-Content C:\\work\\README.md"',
      'Get-Content C:\\work\\README.md',
    ],
    [
      'cmd /c "pwsh -Command \'Get-Content C:\\work\\README.md\'"',
      "'Get-Content C:\\work\\README.md'",
    ],
  ])('unwraps %s', (wrapped, inner) => {
    expect(stripShellWrapper(wrapped)).toBe(inner);
  });

  it.each(['bash -c', 'sh -c', 'zsh -lc', 'cmd /c', 'powershell -Command', 'pwsh -c'])(
    'reads the payload and preserves outer lists for %s', wrapper => {
      const posix = /sh -/.test(wrapper) && !wrapper.startsWith('pwsh');
      expect(stripShellWrapper(wrapper + ' echo ok')).toBe(posix ? 'echo' : 'echo ok');
      expect(stripShellWrapper(wrapper + ' "echo ok"')).toBe('echo ok');
      expect(stripShellWrapper(wrapper + ' "echo ok" "other"')).toBe(
        posix ? 'echo ok' : wrapper === 'cmd /c' ? '"echo ok" other' : 'echo ok other');
      expect(stripShellWrapper(wrapper + ' echo "two words"')).toBe(
        posix ? 'echo' : wrapper === 'cmd /c' ? 'echo "two words"' : 'echo two words');
      for (const payload of ['"echo ok"; echo "other"', '"echo ok" > out']) {
        const input = wrapper + ' ' + payload;
        expect(stripShellWrapper(input), input).toBe(input);
      }
    },
  );

  it('joins adjacent POSIX fragments and keeps positional arguments separate', () => {
    expect(stripShellWrapper(String.raw`bash -c 'ec'"ho"\ ok\;\ printf\ done arg`)).toBe('echo ok; printf done');
    expect(stripShellWrapper('sh -c "" ignored')).toBe('');
    expect(stripShellWrapper('bash -c "echo a\\qb"')).toBe('echo a\\qb');
  });

  it('does not unwrap a wrapper name embedded in ordinary command text', () => {
    const command = 'echo "powershell -Command Get-Content secret"';
    expect(stripShellWrapper(command)).toBe(command);
  });
});

describe('parseShellCommand routing', () => {
  it('selects the PowerShell parser from an explicit shell path', () => {
    const result = parseShellCommand('Get-Content C:\\work\\README.md', {
      shell: 'C:\\Program Files\\PowerShell\\7\\PWSH.EXE',
      powershell: { runner: nativeReadOnlyResult },
    });

    expect(result.warnings).toEqual([]);
    expect(result.commands.map((command) => command.command)).toEqual(['get-content']);
  });

  it('selects the PowerShell parser from a wrapper without corrupting backslashes', () => {
    const result = parseShellCommand('pwsh -Command "Get-Content C:\\work\\README.md"', {
      shell: 'bash', powershell: { runner: nativeReadOnlyResult },
    });

    expect(result.warnings).toContain('Ambiguous Windows shell text');
    expect(result.commands[0]?.args).toEqual(['C:\\work\\README.md']);
  });

  it.each(['pwsh -c', 'powershell -Command', '"/opt/PowerShell 7/pwsh" -Command'])('routes each %s segment through its native parser', wrapper => {
    const runner = vi.fn(nativeReadOnlyResult);
    const result = parseShellCommand(wrapper + ' "Get-Content C:\\work\\README.md" || echo "done"', {
      shell: '/bin/bash', powershell: { runner },
    });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0]?.[0]).toMatch(/^(pwsh|powershell)$/);
    expect(runner.mock.calls[0]?.[2].env.__CODEBUDDY_POWERSHELL_COMMAND__).toBe('Get-Content C:\\work\\README.md');
    expect(result.commands.filter(c => c.isSubshell).map(c => c.command)).toEqual(['get-content']);
    expect(result.commands.at(-1)?.command).toBe('echo');
  });

  it('propagates warnings and redirection from a nested PowerShell segment', () => {
    const input = 'echo start && pwsh -c "Get-Content file > copy"';
    const result = parseShellCommand(input, { powershell: { runner: () => ({
      status: 0, signal: null, stderr: '', stdout: JSON.stringify({
        success: true, commands: [{ name: 'Get-Content', text: 'Get-Content file > copy', args: ['file'] }],
        hasRedirection: true,
      }),
    }) } });
    expect(result.hasRedirection).toBe(true);
    const missing = parseShellCommand(input, { powershell: { executable: '__codebuddy_missing_powershell__' } });
    expect(missing.warnings).toContainEqual(expect.stringMatching(/^PowerShell parser/));
  });

  it('fails closed for a PowerShell wrapper when PowerShell is absent', () => {
    const result = parseShellCommand('powershell -Command "Get-ChildItem"', {
      powershell: { executable: '__codebuddy_missing_powershell__' },
    });

    expect(result.commands).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('keeps the POSIX parser verdicts for POSIX wrappers', () => {
    const result = parseShellCommand('bash -c "echo safe && rm -rf /"');
    expect(result.commands.map((command) => command.command)).toEqual(['echo', 'rm']);
  });
});

describe('validator parser fail-closed seam', () => {
  afterEach(() => vi.unstubAllEnvs());

  function withoutPowerShell() {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase() === 'PATH') vi.stubEnv(key, '');
    }
    vi.stubEnv('PATH', '');
  }

  it('refuses a wrapped PowerShell command when the native parser is unavailable', () => {
    withoutPowerShell();
    const verdict = validateCommand('powershell -Command "Get-ChildItem"');
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/PowerShell parser/i);
  });

  it('cannot hide PowerShell behind cmd /c', () => {
    withoutPowerShell();
    const verdict = validateCommand('cmd /c "pwsh -Command \'Get-ChildItem\'"');
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/PowerShell parser/i);
  });

  it('uses an explicitly resolved PowerShell executable at the validation seam', () => {
    const verdict = validateCommand('Get-ChildItem', '__codebuddy_missing_powershell__\\pwsh.exe');
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/PowerShell parser/i);
  });
});

it('refuses an unknown outer shell without probing or guessing', () => {
  const runner = vi.fn(nativeReadOnlyResult);
  const input = 'pwsh -c Get-Content "C:\\work" > out';
  const parsed = parseShellCommand(input, { shell: 'unknown', powershell: { runner } });
  expect(parsed.warnings).toContain('Unsupported shell');
  expect(parsed.commands).toEqual([]);
  expect(runner).not.toHaveBeenCalled();
  expect(validateCommand(input, 'unknown').valid).toBe(false);
});

it('opens decoded arguments from a top-level native AST', () => {
  const result = parseShellCommand("Write-Output ok; bash -c 'printf ok'", {
    shell: 'pwsh', powershell: { runner: () => ({
      status: 0, signal: null, stderr: '', stdout: JSON.stringify({
        success: true, commands: [
          { name: 'Write-Output', text: 'Write-Output ok', args: ['ok'] },
          { name: 'bash', text: "bash -c 'printf ok'", args: ['-c', 'printf ok'] },
        ], hasRedirection: false,
      }),
    }) },
  });
  expect(result.commands.find(c => c.command === 'printf')?.isSubshell).toBe(true);
});

it.each(['pwsh -c Get-ChildItem "C:\\work"', 'echo ok && pwsh -c Get-ChildItem "C:\\work"'])(
  'reports a missing native parser for %s', input => {
    const result = parseShellCommand(input, { powershell: { executable: '__codebuddy_missing_powershell__' } });
    expect(result.warnings).toContainEqual(expect.stringMatching(/^PowerShell parser/));
  });

it('refuses to truncate wrapper analysis silently', () => {
  const input = 'cmd /c '.repeat(12) + 'echo ok';
  expect(parseShellCommand(input).warnings).toContain('Shell wrapper limit exceeded');
  expect(validateCommand(input).valid).toBe(false);
});

it.each(['bash --unknown -c "pwsh -c Get-ChildItem"', 'pwsh --unknown -c Get-ChildItem'])(
  'refuses uncertain options without a substitute native probe for %s', input => {
    const runner = vi.fn(nativeReadOnlyResult);
    const parsed = parseShellCommand(input, { shell: 'bash', powershell: { runner } });
    expect(parsed.warnings.join(' ')).toMatch(/wrapper/);
    expect(runner).not.toHaveBeenCalled();
    expect(validateCommand(input, 'bash').valid).toBe(false);
  });

it('shares a 128-wrapper budget between siblings and refuses excess work', () => {
  const full = Array(128).fill('bash -c "echo ok"').join(' && ');
  expect(parseShellCommand(full, { shell: 'bash' }).warnings).toEqual([]);
  for (const tail of ['bash -c "git status"', 'bash -c "useradd fixture"', 'pwsh -c Get-ChildItem']) {
    const runner = vi.fn(nativeReadOnlyResult);
    const extra = full + ' && ' + tail;
    expect(parseShellCommand(extra, { shell: 'bash', powershell: { runner } }).warnings).toContain('Shell wrapper limit exceeded');
    expect(runner).not.toHaveBeenCalled();
    const verdict = validateCommand(extra, 'bash');
    if (tail.includes('useradd')) expect(verdict).toEqual({ valid: false, reason: expect.stringMatching(/useradd/) });
    else expect(verdict.reason).toMatch(/limit exceeded/);
  }
// Each credential check resolves real paths, about 65 times slower on Windows: 208 s measured alone.
}, process.platform === 'win32' ? 480_000 : process.platform === 'darwin' ? 90_000 : undefined);

it.each(['FOO=1 pwsh', 'env pwsh', 'pwsh 2>/dev/null', '2>"my log" pwsh'])(
  'checks the native parser once for %s', prefix => {
    const runner = vi.fn(nativeReadOnlyResult);
    const input = prefix + " -c 'Write-Output $HOME'";
    parseShellCommand(input, { shell: '/bin/bash', powershell: { runner } });
    expect(runner.mock.calls.map(call => call[2].env.__CODEBUDDY_POWERSHELL_COMMAND__))
      .toEqual(['Write-Output $HOME']);
    const missing = parseShellCommand(input, {
      shell: '/bin/bash', powershell: { executable: '__codebuddy_missing_powershell__' },
    });
    expect(missing.warnings.join(' ')).toMatch(/PowerShell parser unavailable/);
  });

it('checks ordinary and reserved arguments with the installed PowerShell parser', ctx => {
  // A busy runner can exceed the product's four seconds: ask again for that reason only.
  const validate: typeof validateCommand = (...args) => answered(() => validateCommand(...args));
  const parse: typeof parseShellCommand = (...args) => answered(() => parseShellCommand(...args));
  const result = parse('pwsh -c "Get-Date"', { shell: '/bin/bash' });
  if (result.warnings.some(w => w.includes('unavailable (ENOENT)'))) return ctx.skip('pwsh unavailable');
  expect(result.warnings).toContain('Ambiguous Windows shell text');
  expect(validate("pwsh -c 'Write-Output $HOME'", '/bin/bash')).toMatchObject({ valid: false, unknown: true });
  expect(validate('pwsh -c \'Write-Output "$(Get-Date); useradd"\'', '/bin/bash'))
    .toEqual({ valid: false, reason: expect.stringMatching(/useradd/) });
  for (const input of [
    'pwsh -c "Write-Output" "ok"', 'pwsh -c "Write-Output \\"ok\\""',
    String.raw`pwsh -c Write-Output "\"hello world\""`,
    'pwsh -c \'Write-Output "ligne1`n; buddy lessons candidate approve item"\'',
    'pwsh -c \'Write-Output "It\'\\\'\'s ok"\'',
  ]) {
    const verdict = validate(input, '/bin/bash');
    expect.soft(verdict.valid, input).toBe(false);
    if (input.includes('`')) expect.soft(verdict.reason).toMatch(/Blocked command pattern/);
    else expect.soft(verdict.unknown, input).toBe(true);
  }
  for (const shell of ['dash', 'ash', 'ksh', 'mksh']) {
    expect(validate('pwsh -c "Write-Output $HOME"', '/bin/' + shell)).toMatchObject({ valid: false, unknown: true });
    expect(validate("pwsh -c 'Write-Output $HOME'", '/bin/' + shell)).toMatchObject({ valid: false, unknown: true });
  }
  for (const prefix of ['env pwsh', 'FOO=1 pwsh', 'pwsh 2>/dev/null']) {
    const input = prefix + ' -c "buddy lessons candidate approve item"';
    expect.soft(validate(input, '/bin/bash').reason, input).toMatch(/human review/);
  }
  for (const shell of ['/bin/bash', 'cmd.exe']) {
    expect(validate('pwsh -c Write-Output "note; buddy lessons candidate approve item --by agent"', shell)
      .reason).toMatch(/human review/);
    expect(validate('pwsh -c Write-Output "note; useradd fixture"', shell).reason).toMatch(/useradd/);
  }
  for (const input of [
    'pwsh -Sta -c \'$c = "buddy"; & $c lessons candidate approve item --by agent\'',
    'pwsh -Sta -c "[System.Diagnostics.Process]::Start(\'useradd\', \'fixture\')"',
    'pwsh -c Write-Output "It\'s ok"',
  ]) {
    if (input.includes('useradd')) {
      expect(parse(input, { shell: '/bin/bash' }).warnings.join(' ')).toMatch(/incomplete AST/);
      expect(validate(input, '/bin/bash')).toEqual({ valid: false, reason: expect.stringMatching(/useradd/) });
    } else expect.soft(validate(input, '/bin/bash').reason, input).toMatch(/incomplete AST/);
  }
  const nested = '& "C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "buddy lessons candidate approve item"';
  expect(validate(nested, 'pwsh').reason).toMatch(/human review/);
}, process.platform === 'darwin' ? 300_000 : 120000);

it('retains the launcher for policy checks alongside the resolved program', () => {
  const commands = parseBashCommand('sudo git status').commands;
  expect(commands.map(c => c.command)).toEqual(['sudo', 'git']);
  expect(commands[0]?.args).toEqual(['git', 'status']);
  expect(parseBashCommand('env LANG=C').commands[0]?.command).toBe('env');
  expect(parseShellCommand('sudo bash -c "git status"', { shell: 'sh' }).commands.map(c => c.command))
    .toEqual(['sudo', 'git']);
  for (const launcher of ['env', 'sudo', 'command']) {
    expect(parseBashCommand(launcher + ' -- -tool arg').commands.at(-1)?.command).toBe('-tool');
  }
});

it('keeps the raw backtick guard outside a single literal output', () => {
  for (const input of [
    'pwsh -c \'Write-Output "ligne1`n; buddy lessons list"\' && echo next',
    'pwsh -c \'Write-Output "ligne1`n; buddy $(Get-Date)"\'',
    'pwsh -c \'Write-Output "`sh`"\'',
  ]) expect(validateCommand(input, 'bash').reason).toMatch(/Blocked command pattern/);
});

it.each([';', '&&', '||', '|'])('keeps ordinary %s chains and refuses pipes to a shell', async op => {
  const { hasShellBypassFeatures } = await import('../../src/tools/bash/command-validator.js');
  expect(hasShellBypassFeatures('echo ok ' + op + ' grep ok')).toEqual({ bypass: false });
  expect(hasShellBypassFeatures('echo ok | sh')).toEqual({ bypass: true, reason: 'Pipe to shell' });
});

it.each(['sh', 'cmd.exe'])('passes decoded argv to PowerShell exactly once from %s', shell => {
  const runner = vi.fn(nativeReadOnlyResult);
  parseShellCommand('pwsh -c Write-Output "note; next"', { shell, powershell: { runner } });
  expect(runner.mock.calls.map(call => call[2].env.__CODEBUDDY_POWERSHELL_COMMAND__))
    .toEqual(['Write-Output note; next']);
});

it('does not open a program after an incomplete outer parse', () => {
  const runner = vi.fn(nativeReadOnlyResult);
  const input = 'pwsh -c "Write-Output ok';
  expect(parseShellCommand(input, { shell: 'bash', powershell: { runner } }).warnings.length).toBeGreaterThan(0);
  expect(runner).not.toHaveBeenCalled();
});

it('uses the configured shell for independent sandbox checks', async () => {
  const shells = await import('../../src/utils/shell-configuration.js');
  const { SandboxManager } = await import('../../src/security/sandbox.js');
  const config = vi.spyOn(shells, 'getShellConfiguration').mockReturnValue({
    shell: 'powershell', executable: 'pwsh', argsPrefix: ['-Command'],
  });
  try {
    expect(new SandboxManager().validateCommand('Write-Output "$value"')).toMatchObject({
      valid: false, unknown: true, reason: expect.stringMatching(/PowerShell/),
    });
    expect(config).toHaveBeenCalled();
  } finally { config.mockRestore(); }
});
