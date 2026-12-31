import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { validateCommand, getFilteredEnv } from '../../src/tools/bash/command-validator.js';
import { checkCommand } from '../../src/tools/bash/command-review.js';
import { explainShellCommand } from '../../src/tools/bash/dry-run.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { parseShellCommand } from '../../src/security/bash-parser.js';
import { joinCommandLines, literalWindowsList } from '../../src/security/normalized-command-paths.js';
import * as host from '../../src/utils/shell-configuration.js';

it.each(['bash', 'cmd.exe', 'pwsh'])('checks attached path operands on %s', shell => {
  for (const text of ['rg -f.env', 'rg -fcodex-auth.json', 'curl -d@codex-auth.json']) {
    const verdict = validateCommand(text, shell);
    expect.soft(verdict.reason ?? '').toMatch(/credential|protected path/);
    expect.soft(verdict.unknown).toBeUndefined();
  }
});

it('keeps ambiguous lines intact and checks classified names', () => {
  const text = 'echo " #" file\\\nname';
  expect(joinCommandLines(text, 'bash')).toBe(text);
  for (const line of [text, "echo 'a' b\\\nc", 'echo a # b\\\nc', 'echo @sample --% arg', '@sample arg']) {
    expect.soft(validateCommand(line, 'bash'), line).toMatchObject({ valid: false, unknown: true });
  }
  expect(validateCommand('grep " #" .e\\\nnv', 'bash').reason ?? '').toMatch(/credential|protected/);
});

it('checks restrictions relative to the session', () => {
  const cwd = join(process.cwd(), 'sub');
  const sandbox = new SandboxManager({ blockedPaths: [join(cwd, 'private')] });
  expect.soft(checkCommand('cat private/file', cwd, sandbox).reason ?? '').toMatch(/blocked path/);
  expect.soft(checkCommand('cat private/file', process.cwd(), sandbox)).toMatchObject(
    process.platform === 'win32' ? { valid: false, unknown: true } : { valid: true },
  );
  if (process.platform === 'win32') {
    expect(checkCommand('Get-Content private/file', cwd, sandbox).reason).toMatch(/blocked path/);
    expect(checkCommand('Get-Content private/file', process.cwd(), sandbox).valid).toBe(true);
  }
  if (process.platform !== 'win32') {
    expect.soft(validateCommand('cat shadow', 'bash', { cwd: '/etc' }).reason ?? '').toMatch(/protected path/);
  }
});

it('uses the configured shell for review and preview', async () => {
  const config = vi.spyOn(host, 'getShellConfiguration').mockReturnValue({ executable: 'fish', shell: 'bash', argsPrefix: ['-c'] });
  try {
    expect.soft(checkCommand('echo ok', process.cwd(), new SandboxManager())).toMatchObject({ unknown: true });
    expect((await explainShellCommand('echo ok', process.cwd())).decidedBy).toBe('static-validator');
  } finally { config.mockRestore(); }
});

function missingPwsh() {
  return parseShellCommand('Get-Date', { shell: 'pwsh', powershell: { timeoutMs: 15000 } }).warnings[0]?.includes('ENOENT');
}

for (const shell of ['cmd.exe', 'bash', 'pwsh']) it(`asks about indirect execution on ${shell}`, ctx => {
  if (shell === 'pwsh' && missingPwsh()) return ctx.skip('pwsh absent');
  for (const line of ['npm exec demo', 'pnpm dlx demo', 'yarn exec demo', 'git -c color.ui=true status',
    'git --config-env=key=NAME status', 'rg --pre demo term', 'go test -exec demo', 'node -C test app.js',
    'node -r demo app.js', 'npx --prefix . demo', 'dotnet exec demo']) {
    const result = validateCommand(line, shell);
    expect.soft(result, line).toMatchObject({ valid: false, unknown: true });
    expect.soft(result.reason ?? '').not.toMatch(/unavailable|timed out/);
  }
  for (const line of ['npm test', 'npm run build', 'git -C src status']) {
    expect.soft(validateCommand(line, shell), line).toEqual({ valid: true });
  }
}, 90000);

it('controls Windows search order', () => {
  expect(getFilteredEnv().NoDefaultCurrentDirectoryInExePath).toBe('1');
});

it('requires the noninteractive profile', ctx => {
  if (missingPwsh()) return ctx.skip('pwsh absent');
  expect(parseShellCommand('pwsh -c Get-Date', { shell: 'bash' }).warnings).toContain('PowerShell startup options differ');
  expect.soft(validateCommand('pwsh -c Get-Date', 'bash')).toMatchObject({ unknown: true });
  expect.soft(validateCommand('pwsh -NoProfile -NonInteractive -Command Get-Date', 'bash')).toEqual({ valid: true });
}, 30000);

it('keeps native token boundaries and distinct lines', () => {
  for (const arg of ['"a,b"', '"a=b"', '@sample']) {
    expect(literalWindowsList('npm ' + arg, false, [{ command: 'npm', args: [arg.replaceAll('"', '')] }])).toBe(false);
  }
  for (const shell of ['pwsh', 'powershell']) {
    const line = 'Write-Output ok\\\nGet-Date';
    expect(joinCommandLines(line, shell)).toBe(line);
  }
});

it('uses only constant decimal operands and plain parameters', ctx => {
  if (missingPwsh()) return ctx.skip('pwsh absent');
  for (const text of ['Get-Date -Format:u', 'node 0x10', 'node 1kb', 'node 1e2', 'node 9999999999']) {
    expect(parseShellCommand(text, { shell: 'pwsh', powershell: { timeoutMs: 15000 } }).warnings.join()).toMatch(/incomplete AST/);
  }
}, 95000);

it('compares ordinary Windows arguments with an independent native witness', ctx => {
  if (missingPwsh()) return ctx.skip('pwsh absent');
  const args = ['git.exe', 'HEAD~1', '--option=valeur', '--unified=3', 'src/', '-5', 'fix(parser): résumé + test'];
  const words = args.slice(0, -1).join(' ') + ' "' + args.at(-1) + '"';
  const line = 'node tests/bash/argv-witness.cjs ' + words;
  const actual = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', line], { encoding: 'utf8', timeout: 10000 });
  expect(actual.status, actual.stderr).toBe(0);
  expect(JSON.parse(actual.stdout)).toEqual(args);
  for (const shell of ['cmd.exe', 'pwsh']) {
    for (const text of ['git.exe status', 'git diff HEAD~1', 'git diff --unified=3', 'git diff src/',
      'git log -5', 'git commit -m "fix(parser): résumé + test"']) {
      expect.soft(validateCommand(text, shell), text).toEqual({ valid: true });
    }
    expect.soft(validateCommand(line, shell)).toMatchObject({ unknown: true });
    expect.soft(parseShellCommand(line, { shell }).commands[0]?.args.slice(1)).toEqual(args);
  }
}, 60000);

it('matches accented options and apostrophes with a PowerShell witness', ctx => {
  if (missingPwsh()) return ctx.skip('pwsh absent');
  const args = ['--author=dev@example.com', '--grep=résumé', 'fix: l\'outil', 'mon dossier', '--glob=src\\main.ts'];
  const line = 'node tests/bash/argv-witness.cjs --author=dev@example.com --grep=résumé "fix: l\'outil" \'mon dossier\' --glob=src\\main.ts';
  const actual = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', line], { encoding: 'utf8', timeout: 15000 });
  expect(actual.status, actual.stderr).toBe(0);
  expect(JSON.parse(actual.stdout)).toEqual(args);
  expect(parseShellCommand(line, { shell: 'pwsh' }).commands[0]?.args.slice(1)).toEqual(args);
  for (const text of ['git log --author=dev@example.com', 'git log --grep=résumé', 'git commit -m "fix: l\'outil"',
    "git commit -m 'l''outil'", 'rg --glob=src\\main.ts motif', 'pnpm.cmd test', 'yarn.cmd build', 'tsc.cmd --noEmit', 'cd ~/projet']) {
    expect.soft(validateCommand(text, 'pwsh'), text).toEqual({ valid: true });
  }
}, 90000);
