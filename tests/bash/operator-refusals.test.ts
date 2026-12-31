/** An operator refusal holds whatever the spelling of the same words. Real Bash judges the directory cases. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecPolicy } from '../../src/sandbox/execpolicy.js';
import { checkUserDenyRules, resetDenyGuardCache } from '../../src/security/bash-allowlist/deny-guard.js';
import { parseShellCommand, tokenizeSimple } from '../../src/security/bash-parser.js';
import { analyzeShellCommand } from '../../src/security/command-analysis.js';
import { checkDeclarativePermission, explainDeclarativePermissionFromPermissions } from '../../src/security/declarative-rules.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

let cwd: string;
beforeEach(() => {
  cwd = makeTmpDir('cb-refusals-');
  for (const dir of ['app', 'private', 'project space']) mkdirSync(join(cwd, dir));
  vi.stubEnv('CODEBUDDY_HOME', cwd);
});
afterEach(() => { vi.unstubAllEnvs(); resetDenyGuardCache(); removeTmpDir(cwd); });

/** The three sources of operator rules. */
async function refusals(rule: string, command: string) {
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  policy.addPrefixRule({ prefix: tokenizeSimple(rule), action: 'deny', enabled: true });
  writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [
    { pattern: rule, type: 'glob', decision: 'deny', enabled: true },
  ] }));
  resetDenyGuardCache();
  return [
    policy.evaluateShellCommand(command, cwd, 'bash').action === 'deny',
    explainDeclarativePermissionFromPermissions('Bash', { command }, { deny: [`Bash(${rule})`] }, cwd,
      analyzeShellCommand(command, cwd, 'bash')).decision === 'deny',
    checkUserDenyRules(command, cwd, analyzeShellCommand(command, cwd, 'bash')).denied,
  ];
}

describe.skipIf(process.platform === 'win32')('operator refusals', () => {
  it.each([
    ['rm -r src', 'rm -rf src'], ['rm -r src', 'rm -vr src'], ['rm -r src', 'rm src -r'], ['rm -rf src', 'rm -f -r src'],
    ['git clean -f', 'git clean -df'],
    ['python3 -m pip', 'python3 -mpip list'], ['python3 -mpip', 'python3 -m pip list'],
    ['git log --grep=item', 'git log --grep item'], ['git log --grep item', 'git log --grep=item'],
    ['rm item.txt', 'rm ./item.txt'], ['rm item.txt', 'cd app && rm ../item.txt'], ['rm app/item.txt', 'cd app && rm item.txt'],
    ['rm ./src/', 'rm src'], ['rm item.txt', '{ rm ./item.txt; }'],
    ['cp -r "project space"', 'cp -rf "project space"'], ['cp "item.txt"', 'cp -f item.txt'], ["cp 'project space'", 'cp -r ./project\\ space'],
    ['tool -oval', 'tool -o val'], ['tool -o val', 'tool -oval'], ['tool --name=val', 'tool --name val'], ['tool --name val', 'tool --name=val'],
    ['cp -r a b', 'cp -r a other b'], ['npm test --watch', 'npm test -- --watch'], ['git checkout -b main', 'git checkout -b main other'],
  ])('keeps the refusal of "%s" on "%s"', async (rule, command) => {
    expect(await refusals(rule, command)).toEqual([true, true, true]);
  });

  it.each([
    ['rm -r src', 'rm -f src'], ['rm -r src', 'rm -r other'], ['git clean --force', 'git clean -n'],
    ['python3 -m pip', 'python3 -m pytest'], ['rm item.txt', 'cat item.txt'],
    ['rg -u', 'rg -trust foo'], ['rg --files-without-match', 'rg --files'], ['npm test --watch-all', 'npm test --watch'],
    ['python3 -m pip', 'python3 -m pytest -k pip'], ['git checkout -b main', 'git checkout -b ma-branche main'],
    ['cp config.prod.json config.json', 'cp config.json config.prod.json'], ['git commit src', 'git commit -m src'], ['git status', 'git log'],
  ])('leaves another command alone: "%s" on "%s"', async (rule, command) => {
    expect(await refusals(rule, command)).toEqual([false, false, false]);
  });

  it('asks about an abbreviated option, which only the program can complete', async () => {
    // No rule guesses the end of the word. The question comes from the validator, whatever the rule says.
    expect(await refusals('git clean --force', 'git clean --forc')).toEqual([false, false, false]);
    expect(await refusals('git clean --force', 'git clean --force')).toEqual([true, true, true]);
    expect(validateCommand('git clean --forc', 'bash', { cwd })).toMatchObject({ valid: false, unknown: true });
  });

  it('covers what the folder of a prefix rule contains', async () => {
    const policy = new ExecPolicy({ auditLog: false });
    await policy.initialize();
    policy.addPrefixRule({ prefix: ['cp', '-r', 'app'], action: 'deny', enabled: true });
    writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [
      { pattern: 'cp -r app', type: 'prefix', decision: 'deny', enabled: true },
    ] }));
    const denied = (command: string) => [policy.evaluateShellCommand(command, cwd, 'bash').action === 'deny',
      checkUserDenyRules(command, cwd, analyzeShellCommand(command, cwd, 'bash')).denied];
    for (const command of ['cp -rf app/file.ts x', 'cp -r ./app/file.ts x', 'cd app && cp -rf file.ts x']) expect(denied(command), command).toEqual([true, true]);
    expect(policy.evaluateArgv(['cp', '-rf', './app/file.ts', 'x'], cwd).action).toBe('deny');
    for (const command of ['cp -rf ./application x', 'cp -f app/file.ts x']) expect(denied(command), command).toEqual([false, false]);
  });

  it('reads a rule from the root of its project, in each of its folders', async () => {
    for (const dir of ['.codebuddy', '.git', 'app/deep']) mkdirSync(join(cwd, dir));
    writeFileSync(join(cwd, '.codebuddy', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(cp app/item.txt *)'] } }));
    const rule = { pattern: 'cp app/item.txt *', type: 'glob', decision: 'deny', enabled: true };
    const policy = new ExecPolicy({ auditLog: false });
    await policy.initialize();
    policy.addPrefixRule({ prefix: ['cp', 'app/item.txt'], action: 'deny', enabled: true });
    for (const bound of [rule, { ...rule, cwd }]) {
      writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [bound] }));
      resetDenyGuardCache();
      const verdicts = (dir: string, command: string) => [
        policy.evaluateShellCommand(command, join(cwd, dir), 'bash').action, policy.evaluateArgv(command.split(' '), join(cwd, dir)).action,
        checkDeclarativePermission('Bash', { command }, join(cwd, dir)),
        checkUserDenyRules(command, join(cwd, dir)).denied ? 'deny' : 'ask'].map(action => action === 'deny');
      for (const [dir, command] of [['.', 'cp app/item.txt x'], ['app', 'cp item.txt x'], ['app/deep', 'cp -f ../item.txt x']] as const) {
        expect(verdicts(dir, command), dir).toEqual([true, true, true, true]);
      }
      expect(verdicts('app/deep', 'cp item.txt x')).toEqual([false, false, false, false]);
    }
  });

  it('compares whole folder names in a rule bound to folders', async () => {
    const policy = new ExecPolicy({ auditLog: false });
    await policy.initialize();
    policy.addRule({ name: 'folder', pattern: 'ls', isRegex: false, action: 'deny', priority: 1, enabled: true,
      constraints: { allowedDirs: [join(cwd, 'app') + '/'], deniedDirs: [join(cwd, 'app', 'public')] } });
    for (const dir of ['app', 'app/public-notes']) {
      expect(policy.evaluateShellCommand('ls', join(cwd, dir)).action, dir).toBe('deny');
    }
    for (const dir of ['app/public', 'application']) {
      expect(policy.evaluateShellCommand('ls', join(cwd, dir)).action, dir).not.toBe('deny');
    }
  });

  it('keeps a quoted folder with a space next to recognized commands', () => {
    writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [
      { pattern: 'cat', type: 'prefix', decision: 'deny', enabled: true, cwd: join(cwd, 'project space') },
    ] }));
    expect(checkUserDenyRules('echo ok; eval \'cd "project space"; cat item\'', cwd).denied).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('an uncertain directory', () => {
  it.each(['cd app && cd - && ', 'cd "$1" && ', 'cd "$UNSET" && ', 'CDPATH=private cd app && ',
    'env CDPATH=private ls && ', 'git -C "$1" status && ', 'npm --prefix "$UNSET" test && ', 'buddy --directory "$1" lessons list && ', 'buddy -d "$1" lessons list && ',
    'HOME=app cat "$HOME/item" && '])('asks, and keeps the first folder under control: %s', prefix => {
    symlinkSync('.env.local', join(cwd, 'note'));
    const plain = validateCommand(prefix + 'ls', 'bash', { cwd });
    expect(plain).toMatchObject({ valid: false, unknown: true });
    expect(validateCommand(prefix + 'cat note', 'bash', { cwd }).reason).toMatch(/credential/);
    const guard = new SandboxManager({ blockedPaths: [join(cwd, 'private')] });
    expect(guard.checkRestrictions(prefix + 'cat private/item', cwd).valid).toBe(false);
  });

  it.each([
    `env DIR=app sh -c 'git -C "$DIR" status'`, `sh -c 'git -C "$1" status' sh app`, 'tar -c -C "$DIR" -f a.tar item',
    `env HOME=app sh -c 'cd "$HOME" && ls'`, `HOME=app sh -c 'cd "$HOME" && ls'`, `HOME=app sh -c 'cd && ls'`,
    `env -u HOME sh -c 'cat "$HOME/item"'`, `env CODEBUDDY_HOME=app sh -c 'cat "$CODEBUDDY_HOME/item"'`,
  ])('asks when the text does not say where the command works: %s', command => {
    expect(validateCommand(command, 'bash', { cwd })).toMatchObject({ valid: false, unknown: true });
  });

  it.each(['cd "$HOME" && ls', 'cd "${HOME}/item" && ls', 'HOME=app npm test', 'rg CDPATH src/', 'git commit -m "document CDPATH"', 'echo HOME= CDPATH=',
    'FOO=1 cd app && ls'])('reads a directory written in full: %s', command => {
    expect(validateCommand(command, 'bash', { cwd })).toEqual({ valid: true });
  });

  it('keeps the first folder under control when an option is unread', () => {
    const guard = new SandboxManager({ blockedPaths: [join(cwd, 'private')] });
    for (const option of ['git -C "$1"', 'git -C "$UNSET/private"', 'git -C private']) {
      expect(guard.checkRestrictions(option + ' diff private/item item', cwd).valid, option).toBe(false);
    }
  });

  it('agrees with Bash on where these moves end', () => {
    const end = (text: string) => execFileSync('bash', ['-c', text + 'pwd'],
      { cwd, encoding: 'utf8', env: { PATH: process.env.PATH } }).trim().split('\n').at(-1);
    for (const text of ['cd app && cd - && ', 'cd "$1" && ', 'cd "$UNSET" && ']) expect(end(text), text).toBe(cwd);
  });
});

it('reads a discarded output as no write, and a write in a nested shell as a write', () => {
  const parse = (text: string) => parseShellCommand(text, { shell: 'bash' });
  for (const text of ['ls 2>/dev/null', 'ls >/dev/null 2>&1', '(ls 2>/dev/null)', "sh -c 'ls 2>/dev/null'"]) {
    expect(parse(text).writes, text).toBe(false);
  }
  for (const text of ['ls >item', "sh -c 'ls >item'", "ls && bash -c 'ls >>item'"]) {
    expect(parse(text), text).toMatchObject({ writes: true, unsafeForAllow: true });
  }
});
