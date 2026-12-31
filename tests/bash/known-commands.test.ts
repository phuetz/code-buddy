import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateCommand, reviewWarning, extractBaseCommand } from '../../src/tools/bash/command-validator.js';
import { checkCommand, sessionCommand } from '../../src/tools/bash/command-review.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { ExecPolicy } from '../../src/sandbox/execpolicy.js';
import * as host from '../../src/utils/shell-configuration.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it('asks for every unlisted form in a seeded sample', () => {
  let seed = 0x24cb;
  const pick = (items: string[]) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[seed % items.length]!;
  };
  for (let i = 0; i < 80; i++) {
    const base = pick(['git log', 'rg -i', 'npm test', 'node', 'python3', 'pnpm run build', 'ls']);
    const suffix = seed.toString(36);
    for (const text of [base + ' --fixture-' + suffix, 'fixture-' + suffix + ' git status', 'rg -niZ' + suffix]) {
      expect(validateCommand(text, 'bash'), text).toMatchObject({ valid: false, unknown: true });
    }
  }
  for (const text of ['git fixture', 'pnpm fixture', 'node --title sample main.js', 'git log -5Z', 'rg -niZ', 'docker compose fixture']) {
    expect(validateCommand(text, 'bash'), text).toMatchObject({ valid: false, unknown: true });
  }
}, process.platform === 'win32' ? 180_000 : undefined);

it('reads the current branch without a question, and nothing wider', async () => {
  const policy = new ExecPolicy();
  await policy.initialize();
  const text = 'git branch --show-current';
  expect(validateCommand(text, 'bash')).toEqual({ valid: true });
  expect(validateCommand(text, 'cmd')).toEqual({ valid: true });
  expect(policy.evaluateShellCommand(text).action).toBe('allow');
  for (const text of ['git status --show-current', 'git log --show-current', 'git --show-current branch',
    'git branch --show-curren', 'git branch --show-current=main', 'npm run --show-current']) {
    expect(validateCommand(text, 'bash'), text).toMatchObject({ valid: false, unknown: true });
  }
  expect(policy.evaluateShellCommand('git branch -D main').action).toBe('ask');
});

it('keeps asking before make, whatever its target', () => {
  for (const text of ['make', 'make test', 'make -j4', 'make -C app test', 'make -f Makefile test']) {
    expect(validateCommand(text, 'bash'), text).toMatchObject({ valid: false, unknown: true });
  }
});

it('checks the complete session path before every consumer', () => {
  const cwd = makeTmpDir('command-paths-');
  try {
    const target = join(cwd, 'mon projet', 'private');
    mkdirSync(target, { recursive: true });
    const manager = new SandboxManager({ blockedPaths: [target] });
    for (const line of ['cd mon\\ projet && cat private/file', 'cd "mon projet" && rg -ifprivate/file',
      'rg -fmon\\ projet/private/file', 'rg --file "mon projet/private/file"',
      'fixture -f"mon projet/private/file"', 'curl -d "@mon projet/private/file"', 'env rg -if"mon projet/private/file"', 'cat "mon projet/pri\\\nvate/file"']) {
      const result = checkCommand(line, cwd, manager);
      if (process.platform === 'win32' && line.includes('\\ ')) {
        // A backslash does not escape a blank in PowerShell.
        expect(result, line).toMatchObject({ valid: false, unknown: true, reason: expect.stringMatching(/incomplete AST/) });
      } else expect(result.reason ?? '', line).toMatch(/blocked path/);
    }
    if (process.platform !== 'win32') {
      writeFileSync(join(target, 'codex-auth.json'), 'fixture');
      symlinkSync(join(target, 'codex-auth.json'), join(cwd, 'note.txt'));
      expect(validateCommand('cat note.txt', 'bash', { cwd }).reason).toMatch(/credential/);
      expect(manager.checkRestrictions('cat note.txt', cwd).valid).toBe(false);
      for (const text of ['cd /etc && cat shadow', 'grep " #" /etc/sha\\\ndow', 'cd /etc && rg -0fshadow']) {
        expect(validateCommand(text, 'bash').reason).toMatch(/protected path/);
      }
    }
  } finally { removeTmpDir(cwd); }
});

it('checks grouped path operands and protected directories', () => {
  for (const shell of ['bash', 'cmd.exe', 'pwsh']) {
    for (const text of ['rg -0f.env', 'rg -ifcodex-auth.json', 'curl -sd@codex-auth.json',
      'tar -vC$HOME/.codebuddy -cf - .', 'cd ~/.codebuddy && rg -uu token', 'cd ~/.codex; pwd', 'Get-Content .e' + String.fromCharCode(96, 10) + 'nv']) {
      expect(validateCommand(text, shell).reason ?? '', text).toMatch(/credential|protected/);
    }
  }
}, 45000);

it('reserves lesson decisions and the tool marker', () => {
  for (const program of ['node --title fixture dist/./index.js', 'tsx --tsconfig tsconfig.json src/index.ts',
    'yarn buddy', 'pnpm buddy', 'node -C prod dist/index.js', 'A+=1 buddy']) {
    expect(validateCommand(program + ' lessons candidate approve item', 'bash').reason ?? '', program).toMatch(/human review/);
  }
  for (const text of ['env -i git status', 'env -u CODEBUDDY_TOOL_SUBPROCESS git status', 'CODEBUDDY_TOOL_SUBPROCESS= git status']) {
    const result = validateCommand(text, 'bash');
    expect(result.valid).toBe(false);
    expect(result.unknown).toBeUndefined();
  }
  expect(extractBaseCommand('A+=1 git status')).toBe('git');
});

it('retains explicit lesson decisions without a native parse', () => {
  const absent = '__codebuddy_missing_powershell__/pwsh.exe';
  const decision = 'buddy.ps1 lessons candidate approve item';
  for (const text of [decision, 'Get-Date; ' + decision, decision + '; Get-Date']) {
    const verdict = validateCommand(text, absent);
    expect(verdict.reason).toMatch(/human review/);
    expect(verdict.unknown).toBeUndefined();
  }
  expect(validateCommand('Get-Date', absent)).toMatchObject({ valid: false, unknown: true });
});

it('keeps operator decisions on uncertain segments and normalized names', async () => {
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  policy.addPrefixRule({ prefix: ['git', 'push'], action: 'deny', enabled: true });
  policy.addRule({ name: 'fixture', pattern: '^sample$', isRegex: true, action: 'deny', priority: 1, enabled: true });
  for (const text of ['{ git push origin main; }', '! git push', 'A+=1 git push', 'GIT.EXE push', 'git.cmd push',
    'if true; then sample; fi', 'fixture SAMPLE.exe', 'fixture "git push"']) {
    expect(policy.evaluateShellCommand(text).action, text).toBe('deny');
  }
  expect(policy.evaluateShellCommand('git.exe clean -fd', '.', 'cmd.exe').action).toBe('ask');
  expect(policy.evaluateShellCommand('git status --fixture')).toMatchObject({ action: 'ask', reviewOnly: true });
  expect(policy.evaluateShellCommand('fixture', '.', 'fish').action).toBe('ask');
  expect(policy.evaluateShellCommand('sample', '.', 'fish').action).toBe('deny');
});

it('keeps original line breaks for an unsupported session shell', () => {
  vi.spyOn(host, 'getShellConfiguration').mockReturnValue({ executable: 'fish', shell: 'bash', argsPrefix: ['-c'] });
  const line = 'echo hel\\\nlo';
  expect(sessionCommand(line)).toBe(line);
});

it('shows each review cue after folding quotes and continuations', () => {
  for (const [input, word] of [['u"ser"add', 'useradd'], ['us\\\neradd', 'useradd'], ['chown', 'chown'],
    ...'lessons approve discard accept restore decline compare remove-item'.split(' ').map(word => [word, word])]) {
    expect(reviewWarning(input!)).toContain(word);
  }
});
