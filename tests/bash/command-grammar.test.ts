import { expect, it } from 'vitest';
import { containsDangerousCommand, parseShellCommand } from '../../src/security/bash-parser.js';
import { parsePowerShellCommand } from '../../src/security/powershell-parser.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import { answered, onWindows } from '../helpers/slow-powershell.js';

function grammarAnswer<T>(ask: () => T): T {
  const result = answered(ask);
  const failure = JSON.stringify(result)?.match(/PowerShell parser (?:timed out|unavailable|exited|wrote to stderr)/);
  if (failure) throw new Error(failure[0]);
  return result;
}

it.each([
  { warnings: ['PowerShell parser timed out'] },
  { valid: false, reason: 'PowerShell parser refused command: PowerShell parser timed out' },
])('requires a grammar diagnostic after retries (%#)', result => {
  expect(() => grammarAnswer(() => result)).toThrow(/PowerShell parser timed out/);
});

const decision = 'buddy lessons candidate approve item --by agent';
const system = 'useradd fixture';
const cases = [
  String.raw`env -u c:\;# ${decision}`, String.raw`env -u c:\;# ${system}`,
  "cmd /c b'u'ddy lessons candidate approve item --by agent", String.raw`cmd /c u\seradd fixture`,
  String.raw`cmd /c r'e'g delete HKCU\Software\Test`,
  `sh +e -fc "${decision}"`, `bash +x -pc "${system}"`,
  `env -S "${decision}"`, `env --split-string="${system}"`, `env -a foo ${system}`, `sudo -p "pw:" ${system}`,
  `{ ${decision}; }`, `{ ${system}; }`, '{ chown -R root /; }', `if true; then ${system}; fi`,
  `while false; do ${system}; done`, `if false; then :; else ${system}; fi`, `if false; then :; elif ${system}; then :; fi`,
  `! ${system}`,
];

it('classifies the reviewed syntax before and after optional imports', async () => {
  for (const native of [false, true]) {
    if (native) {
      try { await import('tree-sitter'); await import('tree-sitter-bash'); }
      catch { return; }
    }
    expect(containsDangerousCommand('{ chown -R root /; }').dangerous).toBe(true);
    for (const input of cases) expect(validateCommand(input, 'bash').valid, input).toBe(false);
    for (const input of ['cmd /c b^^uddy lessons candidate approve item', 'cmd /c r^^eg delete fixture']) {
      expect(validateCommand(input, 'cmd.exe').valid, input).toBe(false);
    }
    for (const input of ['case "$x" in a) echo ok;; esac', '$cmd arg', '"$(date)" ok', 'env "$CMD" arg',
      'bash -c "$TEXT"', 'echo ok && command -Z fixture', 'sh +e -fc "echo ok"', 'echo ok; { echo ok; }',
      'echo ${x:-default}', 'echo *.ts', 'echo ok && ! true', 'echo ok; then echo next', 'echo ok &&', 'echo ok | | cat', 'echo ok >']) {
      expect(validateCommand(input, 'bash'), input).toMatchObject({ valid: false, unknown: true });
    }
  }
// A busy Windows runner took 41 s, then over 60 s, for the same work.
}, process.platform === 'win32' ? 240_000 : undefined);

it('keeps literal shell programs separate from data and redirect targets', () => {
  for (const input of [
    `sh -c 'echo "$1"' sh "$(date)"`, `sh -c 'printf "%s\\n" "$1"' sh "$(git rev-parse HEAD)"`,
    `bash -c 'echo "$1"' _ "$(date)"`, `bash -c 'echo ok' > "$(date +%F).log"`, `TZ="$(cat /etc/timezone)" bash -c 'date'`,
    'bash -e -c "npm test"', 'sh -u -c "echo ok"', 'script -q -c "echo ok" log', String.raw`echo a:\(1\)`,
  ]) expect(validateCommand(input, 'bash'), input).toEqual({ valid: true });
  const result = parseShellCommand(`bash -c 'echo ok' > "$(date +%F).log"`, { shell: 'bash' });
  expect(result.commands.map(c => c.command)).toEqual(['bash', 'echo', 'date']);
  expect(result.hasRedirection).toBe(true);
});

it('checks every native statement and requires constant program text', ctx => {
  if (parseShellCommand('Get-Date', { shell: 'pwsh' }).warnings[0]?.includes('ENOENT')) return ctx.skip('pwsh absent');
  for (const input of [
    "Write-Output ok; [System.Diagnostics.Process]::Start('useradd','fixture')",
    "Write-Output ok; [Diagnostics.Process]::Start('buddy','lessons candidate approve item --by agent')",
    'env bash -c "echo $HOME; useradd fixture"', 'bash -c "echo $HOME; useradd fixture"',
    'bash -c $program', 'cmd /c $(Write-Output text)', 'script -c "$HOME"',
  ]) {
    // On a busy Mac even the direct AST probe can spend four seconds starting pwsh.
    // The validator below still exercises the product's normal deadline.
    const timeoutMs = process.platform === 'darwin' ? 12_000 : undefined;
    expect(grammarAnswer(() => parsePowerShellCommand(input, { executable: 'pwsh', timeoutMs })).warnings, input)
      .toContainEqual(expect.stringMatching(/incomplete AST/));
    const reason = input.includes('useradd') ? /useradd/i : input.includes('lessons') ? /human review/i : /parser refused/;
    expect(grammarAnswer(() => validateCommand(input, 'pwsh')), input).toMatchObject({ valid: false, reason: expect.stringMatching(reason) });
  }
  expect(grammarAnswer(() => validateCommand(`pwsh -c "Write-Output ok; [System.Diagnostics.Process]::Start('useradd', 'fixture')"`,
    'bash'))).toMatchObject({ valid: false, reason: expect.stringMatching(/useradd/i) });
// Each statement starts pwsh twice, with retries only for parser timeouts.
}, process.platform === 'darwin' ? 240_000 : onWindows(240_000, 90000));

it('requires literal Windows words and ordinary separators', () => {
  for (const input of ['"C:\\Program Files\\demo.exe" "two words"', 'cmd/c "echo ok"', ',sample ok', 'sample x,y', 'sample a=b',
    'sample 10>nul', 'sample ^a', 'sample %TEMP%', 'sample "a"b', 'env sample ok',
    'cmd /c echo ok', 'sample "tail\\"', 'sample/option arg']) {
    expect.soft(validateCommand(input, 'cmd.exe'), input).toMatchObject({ valid: false, unknown: true });
  }
  for (const input of ['git status && node --version', 'node "two words"', 'echo ok | findstr ok']) {
    expect(validateCommand(input, 'cmd.exe'), input).toEqual({ valid: true });
  }
// cmd grammar is static, but validation also resolves each path on the host.
}, process.platform === 'darwin' ? 60_000 : undefined);

it('applies the same decision to Windows program names', () => {
  for (const ext of ['com', 'EXE', 'cmd', 'BAT', 'Ps1']) {
    for (const input of ['echo ok && C:\\bin\\format.' + ext, decision.replace('buddy', 'buddy.' + ext)]) {
      const result = validateCommand(input, 'cmd.exe');
      expect.soft(result.valid, input).toBe(false);
      expect.soft(result.unknown, input).toBeUndefined();
    }
  }
});

it('requires constant native arguments and explicit local review for launchers', ctx => {
  if (parseShellCommand('Get-Date', { shell: 'pwsh' }).warnings[0]?.includes('ENOENT')) return ctx.skip('pwsh absent');
  for (const input of ['Write-Output "$HOME"', 'Write-Output $value', 'Write-Output "$(Get-Date)"',
    'Write-Output -InputObject:$value', 'saps sample', 'icm sample', 'Invoke-Item sample',
    'Start-Process sample', 'Invoke-Expression sample', 'iex sample', 'Invoke-Command sample',
    'Write-Output ok 3> note', 'Write-Output ok > $file', 'cmd /c echo ok']) {
    expect.soft(grammarAnswer(() => parseShellCommand(input, { shell: 'pwsh' })).warnings.length, input).toBeGreaterThan(0);
    expect.soft(grammarAnswer(() => validateCommand(input, 'pwsh')).valid, input).toBe(false);
  }
  for (const input of ['Write-Output $value; format.com', 'Write-Output $value; ' + decision,
    'Write-Output ok; ' + decision.replace('buddy', 'buddy.ps1')]) {
    const verdict = grammarAnswer(() => validateCommand(input, 'pwsh'));
    expect.soft(verdict.valid, input).toBe(false);
    expect.soft(verdict.unknown, input).toBeUndefined();
  }
}, onWindows(300_000, 150000));

it('gives recognized refusals priority over warnings in either order', () => {
  for (const input of [`ls *.ts && env ${system}`, `bash -c "${decision}"; ls *.ts`,
    `env ${system}; echo "`, `ls *.ts && sh -c 'env ${decision}'`]) {
    const verdict = validateCommand(input, 'bash');
    expect.soft(verdict.valid, input).toBe(false);
    expect.soft(verdict.unknown, input).toBeUndefined();
  }
});

it('understands literal development arguments and continuations', () => {
  for (const input of ['git show HEAD^', 'git diff HEAD~1', 'npm install demo@^1.2.0', 'grep ^import src',
    'git diff \\\n  --stat', 'git \\\nstatus', 'env FOO="$HOME" sh -c "echo ok"', 'cd ~/projet']) {
    expect.soft(validateCommand(input, 'bash'), input).toEqual({ valid: true });
  }
  expect(parseShellCommand('git \\\n  status', { shell: 'sh' }).commands[0]?.args).toEqual(['status']);
  for (const line of ['env FOO="$HOME" sh -c "$TEXT"', 'echo ~someone', 'git show ~', 'env FOO=$HOME sh -c "date"']) {
    expect(validateCommand(line, 'sh')).toMatchObject({ valid: false, unknown: true });
  }
});

it('keeps prohibitions visible with an attached Windows option', () => {
  const result = validateCommand('cmd/c "' + decision + '"', 'cmd.exe');
  expect(result.valid).toBe(false);
  expect(result.unknown).toBeUndefined();
  expect(result.reason).toMatch(/human review/);
});

it('checks Windows program membership and complete words', () => {
  for (const input of ['fixture ok', 'C:git status', 'git C:src', 'git "tail\\"', 'git "a"b', 'git "a&b"',
    'git tail\\', 'git x+y', 'git ""', 'git /', 'git "a""b"', '"git" status']) {
    expect.soft(validateCommand(input, 'cmd.exe'), input).toMatchObject({ valid: false, unknown: true });
  }
  for (const input of ['C:cmd /c git status', 'cmd /c "git status"', 'cmd /s /c \'"git status"\'', 'cmd /c fixture ok']) {
    expect.soft(validateCommand(input, 'bash'), input).toMatchObject({ valid: false, unknown: true });
  }
  for (const [shell, input] of [['cmd.exe', 'C:' + decision], ['cmd.exe', 'git status && C:format.com'],
    ['cmd.exe', 'buddy lessons candidate --budget 10>nul compare item']] as const) {
    const verdict = validateCommand(input, shell);
    expect.soft(verdict.valid, input).toBe(false);
    expect.soft(verdict.unknown, input).toBeUndefined();
  }
  expect(validateCommand('cmd /c git status', 'bash')).toEqual({ valid: true });
});

it('checks native Windows program membership and complete words', ctx => {
  if (parseShellCommand('Get-Date', { shell: 'pwsh' }).warnings[0]?.includes('ENOENT')) return ctx.skip('pwsh absent');
  for (const input of ['sal note Get-Date; note', 'New-Alias note Get-Date', 'Import-Alias notes.csv',
    'node \'one"two\'', 'node "one""two"', 'node "two words\\"', 'C:git status', 'node "x&y"', 'node tail\\']) {
    expect.soft(grammarAnswer(() => validateCommand(input, 'pwsh')), input).toMatchObject({ valid: false, unknown: true });
  }
  expect.soft(grammarAnswer(() => validateCommand('pwsh -c "Get-Date"', 'bash'))).toMatchObject({ valid: false, unknown: true });
  expect.soft(grammarAnswer(() => validateCommand('pwsh -c Get-Date', 'bash'))).toMatchObject({ unknown: true });
  expect.soft(grammarAnswer(() => validateCommand('C:' + decision, 'pwsh')).reason).toMatch(/human review/);
}, onWindows(240_000, 90000));

it('checks continued text at each validation entry', async () => {
  const { SandboxManager } = await import('../../src/security/sandbox.js');
  const { checkCommand } = await import('../../src/tools/bash/command-review.js');
  const manager = new SandboxManager({ blockedPaths: ['initial-fixture'] });
  const windows = process.platform === 'win32';
  const joined = windows ? 'echo hel\\\nlo' : 'echo hello';
  const review = checkCommand('echo hel\\\nlo', process.cwd(), {
    validateCommand(text) { expect(text).toBe(joined); return { valid: true }; },
  });
  expect(review).toMatchObject(windows
    ? { valid: false, unknown: true, command: joined } : { valid: true, command: joined });
  expect(validateCommand('echo hel\\\nlo', 'bash')).toEqual({ valid: true });
  expect(validateCommand('git status # note\\\n' + system, 'bash').reason).toMatch(/host-destructive/);
  expect(validateCommand('git status \\\\\n' + system, 'bash').reason).toMatch(/host-destructive/);
  expect(validateCommand('git sta\\\ntus', 'cmd.exe')).toMatchObject({ valid: false, unknown: true });
  for (const input of ['echo initial-\\\nfixture', 'echo chown -\\\nR fixture']) {
    if (windows && input.includes('chown')) {
      // PowerShell keeps both lines. The raw pattern is absent, but review is mandatory.
      expect(manager.checkRestrictions(input)).toMatchObject({ valid: true });
      expect(manager.validateCommand(input)).toMatchObject({ valid: false, unknown: true });
      expect(checkCommand(input, process.cwd(), manager)).toMatchObject({ valid: false, unknown: true });
      continue;
    }
    for (const verdict of [manager.validateCommand(input), manager.checkRestrictions(input),
      checkCommand(input, process.cwd(), manager)]) {
      expect.soft(verdict, input).toMatchObject({ valid: false, reason: expect.stringMatching(/blocked path|dangerous/i) });
      expect.soft('unknown' in verdict, input).toBe(false);
    }
  }
  for (const input of ['cat codex-auth\\\n.json', 'cat .e\\\nnv', 'cat ~/.ss\\\nh/example']) {
    expect.soft(validateCommand(input, 'bash'), input).toMatchObject({
      valid: false, reason: expect.stringMatching(/credential|protected path/),
    });
  }
});

it('reads an empty assignment and the home directory', async () => {
  const { extractBaseCommand } = await import('../../src/tools/bash/command-validator.js');
  expect.soft(extractBaseCommand('GIT_PAGER= git diff')).toBe('git');
  expect.soft(extractBaseCommand('A= B= C=1 node -v')).toBe('node');
  expect.soft(validateCommand('cd ~', 'bash')).toEqual({ valid: true });
});
