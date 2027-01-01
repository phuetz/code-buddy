import { analyzeShellCommand } from '../../src/security/command-analysis.js';
import { explainDeclarativePermissionFromPermissions as explain } from '../../src/security/declarative-rules.js';
import { resolveSessionDirectory } from '../../src/tools/bash/directory-boundary.js';
import { homedir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { parseShellCommand } from '../../src/security/bash-parser.js';
import { checkUserDenyRules, resetDenyGuardCache } from '../../src/security/bash-allowlist/deny-guard.js';
import { ExecPolicy } from '../../src/sandbox/execpolicy.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';

it.skipIf(process.platform === 'win32')('compares seeded literal arguments and decisions in a temporary project', async () => {
  const cwd = makeTmpDir('cb-analysis-');
  const folder = join(cwd, 'app', 'private');
  mkdirSync(join(folder, 'nested'), { recursive: true });
  symlinkSync(join(folder, 'nested'), join(cwd, 'app', 'alias'));
  const sandbox = new SandboxManager({ blockedPaths: [folder] });
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  policy.addPrefixRule({ prefix: ['GIT.exe', 'status'], action: 'deny', enabled: true });
  let seed = 0x25cb;
  function pick(...words: string[]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return words[Math.floor(seed / 2 ** 32 * words.length)]!;
  }
  try {
    const misses = { files: 0, paths: 0, rules: 0 };
    for (let i = 0; i < 96; i++) {
      const prefix = pick('', 'LANG=C ', 'X=1 Y=2 ') + pick('', 'env -u LANG ', 'command ', 'env A=1 ');
      const dir = pick('cd app && ', 'env -C app ', 'env --chdir app ');
      const wrap = pick('', 'sh', 'bash');
      const line = (probe: string) => prefix + (wrap ? wrap + " -c '" + dir + probe + "'" : dir + probe);
      const flag = pick('-0f', '-if', '-nif', '-f ');
      const name = pick('private', 'alias/..', '"private"', 'pri\\vate');
      const words = flag + name + '/fixture';
      if (i % 4 === 0) {
        // BSD env only accepts -C. Keep --chdir in the parser and policy corpus.
        const probe = line('printf "%s|" ' + words);
        const actual = execFileSync('bash', ['--noprofile', '--norc', '-c',
          process.platform === 'darwin' ? probe.replace('env --chdir ', 'env -C ') : probe], { cwd, encoding: 'utf8' });
        const parsed = parseShellCommand(line('rg ' + words), { shell: 'bash' });
        expect(parsed.commands.find(c => c.command === 'rg')?.args).toEqual(actual.split('|').slice(0, -1));
      }
      const result = validateCommand(line('rg ' + flag + pick('auth.json', '".git-credentials"', 'id_\\rsa')), 'bash', { cwd });
      if (result.valid || result.unknown) misses.files++;
      if (sandbox.checkRestrictions(line('rg ' + words), cwd).valid) misses.paths++;
      if (policy.evaluateShellCommand(line('git ' + pick('-C . ', '--no-pager ', '') + pick('status', 'st\\atus', '"status"')), cwd).action !== 'deny') misses.rules++;
    }
    expect(misses).toEqual({ files: 0, paths: 0, rules: 0 });
  } finally { removeTmpDir(cwd); }
}, 30000);

it('checks directory-scoped rules and paths in each command', () => {
  const cwd = makeTmpDir('cb-dir-');
  const app = join(cwd, 'app');
  const denied = join(app, 'private');
  try {
    vi.stubEnv('CODEBUDDY_HOME', cwd);
    writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [
      { pattern: denied, type: 'prefix', decision: 'deny', enabled: true, cwd: app },
    ] }));
    resetDenyGuardCache();
    for (const text of ['env --chdir=app cat private/file', 'git -C app diff private/file', 'env -C app cat private/file', 'sh -c "cd app && cat private/file"',
      'cd app && cat <private/file', 'tar -C app -tf private/file', 'buddy -d app private/file']) {
      expect(checkUserDenyRules(text, cwd).denied, text).toBe(true);
    }
    expect(checkUserDenyRules('cat private/file', cwd).denied).toBe(false);
  } finally { vi.unstubAllEnvs(); resetDenyGuardCache(); removeTmpDir(cwd); }
});

it('uses actual operands for restricted decisions, including uncertain input', async () => {
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  policy.addRule({ name: 'fixture', pattern: '^git$', isRegex: true, action: 'deny', priority: 1, enabled: true,
    constraints: { allowedArgs: ['^status'] } });
  policy.addPrefixRule({ prefix: ['git', '-C'], action: 'allow', enabled: true });
  for (const input of ['git -C . status', '{ git st\\atus; }', 'git --no-pager status']) {
    expect(policy.evaluateShellCommand(input).action, input).toBe('deny');
  }
  for (const input of ['{ git log; }', 'git log', 'git']) expect(policy.evaluateShellCommand(input).action).not.toBe('deny');
  policy.addPrefixRule({ prefix: ['GIT.exe', 'log', '--stat'], action: 'deny', enabled: true });
  expect(policy.evaluateShellCommand('git -C . log --stat').action).toBe('deny');
  policy.addRule({ name: 'sample', pattern: 'SAMPLE.exe', isRegex: false, action: 'deny', priority: 1, enabled: true });
  expect(policy.evaluateShellCommand('{ s\\ample; }').action).toBe('deny');
  for (const input of ['{ echo auth\\.json; }', 'echo auth.json', 'FILE=auth.json echo fixture', '{ echo {auth.json,example}; }', 'sort ~/.codebuddy/devices.json']) {
    expect(validateCommand(input, 'bash').reason).toMatch(/credential|protected/);
  }
});

it('distinguishes system paths and verb-specific flags', () => {
  for (const text of ['git clone -u fixture source', 'git clone -qu fixture source', './ls', './sh -c "date"', '/tmp/git status']) {
    expect(validateCommand(text, 'bash'), text).toMatchObject({ valid: false, unknown: true });
  }
  for (const text of ['git status -u', 'git push -u origin main', '/usr/bin/ls']) expect(validateCommand(text, 'bash').valid).toBe(true);
});

it.skipIf(process.platform === 'win32')('compares seeded directory alternatives and ordered words with Bash', async () => {
  const cwd = makeTmpDir('cb-alternatives-');
  const app = join(cwd, 'app');
  mkdirSync(app);
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  policy.addPrefixRule({ prefix: ['GIT.exe', 'log', '--stat'], action: 'deny', enabled: true });
  const denied = 'git log --stat';
  const misses = { arguments: 0, cwd: 0, paths: 0, prefix: 0, settings: 0, approval: 0, words: 0 };
  let seed = 0x26cb;
  const pick = (...choices: string[]) => choices[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % choices.length]!;
  try {
    vi.stubEnv('CODEBUDDY_HOME', cwd);
    writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [
      { pattern: denied, type: 'prefix', decision: 'deny', enabled: true },
    ] }));
    resetDenyGuardCache();
    for (let i = 0; i < 48; i++) {
      const prefix = pick('true | cd app && ', 'true || cd app; ', 'false && cd app; ', 'true && cd app; ', 'cd app | true; ');
      const arg = pick("$'item'", '"item"', 'item');
      const [directory, word] = execFileSync('bash', ['--noprofile', '--norc', '-c', prefix + 'pwd -P; printf %s ' + arg],
        { cwd, encoding: 'utf8' }).split('\n');
      const text = prefix + 'cat ' + arg;
      const parsed = analyzeShellCommand(text, cwd, 'bash');
      if (!parsed.commands.some(c => c.name === 'cat' && c.args[0] === word)) misses.arguments++;
      if (!parsed.commands.some(c => c.name === 'cat' && c.cwd === directory)) misses.cwd++;
      if (!parsed.variants.includes(join(directory!, word!))) misses.paths++;
      const git = 'git ' + pick('-C log --no-pager ', '', '-C . ') + pick('log ', "$'log' ") + pick('--oneline ', '-1 ', '--no-pager ') + '--stat';
      if (policy.evaluateShellCommand(git, cwd).action !== 'deny') misses.prefix++;
      if (explain('Bash', { command: git }, { deny: ['Bash(' + denied + '*)'] }, cwd).decision !== 'deny') misses.settings++;
      if (!checkUserDenyRules(git, cwd).denied) misses.approval++;
      if (!validateCommand('cat ' + pick("$'auth.json'", '$"auth.json"'), 'bash', { cwd }).reason?.includes('credential')) misses.words++;
    }
    expect(misses).toEqual({ arguments: 0, cwd: 0, paths: 0, prefix: 0, settings: 0, approval: 0, words: 0 });
  } finally { vi.unstubAllEnvs(); resetDenyGuardCache(); removeTmpDir(cwd); }
}, 30000);

it.skipIf(process.platform === 'win32')('checks both spellings and both outcomes of a working directory', async () => {
  const cwd = makeTmpDir('cb-scope-');
  const actual = join(cwd, 'project space'), alias = join(cwd, 'alias');
  mkdirSync(actual);
  symlinkSync(actual, alias);
  symlinkSync('.env.local', join(cwd, 'note'));
  try {
    for (const dir of [actual, alias]) {
      const policy = new ExecPolicy({ auditLog: false });
      await policy.initialize();
      policy.addPrefixRule({ prefix: ['ls', 'item'], action: 'allow', enabled: true });
      policy.addRule({ name: 'scope', pattern: 'ls', isRegex: false, action: 'deny', priority: 1, enabled: true,
        constraints: { allowedDirs: [dir] } });
      expect(policy.evaluateShellCommand('cd alias && ls item', cwd).action).toBe('deny');
      expect(policy.evaluateShellCommand('ls item', cwd).action).toBe('allow');
    }
    vi.stubEnv('CODEBUDDY_HOME', cwd);
    writeFileSync(join(cwd, 'exec-approvals.json'), JSON.stringify({ patterns: [
      { pattern: 'cat', type: 'prefix', decision: 'deny', enabled: true, cwd: actual },
    ] }));
    resetDenyGuardCache();
    for (const move of ['cd "project space";', 'env --chdir="project space"', 'env -Calias']) {
      expect.soft(checkUserDenyRules('{ ' + move + ' cat item; }', cwd).denied, move).toBe(true);
    }
    vi.unstubAllEnvs();
    resetDenyGuardCache();
    for (const prefix of ['true | cd alias && ', 'true || cd alias; ', 'false && cd alias; ', 'cd alias; ']) {
      expect(validateCommand(prefix + 'cat note', 'bash', { cwd }).reason, prefix).toMatch(/credential/);
    }
    expect(validateCommand('npm test && cd alias && ls', 'bash', { cwd }).valid).toBe(true);
  } finally { vi.unstubAllEnvs(); resetDenyGuardCache(); removeTmpDir(cwd); }
});

it('applies reserved decisions on uncertain words', () => {
  expect.soft(validateCommand('! useradd fixture', 'bash').reason).toMatch(/Blocked/);
  expect(validateCommand('! buddy lessons candidate approve item', 'bash').reason).toMatch(/human review/);
});

it('recognizes update and stash flags only on supported verbs', async () => {
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  expect(policy.evaluateShellCommand('git add -u')).toMatchObject({ action: 'ask', matchedRule: { id: 'builtin-git-boundary' } });
  expect(policy.evaluateShellCommand('git stash -u').action).toBe('sandbox');
  for (const text of ['git add -u', 'git stash -u']) expect.soft(validateCommand(text, 'bash').valid, text).toBe(true);
});

it('distinguishes file output from input and descriptor duplication', async () => {
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  for (const text of ['git status 2>&1', 'cat < README.md']) expect.soft(policy.evaluateShellCommand(text).action, text).toBe('allow');
  expect(policy.evaluateShellCommand('git status > report').action).toBe('sandbox');
});

it.skipIf(process.platform === 'win32')('resolves an omitted directory against the session home', () => {
  const cwd = makeTmpDir('cb-home-');
  try { expect(resolveSessionDirectory('cd', cwd, cwd)).toEqual({ target: realpathSync(homedir()), inside: false }); }
  finally { removeTmpDir(cwd); }
});

it('takes the position of the verb from option analysis', async () => {
  const policy = new ExecPolicy({ auditLog: false });
  await policy.initialize();
  policy.addRule({ name: 'arguments', pattern: 'git', isRegex: false, action: 'deny', priority: 1, enabled: true,
    constraints: { allowedArgs: ['^log --stat$'] } });
  expect(policy.evaluateShellCommand('git -C log --no-pager log --stat').action).toBe('deny');
  expect(policy.evaluateShellCommand('git -C log --no-pager log').action).not.toBe('deny');
});

it('checks directory constraints on words from an incomplete command', async () => {
  const cwd = makeTmpDir('cb-incomplete-');
  try {
    const policy = new ExecPolicy({ auditLog: false });
    await policy.initialize();
    policy.addRule({ name: 'folder', pattern: 'ls', isRegex: false, action: 'deny', priority: 1, enabled: true,
      constraints: { allowedDirs: [join(cwd, 'app')], deniedDirs: [join(cwd, 'app', 'public')] } });
    expect(policy.evaluateShellCommand('{ env -Capp ls; }', cwd).action).toBe('deny');
    expect(policy.evaluateShellCommand('cd app/public && ls', cwd).action).not.toBe('deny');
  } finally { removeTmpDir(cwd); }
});

it('keeps possible paths for each branch without changing the order of rule words', async () => {
  const cwd = makeTmpDir('cb-options-');
  try {
    const blocked = new SandboxManager({ blockedPaths: [join(cwd, 'private')] });
    const nested = new SandboxManager({ blockedPaths: [join(cwd, 'app', 'private')] });
    for (const prefix of ['true | cd app && ', 'true || cd app; ', 'false && cd app; ', 'cd app | true; ',
      'true || cd app && ', 'true && cd app && ']) {
      for (const guard of [blocked, nested]) expect.soft(guard.checkRestrictions(prefix + 'cat private/item', cwd).valid, prefix).toBe(false);
    }
    const policy = new ExecPolicy({ auditLog: false });
    await policy.initialize();
    policy.addPrefixRule({ prefix: ['git', 'log', '--stat'], action: 'deny', enabled: true });
    expect(policy.evaluateShellCommand('git --stat log', cwd).action).not.toBe('deny');
    expect(policy.evaluateShellCommand('npm test && cd app && ls', cwd).action).not.toBe('ask');
  } finally { removeTmpDir(cwd); }
});
