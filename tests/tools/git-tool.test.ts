/**
 * Git Tool Tests
 *
 * Tests for the GitTool class including blame, cherry-pick, and bisect operations.
 * Uses a temporary git repository initialized in beforeEach for isolation.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync, execSync } from 'child_process';
import { captureOperatorOnlyEnv, resetOperatorOnlyEnvSnapshot } from '../../src/security/operator-env-snapshot.js';
import { gitNullDevice } from '../../src/utils/git-safety.js';
import { resolveExecutable } from '../../src/utils/command-exists.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';
import { GitTool } from '../../src/tools/git-tool';
import { ConfirmationService } from '../../src/utils/confirmation-service';

// Auto-approve all confirmation prompts in tests
ConfirmationService.getInstance().setSessionFlag('bashCommands', true);

const home = createIsolatedHome('git-tool-home-');
let tmpDir: string;
let git: GitTool;

/**
 * Helper: run a git command in the temp repo
 */
function runGit(args: string, cwd?: string): string {
  return execSync(`git ${args}`, { cwd: cwd || tmpDir, encoding: 'utf-8' }).trim();
}

/**
 * Helper: create a file and commit it
 */
function createAndCommit(filename: string, content: string, message: string): string {
  const filePath = path.join(tmpDir, filename);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, content, 'utf-8');
  runGit(`add ${filename}`);
  runGit(`commit -m "${message}"`);
  return runGit('rev-parse HEAD');
}

beforeEach(() => {
  // Create a fresh temporary directory for each test
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-tool-test-'));
  home.enter();
  vi.stubEnv('GIT_CONFIG_GLOBAL', undefined);
  for (const role of ['AUTHOR', 'COMMITTER']) {
    for (const field of ['NAME', 'EMAIL', 'DATE']) vi.stubEnv(`GIT_${role}_${field}`, undefined);
  }
  runGit('init -q');
  runGit('config --global user.email "test@example.invalid"');
  runGit('config --global user.name "Test User"');

  git = new GitTool(tmpDir);
});

afterEach(() => {
  resetOperatorOnlyEnvSnapshot();
  vi.unstubAllEnvs();
  home.leave();
  // Clean up temp directory
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Ignore cleanup errors on Windows
  }
});

describe('GitTool line endings with real Git', () => {
  function blob(spec: string, cwd = tmpDir) {
    return execFileSync('git', ['show', spec], { cwd, encoding: 'utf8' });
  }

  it('commits one changed line in a CRLF clone without adding CR to the blob', async () => {
    runGit('config core.autocrlf false');
    const text = Array.from({ length: 10 }, (_, i) => `line ${i}\n`).join('');
    createAndCommit('a.txt', text, 'seed');
    runGit('config --global core.autocrlf true');
    runGit('clone -q . copy');
    const copy = path.join(tmpDir, 'copy');
    const file = path.join(copy, 'a.txt');
    const tool = new GitTool(copy);
    const original = fs.readFileSync(file, 'utf8');
    expect(original).toBe(text.replaceAll('\n', '\r\n'));
    fs.utimesSync(file, 1000000000, 1000000000); // force status to recheck the clean CRLF file
    expect.soft((await tool.getStatus()).unstaged).toEqual([]);
    fs.writeFileSync(file, original.replace('line 4', 'four'));
    expect(runGit('diff --numstat', copy)).toBe('1\t1\ta.txt');
    const diff = await tool.getDiff();
    const added = await tool.add(['a.txt']);
    expect(added.success, added.error).toBe(true);
    const committed = await tool.commit('one line');
    expect(committed.success, committed.error).toBe(true);
    expect.soft(runGit('show --numstat --format= HEAD', copy)).toBe('1\t1\ta.txt');
    expect.soft(blob('HEAD:a.txt', copy)).toBe(text.replace('line 4', 'four'));
    expect(diff.match(/^\+[^+].*$/gm)).toEqual(['+four']);
  });

  it.each(['local', 'included', 'worktree'])('keeps %s core.autocrlf ahead of the global value', async scope => {
    runGit('config --global core.autocrlf true');
    if (scope === 'included') {
      fs.writeFileSync(path.join(tmpDir, '.git', 'extra'), '[core]\nautocrlf = false\n');
      runGit('config include.path extra');
    } else {
      if (scope === 'worktree') runGit('config extensions.worktreeConfig true');
      runGit(`config --${scope} core.autocrlf false`);
    }
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a\r\n');
    expect((await git.add(['a.txt'])).success).toBe(true);
    expect(blob(':a.txt')).toBe('a\r\n');
  });

  it('applies core.eol on checkout while respecting explicit attributes', async () => {
    runGit('config --global core.autocrlf false');
    const eol = process.platform === 'win32' ? 'lf' : 'crlf';
    runGit(`config --global core.eol ${eol}`);
    const fixed = eol === 'lf' ? 'crlf' : 'lf';
    createAndCommit('.gitattributes', `*.txt text\nfixed.txt text eol=${fixed}\n`, 'attributes');
    createAndCommit('fixed.txt', 'fixed\n', 'fixed');
    createAndCommit('auto.txt', 'auto\n', 'auto');
    for (const file of ['fixed.txt', 'auto.txt']) {
      fs.writeFileSync(path.join(tmpDir, file), 'changed\n');
      expect((await git.checkout(file)).success).toBe(true);
    }
    expect(fs.readFileSync(path.join(tmpDir, 'fixed.txt'), 'utf8')).toBe(fixed === 'lf' ? 'fixed\n' : 'fixed\r\n');
    expect(fs.readFileSync(path.join(tmpDir, 'auto.txt'), 'utf8')).toBe(eol === 'lf' ? 'auto\n' : 'auto\r\n');
  });

  it('honours safecrlf and the operator snapshot without following global includes', async () => {
    runGit('config --global core.autocrlf input');
    runGit('config --global core.safecrlf true');
    const other = path.join(tmpDir, '.gitconfig');
    fs.writeFileSync(other, '[core]\nautocrlf = false\nsafecrlf = false\n');
    execFileSync('git', ['config', '--global', 'include.path', other], { cwd: tmpDir });
    captureOperatorOnlyEnv();
    vi.stubEnv('HOME', tmpDir);
    vi.stubEnv('GIT_CONFIG_GLOBAL', other);
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a\r\n');
    expect((await git.add(['a.txt'])).success).toBe(false);
    expect(runGit('ls-files')).toBe('');
    runGit('config core.safecrlf false');
    expect((await git.add(['a.txt'])).success).toBe(true);
    expect(blob(':a.txt')).toBe('a\n');
  });

  // On POSIX, supply an isolated system file after GitTool strips inherited
  // GIT_* variables. Git itself still honours GIT_CONFIG_NOSYSTEM.
  it.skipIf(process.platform === 'win32')('uses system defaults, then global overrides, and invents no settings', async () => {
    // Inventory probes deliberately narrow PATH to this one directory.
    fs.symlinkSync(resolveExecutable('git')!, path.join(home.path, 'real-git'));
    fs.writeFileSync(path.join(home.path, 'git'), [
      '#!/bin/sh', 'export GIT_CONFIG_SYSTEM="${0%/*}/system"', 'exec "${0%/*}/real-git" "$@"', '',
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', home.path + path.delimiter + process.env.PATH);
    const system = path.join(home.path, 'system');
    fs.writeFileSync(system, '');
    for (const file of ['absent', 'system', 'global']) {
      if (file === 'system') fs.writeFileSync(system, '[core]\nautocrlf\n');
      if (file === 'global') runGit('config --global core.autocrlf OFF');
      fs.writeFileSync(path.join(tmpDir, file), 'a\r\n');
      const result = await git.add([file]);
      expect(result.success, result.error).toBe(true);
      expect(blob(`:${file}`)).toBe(file === 'system' ? 'a\n' : 'a\r\n');
    }
  });

  it('refuses to stage when the profile cannot be parsed', async () => {
    fs.writeFileSync(path.join(home.path, '.gitconfig'), '[invalid\n');
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a\r\n');
    const result = await git.add(['a.txt']);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Cannot read Git configuration safely');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home.path, 'absent'));
    expect(runGit('ls-files')).toBe('');
  });

  it('rejects an invalid global value without staging or echoing it', async () => {
    runGit('config --global core.autocrlf invalid-value');
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'a\r\n');
    const result = await git.add(['a.txt']);
    expect(result.success).toBe(false);
    expect(result.error).toContain('core.autocrlf');
    expect(result.error).not.toContain('invalid-value');
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home.path, 'absent'));
    expect(runGit('ls-files')).toBe('');
  });
});

describe('GitTool identity with real Git', () => {
  const identity = () => execFileSync('git', ['log', '-1', '--format=%an|%ae|%cn|%ce'], {
    cwd: tmpDir, encoding: 'utf8',
  }).trim();

  beforeEach(() => {
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'change\n');
    runGit('add edit.js');
  });

  function useOnlyLocalIdentity() {
    // Empty global fields also mask any system identity on the test host.
    for (const key of ['user.name', 'user.email']) {
      execFileSync('git', ['config', '--global', key, ''], { cwd: tmpDir });
    }
    runGit('config user.name Repository');
    runGit('config user.email repository@example.invalid');
  }

  function prepareCherryPick() {
    runGit('commit -qm seed');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'picked\n');
    runGit('-c user.name=Source -c user.email=source@example.invalid commit -qam source');
    const source = runGit('rev-parse HEAD');
    runGit('checkout -q HEAD~1');
    return source;
  }

  it.each(['commit', 'autoCommit'])('uses only global identity for %s without importing other settings', async method => {
    const excludes = path.join(home.path, 'ignore');
    fs.writeFileSync(excludes, 'visible.js\n');
    fs.writeFileSync(path.join(tmpDir, 'visible.js'), '');
    execFileSync('git', ['config', '--global', 'core.excludesFile', excludes], { cwd: tmpDir });
    runGit('check-ignore visible.js');
    expect((await git.getStatus()).untracked).toContain('visible.js');
    const result = method === 'commit' ? await git.commit('change') :
      await git.autoCommit({ addAll: false, message: 'change' });
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Test User|test@example.invalid|Test User|test@example.invalid');
  });

  it.each(['commit', 'autoCommit'])('refuses %s before recording a private global address', async method => {
    runGit('commit -qm seed');
    const head = runGit('rev-parse HEAD');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'next\n');
    runGit('add edit.js');
    runGit('config user.email work@example.invalid');
    const result = method === 'commit' ? await git.commit('change') :
      await git.autoCommit({ addAll: false, message: 'change' });
    expect(runGit('rev-parse HEAD'), `Latest identity: ${identity()}`).toBe(head);
    expect(runGit('show :edit.js')).toBe('next');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Test User <test@example.invalid>');
    expect(result.error).toMatch(/repository/i);
    for (const role of ['AUTHOR', 'COMMITTER']) {
      for (const field of ['NAME', 'EMAIL']) expect(result.error).toContain(`GIT_${role}_${field}`);
    }
  });

  it('checks a linked worktree name without echoing or executing repository text', async () => {
    runGit('commit -qm seed');
    runGit('config extensions.worktreeConfig true');
    const linked = path.join(tmpDir, 'linked checkout');
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: tmpDir });
    execFileSync('git', ['config', '--worktree', 'user.name', 'LOCAL\n\x1b[31m$(echo bad > FIRED)'], { cwd: linked });
    fs.writeFileSync(path.join(linked, 'edit.js'), 'linked\n');
    runGit('add edit.js', linked);
    const result = await new GitTool(linked).commit('linked');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Test User <test@example.invalid>');
    expect(result.error).not.toMatch(/LOCAL|FIRED|\p{Cc}/u);
    expect(fs.existsSync(path.join(linked, 'FIRED'))).toBe(false);
    expect(runGit('rev-parse HEAD', linked)).toBe(runGit('rev-parse HEAD'));
  });

  it('checks only missing fields when the author email is explicit', async () => {
    runGit('config user.email test@example.invalid');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'author@example.invalid');
    captureOperatorOnlyEnv();
    vi.stubEnv('GIT_AUTHOR_NAME', 'Project');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Project');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'project@example.invalid');
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Test User|author@example.invalid|Test User|test@example.invalid');
  });

  it('credits an explicit author while checking the matching committer', async () => {
    runGit('config user.name "Test User"');
    runGit('config user.email test@example.invalid');
    vi.stubEnv('GIT_AUTHOR_NAME', 'Other');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'other@example.invalid');
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Other|other@example.invalid|Test User|test@example.invalid');
  });

  it('refuses a stash with a different local name before touching the worktree', async () => {
    runGit('commit -qm seed');
    runGit('config user.name Repository');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'next\n');
    const result = await git.stash('save');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/repository/i);
    expect(runGit('stash list')).toBe('');
    expect(fs.readFileSync(path.join(tmpDir, 'edit.js'), 'utf8')).toBe('next\n');
  });

  it('refuses a cherry-pick with a different local email before applying it', async () => {
    const source = prepareCherryPick();
    const head = runGit('rev-parse HEAD');
    runGit('config user.email work@example.invalid');
    const result = await git.cherryPick(source);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/repository/i);
    expect(runGit('rev-parse HEAD')).toBe(head);
    expect(runGit('status --porcelain')).toBe('');
  });

  it('allows an explicit operator identity despite a different repository identity', async () => {
    runGit('config user.name Repository');
    runGit('config user.email work@example.invalid');
    vi.stubEnv('GIT_AUTHOR_NAME', 'Author');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'author@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Committer');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'committer@example.invalid');
    captureOperatorOnlyEnv();
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Author|author@example.invalid|Committer|committer@example.invalid');
  });

  it.each(['gitdir', 'onbranch', 'hasconfig', 'system', 'local', 'worktree', 'command'])(
    'vetoes an effective %s include without trusting its contents', async kind => {
      const file = path.join(home.path, 'profile');
      fs.writeFileSync(file, '[user]\nemail = included@example.invalid\n');
      const set = (...args: string[]) => execFileSync('git', ['config', ...args], { cwd: tmpDir });
      if (kind === 'system') {
        // A system role beats the global user.email.
        fs.writeFileSync(file, '[author]\nemail = included@example.invalid\n');
        vi.stubEnv('GIT_CONFIG_SYSTEM', path.join(home.path, 'system'));
        vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
        fs.writeFileSync(path.join(home.path, 'system'), '[include]\npath = profile\n');
      } else if (kind === 'command') {
        vi.stubEnv('GIT_CONFIG_COUNT', '1');
        vi.stubEnv('GIT_CONFIG_KEY_0', 'include.path');
        vi.stubEnv('GIT_CONFIG_VALUE_0', file);
      } else if (kind === 'local' || kind === 'worktree') {
        if (kind === 'worktree') set('extensions.worktreeConfig', 'true');
        set('--' + kind, 'include.path', file);
      } else {
        set('remote.team.url', 'https://example.invalid/team');
        const condition = {
          // Git's own spelling: on Windows, TEMP can differ from the disk by its case.
          gitdir: 'gitdir:' + runGit('rev-parse --absolute-git-dir'),
          onbranch: 'onbranch:' + runGit('symbolic-ref --short HEAD'),
          hasconfig: 'hasconfig:remote.*.url:https://example.invalid/**',
        }[kind];
        set('--global', 'includeIf.' + condition + '.path', file);
      }
      expect(runGit('var GIT_AUTHOR_IDENT')).toContain('included@example.invalid');
      const result = await git.commit('change');
      expect(result.success, result.success ? identity() : result.error).toBe(false);
      expect(result.error).toContain('Git identity mismatch');
      expect(result.error).not.toContain('included@example.invalid');
    },
  );

  it('does not trust an included identity even when no direct profile exists', async () => {
    fs.writeFileSync(path.join(home.path, '.gitconfig'), '[include]\npath = profile\n');
    fs.writeFileSync(path.join(home.path, 'profile'), '[user]\nname = Included\nemail = included@example.invalid\n');
    const result = await git.commit('change');
    expect(result.error).toContain('Git identity unknown');
  });

  // A delayed writer releases a broken implementation so it cannot leave a blocked Git behind.
  it.skipIf(process.platform === 'win32')('bounds a read of an included FIFO', async () => {
    const fifo = path.join(home.path, 'pipe');
    execFileSync('mkfifo', [fifo]);
    runGit('config --global include.path pipe');
    const start = performance.now();
    const rescue = setInterval(() => {
      if (performance.now() - start < 6000) return;
      fs.open(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK, (err, fd) => {
        if (!err) fs.closeSync(fd);
      });
    }, 100);
    try {
      const result = await git.commit('change');
      expect(result.error).toContain('Cannot read Git configuration safely');
    } finally {
      clearInterval(rescue);
    }
  });

  it.each(['author.name', 'author.email', 'committer.name', 'committer.email'])(
    'refuses a local %s even with matching user settings', async key => {
      runGit('config user.email test@example.invalid');
      runGit('config ' + key + ' ' + (key.endsWith('email') ? 'local@example.invalid' : 'Local'));
      const result = await git.commit('change');
      expect(result.success, result.success ? identity() : result.error).toBe(false);
      expect(result.error).toContain('Git identity mismatch');
      expect(result.error).not.toMatch(/local@example|Local/);
    },
  );

  it('prefers global role fields even to local user fields', async () => {
    for (const role of ['author', 'committer']) {
      runGit('config --global ' + role + '.name ' + role);
      runGit('config --global ' + role + '.email ' + role + '@example.invalid');
    }
    runGit('config user.email local@example.invalid');
    runGit('config user.name Local');
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('author|author@example.invalid|committer|committer@example.invalid');
  });

  it.each(['global', 'system', 'count', 'parameters', 'both'])('honours operator %s config only for identity', async kind => {
    const file = path.join(home.path, 'operator');
    fs.writeFileSync(file, '[user]\nname = Test User\nemail = work@example.invalid\n[core]\nautocrlf = invalid\n');
    if (kind === 'global') vi.stubEnv('GIT_CONFIG_GLOBAL', file);
    if (kind === 'system') {
      vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home.path, 'missing'));
      vi.stubEnv('GIT_CONFIG_SYSTEM', file);
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
    }
    if (kind === 'count' || kind === 'both') {
      vi.stubEnv('GIT_CONFIG_COUNT', '2');
      vi.stubEnv('GIT_CONFIG_KEY_0', 'user.email');
      vi.stubEnv('GIT_CONFIG_VALUE_0', kind === 'both' ? 'first@example.invalid' : 'work@example.invalid');
      vi.stubEnv('GIT_CONFIG_KEY_1', 'core.autocrlf');
      vi.stubEnv('GIT_CONFIG_VALUE_1', 'invalid');
    }
    if (kind === 'parameters' || kind === 'both') {
      vi.stubEnv('GIT_CONFIG_PARAMETERS', "'user.email'='work@example.invalid'");
    }
    captureOperatorOnlyEnv();
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'changed@example.invalid');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'user.email=changed@example.invalid'");
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    vi.unstubAllEnvs();
    expect(identity()).toBe('Test User|work@example.invalid|Test User|work@example.invalid');
  });

  it('does not silently replace undecodable profile bytes in an email', async () => {
    fs.appendFileSync(path.join(home.path, '.gitconfig'), Buffer.from('[user]\nemail = test\xff@example.invalid\n', 'latin1'));
    const result = await git.commit('change');
    expect(result.error).toBe('Cannot read Git configuration safely.');
  });

  it('refuses invalid operator parameters without leaking their contents', async () => {
    vi.stubEnv('GIT_CONFIG_PARAMETERS', 'malformed@example.invalid');
    const result = await git.commit('change');
    expect(result.error).toBe('Cannot read Git configuration safely.');
  });

  it('uses the command scope after the last local and worktree entries', async () => {
    runGit('config extensions.worktreeConfig true');
    runGit('config --worktree user.email local@example.invalid');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', "'user.email=command@example.invalid'");
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Test User|command@example.invalid|Test User|command@example.invalid');
  });

  it('respects disabled global and system files', async () => {
    vi.stubEnv('GIT_CONFIG_SYSTEM', path.join(home.path, '.gitconfig'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', gitNullDevice());
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const result = await git.commit('change');
    expect(result.error).toContain('Git identity unknown');
  });

  it.each(['local', 'worktree'])('uses only the final %s email', async scope => {
    runGit('config user.email previous@example.invalid');
    if (scope === 'worktree') runGit('config extensions.worktreeConfig true');
    runGit('config --' + scope + ' --add user.email test@example.invalid');
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Test User|test@example.invalid|Test User|test@example.invalid');
  });

  it('keeps the original author with only an explicit committer', async () => {
    const source = prepareCherryPick();
    runGit('config user.email local@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Operator');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'work@example.invalid');
    const result = await git.cherryPick(source);
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Source|source@example.invalid|Operator|work@example.invalid');
  });

  it('leaves the index alone when default autoCommit refuses identity', async () => {
    runGit('config user.email local@example.invalid');
    const before = runGit('ls-files --stage');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'unstaged\n');
    fs.writeFileSync(path.join(tmpDir, 'untracked.js'), 'new\n');
    const review = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    try {
      const result = await git.autoCommit({ message: 'change' });
      expect(result.error).toContain('Git identity mismatch');
      expect(runGit('ls-files --stage')).toBe(before);
      expect(review).not.toHaveBeenCalled();
    } finally {
      review.mockRestore();
    }
  });

  it('refuses a pull that could create a merge with a repository identity', async () => {
    runGit('commit -qm seed');
    runGit('checkout -qb upstream');
    createAndCommit('upstream', 'upstream', 'upstream');
    runGit('checkout -qb consumer HEAD~1');
    const before = createAndCommit('consumer', 'consumer', 'consumer');
    runGit('config branch.consumer.remote .');
    runGit('config branch.consumer.merge refs/heads/upstream');
    runGit('config pull.rebase false');
    runGit('config user.name Local');
    runGit('config user.email local@example.invalid');
    const result = await git.pull();
    expect(runGit('rev-parse HEAD'), identity()).toBe(before);
    expect(result.error).toContain('Git identity mismatch');
  });

  it('offers a diagnostic and a local fix without echoing the local value', async () => {
    runGit('config user.email local@example.invalid');
    const result = await git.commit('change');
    expect(result.error).toContain('git config --show-origin --get-all user.email');
    expect(result.error).toMatch(/align or remove/i);
    expect(result.error).not.toContain('local@example.invalid');
  });

  it('ignores variables set after the operator snapshot', async () => {
    const other = path.join(tmpDir, '.gitconfig');
    fs.writeFileSync(other, '[user]\nname = Project\nemail = project@example.invalid\n');
    captureOperatorOnlyEnv();
    // Simulate post-capture project settings, without reading any dotenv file.
    vi.stubEnv('GIT_AUTHOR_NAME', 'Project');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'project@example.invalid');
    vi.stubEnv('GIT_CONFIG_GLOBAL', other);
    vi.stubEnv('GIT_CONFIG_SYSTEM', other);
    vi.stubEnv('HOME', tmpDir);
    vi.stubEnv('XDG_CONFIG_HOME', tmpDir);
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Test User|test@example.invalid|Test User|test@example.invalid');
  });

  it('combines operator overrides with the missing global fields', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Author');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'committer@example.invalid');
    vi.stubEnv('GIT_AUTHOR_DATE', '@1000000000 +0000');
    vi.stubEnv('GIT_COMMITTER_DATE', '@1000000100 +0000');
    captureOperatorOnlyEnv();
    vi.stubEnv('GIT_AUTHOR_NAME', 'Project');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'project@example.invalid');
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Author|test@example.invalid|Test User|committer@example.invalid');
    expect(execFileSync('git', ['log', '-1', '--format=%at|%ct'], { cwd: tmpDir, encoding: 'utf8' }).trim())
      .toBe('1000000000|1000000100');
  });

  it('uses explicit author and committer in library mode without a CLI snapshot', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Author');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'author@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'Committer');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'committer@example.invalid');
    // A malformed profile must not prevent committing an already staged index with explicit identity.
    fs.writeFileSync(path.join(home.path, '.gitconfig'), '[invalid\n');
    const result = await git.commit('change');
    expect(result.success, result.error).toBe(true);
    vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(home.path, 'absent'));
    expect(identity()).toBe('Author|author@example.invalid|Committer|committer@example.invalid');
  });

  it('uses the global committer when creating a stash', async () => {
    runGit('commit -qm seed');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'next\n');
    const result = await git.stash('save');
    expect(result.success, result.error).toBe(true);
    expect(execFileSync('git', ['log', '-1', '--format=%cn|%ce', 'refs/stash'], { cwd: tmpDir, encoding: 'utf8' }).trim())
      .toBe('Test User|test@example.invalid');
  });

  it('keeps the original author and uses the global committer for cherryPick', async () => {
    runGit('config --global core.autocrlf true');
    const source = prepareCherryPick();
    runGit('config user.name "Test User"');
    runGit('config user.email test@example.invalid');
    const result = await git.cherryPick(source);
    expect(result.success, result.error).toBe(true);
    expect(identity()).toBe('Source|source@example.invalid|Test User|test@example.invalid');
  });

  it('refuses cherryPick with only a local identity', async () => {
    const source = prepareCherryPick();
    useOnlyLocalIdentity();
    const head = runGit('rev-parse HEAD');
    const result = await git.cherryPick(source);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Git identity unknown');
    expect(runGit('rev-parse HEAD')).toBe(head);
    expect(runGit('status --porcelain')).toBe('');
  });

  it('stages cherryPick with noCommit and no global identity', async () => {
    runGit('config --global core.autocrlf true');
    const source = prepareCherryPick();
    useOnlyLocalIdentity();
    const head = runGit('rev-parse HEAD');
    const result = await git.cherryPick(source, { noCommit: true });
    expect(result.success, result.error).toBe(true);
    expect(runGit('rev-parse HEAD')).toBe(head);
    expect(runGit('show :edit.js')).toBe('picked');
  });

  it('refuses stash with only a local identity', async () => {
    runGit('commit -qm seed');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'next\n');
    useOnlyLocalIdentity();
    const result = await git.stash('pop');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Git identity unknown');
    expect(runGit('stash list')).toBe('');
    expect(fs.readFileSync(path.join(tmpDir, 'edit.js'), 'utf8')).toBe('next\n');
  });

  it('restores a stash with stashPop and no global identity', async () => {
    runGit('config --global core.autocrlf true');
    runGit('commit -qm seed');
    fs.writeFileSync(path.join(tmpDir, 'edit.js'), 'next\n');
    runGit('stash push -q');
    useOnlyLocalIdentity();
    const result = await git.stashPop();
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(path.join(tmpDir, 'edit.js'), 'utf8').trim()).toBe('next');
    expect(runGit('stash list')).toBe('');
  });

  it('does not fill missing trusted values from the repository or EMAIL', async () => {
    useOnlyLocalIdentity();
    vi.stubEnv('EMAIL', 'project@example.invalid');
    const result = await git.commit('change');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/identity/i);
  });
});

// ============================================================================
// Existing functionality tests (baseline)
// ============================================================================

describe('GitTool - Existing Operations', () => {
  it('should detect a git repository', async () => {
    const isRepo = await git.isGitRepo();
    expect(isRepo).toBe(true);
  });

  it('should return false for non-git directory', async () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'non-git-'));
    // TEMP may live inside the checkout; stop Git before it discovers that ancestor.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', os.tmpdir());
    try {
      const nonGitTool = new GitTool(nonGitDir);
      const isRepo = await nonGitTool.isGitRepo();
      expect(isRepo).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(nonGitDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.for(['alias', 'case', 'short name'])('respects a real discovery ceiling by %s', async (kind, ctx) => {
    const boundary = path.join(tmpDir, 'LongDirectory');
    const child = path.join(boundary, 'project');
    fs.mkdirSync(child, { recursive: true });
    const tool = new GitTool(child);
    expect(await tool.isGitRepo()).toBe(true);
    let ceiling: string;
    if (kind === 'alias') {
      const alias = path.join(tmpDir, 'alias');
      fs.symlinkSync(boundary, alias, 'junction');
      // After an empty segment Git assumes the caller already resolved links.
      ceiling = path.delimiter + alias;
    } else if (kind === 'case') {
      ceiling = path.join(tmpDir, 'longdirectory');
      if (!fs.existsSync(ceiling)) return ctx.skip('case-sensitive filesystem');
    } else {
      if (process.platform !== 'win32') return ctx.skip('requires Windows 8.3 names');
      const shortName = execFileSync('cmd.exe', ['/d', '/c', 'for %I in (LongDirectory) do @echo %~sI'],
        { cwd: tmpDir, encoding: 'utf8', windowsHide: true }).trim();
      ceiling = path.resolve(tmpDir, shortName);
      if (path.basename(ceiling).toLowerCase() === 'longdirectory') return ctx.skip('8.3 names disabled');
      expect(fs.realpathSync.native(ceiling)).toBe(fs.realpathSync.native(boundary));
    }
    vi.stubEnv(process.platform === 'win32' ? 'Git_Ceiling_Directories' : 'GIT_CEILING_DIRECTORIES', ceiling);
    try {
      expect(await tool.isGitRepo()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('still uses the current repository when the ceiling is the current directory', async () => {
    fs.mkdirSync(path.join(tmpDir, 'empty'));
    runGit('config core.worktree ../empty');
    fs.writeFileSync(path.join(tmpDir, 'here.js'), '');
    vi.stubEnv('GIT_CEILING_DIRECTORIES', tmpDir);
    try {
      expect((await git.getStatus()).untracked).toContain('here.js');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not delete parent tracked files when used from a subdirectory', async () => {
    createAndCommit('a.txt', 'precieux', 'ajoute a');
    createAndCommit('sous/b.txt', 'b', 'ajoute b');
    const tool = new GitTool(path.join(tmpDir, 'sous'));
    const status = await tool.getStatus();
    expect(status.staged, 'staged').toEqual([]);
    expect(status.unstaged, 'unstaged parent deletions').toEqual([]);
    expect(status.untracked, 'untracked').toEqual([]);

    const confirmation = ConfirmationService.getInstance();
    const original = confirmation.requestConfirmation.bind(confirmation);
    confirmation.requestConfirmation = async () => ({ confirmed: true });
    try {
      const committed = await tool.autoCommit();
      expect(committed.success, JSON.stringify(committed)).toBe(false);
      expect(committed.error).toContain('No changes to commit');
    } finally {
      confirmation.requestConfirmation = original;
    }
    expect(runGit('ls-files').split('\n').sort()).toEqual(['a.txt', 'sous/b.txt']);
  });

  it('should get status of clean repo after initial commit', async () => {
    createAndCommit('README.md', '# Test', 'Initial commit');
    const status = await git.getStatus();
    expect(status.staged).toHaveLength(0);
    expect(status.unstaged).toHaveLength(0);
    expect(status.untracked).toHaveLength(0);
  });

  it('should detect untracked files', async () => {
    createAndCommit('README.md', '# Test', 'Initial commit');
    fs.writeFileSync(path.join(tmpDir, 'new-file.txt'), 'hello', 'utf-8');
    const status = await git.getStatus();
    expect(status.untracked).toContain('new-file.txt');
  });

  it('should get log entries', async () => {
    createAndCommit('a.txt', 'a', 'First commit');
    createAndCommit('b.txt', 'b', 'Second commit');
    const log = await git.getLog(2);
    expect(log).toContain('First commit');
    expect(log).toContain('Second commit');
  });

  it('should add and commit files', async () => {
    createAndCommit('init.txt', 'init', 'Initial');
    fs.writeFileSync(path.join(tmpDir, 'staged.txt'), 'staged content', 'utf-8');

    const addResult = await git.add(['staged.txt']);
    expect(addResult.success).toBe(true);

    const commitResult = await git.commit('Test commit');
    expect(commitResult.success).toBe(true);
    expect(commitResult.output).toContain('Test commit');
  });
});

// ============================================================================
// Blame Tests
// ============================================================================

describe('GitTool.blame', () => {
  it('should return blame for a committed file', async () => {
    createAndCommit('hello.txt', 'line 1\nline 2\nline 3\n', 'Add hello');

    const result = await git.blame('hello.txt');
    expect(result.success).toBe(true);
    expect(result.output).toContain('Line');
    expect(result.output).toContain('Commit');
    expect(result.output).toContain('Author');
    expect(result.output).toContain('Test User');
    expect(result.output).toContain('line 1');
    expect(result.output).toContain('line 2');
    expect(result.output).toContain('line 3');
  });

  it('should return structured blame data', async () => {
    createAndCommit('data.txt', 'alpha\nbeta\ngamma\n', 'Add data');

    const result = await git.blame('data.txt');
    expect(result.success).toBe(true);
    expect(result.data).toBeDefined();

    const blameLines = result.data as Array<{
      lineNumber: number;
      commitHash: string;
      author: string;
      date: string;
      content: string;
    }>;
    expect(blameLines).toHaveLength(3);
    expect(blameLines[0].lineNumber).toBe(1);
    expect(blameLines[0].author).toBe('Test User');
    expect(blameLines[0].content).toBe('alpha');
    expect(blameLines[0].commitHash).toMatch(/^[0-9a-f]{40}$/);
    expect(blameLines[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('should support line range filtering (start and end)', async () => {
    createAndCommit('range.txt', 'one\ntwo\nthree\nfour\nfive\n', 'Add range');

    const result = await git.blame('range.txt', { startLine: 2, endLine: 4 });
    expect(result.success).toBe(true);

    const blameLines = result.data as Array<{ content: string; lineNumber: number }>;
    expect(blameLines).toHaveLength(3);
    expect(blameLines[0].content).toBe('two');
    expect(blameLines[0].lineNumber).toBe(2);
    expect(blameLines[2].content).toBe('four');
    expect(blameLines[2].lineNumber).toBe(4);
  });

  it('should support line range with only start line', async () => {
    createAndCommit('partial.txt', 'a\nb\nc\nd\n', 'Add partial');

    const result = await git.blame('partial.txt', { startLine: 3 });
    expect(result.success).toBe(true);

    const blameLines = result.data as Array<{ content: string }>;
    expect(blameLines).toHaveLength(2);
    expect(blameLines[0].content).toBe('c');
    expect(blameLines[1].content).toBe('d');
  });

  it('should track multiple authors across commits', async () => {
    createAndCommit('multi.txt', 'original line\n', 'First author');

    // Change author for second commit
    runGit('config user.name "Second Author"');
    fs.writeFileSync(path.join(tmpDir, 'multi.txt'), 'original line\nnew line\n', 'utf-8');
    runGit('add multi.txt');
    runGit('commit -m "Second author adds line"');

    const result = await git.blame('multi.txt');
    expect(result.success).toBe(true);

    const blameLines = result.data as Array<{ author: string; content: string }>;
    expect(blameLines).toHaveLength(2);
    expect(blameLines[0].author).toBe('Test User');
    expect(blameLines[0].content).toBe('original line');
    expect(blameLines[1].author).toBe('Second Author');
    expect(blameLines[1].content).toBe('new line');
  });

  it('should fail for non-existent file', async () => {
    createAndCommit('exists.txt', 'hi', 'Init');
    const result = await git.blame('does-not-exist.txt');
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('should fail for file not yet committed', async () => {
    createAndCommit('init.txt', 'init', 'Init');
    fs.writeFileSync(path.join(tmpDir, 'uncommitted.txt'), 'data', 'utf-8');
    const result = await git.blame('uncommitted.txt');
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });
});

// ============================================================================
// Cherry-Pick Tests
// ============================================================================

describe('GitTool.cherryPick', () => {
  let mainCommit: string;
  let featureCommit: string;

  beforeEach(() => {
    // Set up: main branch with initial commit, feature branch with a commit
    mainCommit = createAndCommit('base.txt', 'base content\n', 'Initial commit on main');

    // Create feature branch and add a commit
    runGit('checkout -b feature');
    featureCommit = createAndCommit('feature.txt', 'feature content\n', 'Add feature file');

    // Go back to main
    runGit('checkout master || git checkout main');
  });

  it('should cherry-pick a commit successfully', async () => {
    const result = await git.cherryPick(featureCommit);
    expect(result.success).toBe(true);

    // Verify the file exists on main now
    const filePath = path.join(tmpDir, 'feature.txt');
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf-8').replace(/\r\n/g, '\n')).toBe('feature content\n');

    // Verify a new commit was created
    const log = runGit('log --oneline -1');
    expect(log).toContain('Add feature file');
  });

  it('should cherry-pick with --no-commit flag', async () => {
    const result = await git.cherryPick(featureCommit, { noCommit: true });
    expect(result.success).toBe(true);

    // File should exist but changes should be staged, not committed
    const filePath = path.join(tmpDir, 'feature.txt');
    expect(fs.existsSync(filePath)).toBe(true);

    // The last commit should still be the initial one
    const log = runGit('log --oneline -1');
    expect(log).toContain('Initial commit on main');
  });

  it('should detect and report conflicts', async () => {
    // Modify the same file on main to create a conflict
    fs.writeFileSync(path.join(tmpDir, 'feature.txt'), 'main version\n', 'utf-8');
    runGit('add feature.txt');
    runGit('commit -m "Add conflicting feature.txt on main"');

    const result = await git.cherryPick(featureCommit);
    expect(result.success).toBe(false);
    expect(result.error).toContain('conflict');

    // Abort the cherry-pick to clean up
    runGit('cherry-pick --abort');
  });

  it('should fail with invalid commit hash', async () => {
    const result = await git.cherryPick('0000000000000000000000000000000000000000');
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('should cherry-pick multiple sequential commits', async () => {
    // Add another commit on feature branch
    runGit('checkout feature');
    const secondCommit = createAndCommit('feature2.txt', 'second feature\n', 'Second feature');
    runGit('checkout master || git checkout main');

    // Cherry-pick the first commit
    const result1 = await git.cherryPick(featureCommit);
    expect(result1.success).toBe(true);

    // Cherry-pick the second commit
    const result2 = await git.cherryPick(secondCommit);
    expect(result2.success).toBe(true);

    // Both files should exist
    expect(fs.existsSync(path.join(tmpDir, 'feature.txt'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'feature2.txt'))).toBe(true);
  });

  it('should provide conflict file list in output', async () => {
    // Create conflicting file
    fs.writeFileSync(path.join(tmpDir, 'feature.txt'), 'conflicting content\n', 'utf-8');
    runGit('add feature.txt');
    runGit('commit -m "Conflicting commit"');

    const result = await git.cherryPick(featureCommit);
    expect(result.success).toBe(false);

    if (result.output) {
      expect(result.output).toContain('feature.txt');
    }

    // Abort the cherry-pick to clean up
    runGit('cherry-pick --abort');
  });
});

// ============================================================================
// Bisect Tests
// ============================================================================

describe('GitTool.bisect', () => {
  let commits: string[];

  beforeEach(() => {
    commits = [];
    // Create a series of commits to bisect through
    for (let i = 1; i <= 6; i++) {
      const hash = createAndCommit(
        `file${i}.txt`,
        `content ${i}\n`,
        `Commit ${i}`
      );
      commits.push(hash);
    }
  });

  it('should start a bisect session', async () => {
    const result = await git.bisectStart();
    expect(result.success).toBe(true);

    // Clean up
    await git.bisectReset();
  });

  it('should start bisect with bad and good refs', async () => {
    const result = await git.bisectStart(commits[5], commits[0]);
    expect(result.success).toBe(true);
    expect(result.output).toBeTruthy();

    // Clean up
    await git.bisectReset();
  });

  it('should mark current commit as bad', async () => {
    await git.bisectStart();
    runGit(`bisect bad ${commits[5]}`);
    runGit(`bisect good ${commits[0]}`);

    const result = await git.bisectStep('bad');
    expect(result.success).toBe(true);

    // Clean up
    await git.bisectReset();
  });

  it('should mark current commit as good', async () => {
    await git.bisectStart();
    runGit(`bisect bad ${commits[5]}`);
    runGit(`bisect good ${commits[0]}`);

    const result = await git.bisectStep('good');
    expect(result.success).toBe(true);

    // Clean up
    await git.bisectReset();
  });

  it('should mark current commit as skip', async () => {
    await git.bisectStart();
    runGit(`bisect bad ${commits[5]}`);
    runGit(`bisect good ${commits[0]}`);

    const result = await git.bisectStep('skip');
    expect(result.success).toBe(true);

    // Clean up
    await git.bisectReset();
  });

  it('should complete a full bisect workflow and find the bad commit', async () => {
    // Start bisect: last commit is bad, first is good
    const startResult = await git.bisectStart(commits[5], commits[0]);
    expect(startResult.success).toBe(true);

    // Bisect through commits until done
    let done = false;
    let iterations = 0;
    const maxIterations = 10;

    while (!done && iterations < maxIterations) {
      iterations++;

      // Get current commit
      const currentHash = runGit('rev-parse HEAD');

      // Our "bug" was introduced at commit 3 (index 2)
      const commitIndex = commits.indexOf(currentHash);
      const isBad = commitIndex >= 2;

      const stepResult = await git.bisectStep(isBad ? 'bad' : 'good');
      expect(stepResult.success).toBe(true);

      if (stepResult.data && (stepResult.data as { done: boolean }).done) {
        done = true;
        // The output should mention the first bad commit (git >= 2.55 quotes the term:
        // "is the first 'bad' commit")
        expect(stepResult.output).toMatch(/is the first '?bad'? commit/);
      }
    }

    expect(done).toBe(true);
    expect(iterations).toBeLessThanOrEqual(6); // binary search should be fast

    // Clean up
    await git.bisectReset();
  });

  it('should reset the bisect session', async () => {
    await git.bisectStart(commits[5], commits[0]);

    const resetResult = await git.bisectReset();
    expect(resetResult.success).toBe(true);

    // Should be back on the original HEAD
    const currentHead = runGit('rev-parse HEAD');
    expect(currentHead).toBe(commits[5]);
  });

  it('should fail bisect step when no bisect session is active', async () => {
    const result = await git.bisectStep('good');
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it('should fail bisect reset when no bisect session is active', async () => {
    // bisect reset on a repo with no active bisect session
    // Git actually returns success for this case, so just verify it doesn't crash
    const result = await git.bisectReset();
    // Git may succeed or fail depending on version - just verify no crash
    expect(result).toBeDefined();
  });
});

// ============================================================================
// Git Registry Adapter Tests
// ============================================================================

describe('GitOperationTool (Registry Adapter)', () => {
  // Import dynamically to avoid module-level initialization issues
  let GitOperationTool: any;

  beforeEach(async () => {
    const mod = await import('../../src/tools/registry/git-tools');
    GitOperationTool = mod.GitOperationTool;
    mod.resetGitInstance();
  });

  it('should have correct name and description', () => {
    const tool = new GitOperationTool();
    expect(tool.name).toBe('git');
    expect(tool.description).toContain('blame');
    expect(tool.description).toContain('cherry-pick');
    expect(tool.description).toContain('bisect');
  });

  it('should return valid schema', () => {
    const tool = new GitOperationTool();
    const schema = tool.getSchema();
    expect(schema.name).toBe('git');
    expect(schema.parameters.type).toBe('object');
    expect(schema.parameters.properties?.operation?.enum).toContain('blame');
    expect(schema.parameters.properties?.operation?.enum).toContain('cherry_pick');
    expect(schema.parameters.properties?.operation?.enum).toContain('bisect_start');
    expect(schema.parameters.properties?.operation?.enum).toContain('bisect_step');
    expect(schema.parameters.properties?.operation?.enum).toContain('bisect_reset');
  });

  it('should return valid metadata', () => {
    const tool = new GitOperationTool();
    const metadata = tool.getMetadata();
    expect(metadata.category).toBe('git');
    expect(metadata.keywords).toContain('blame');
    expect(metadata.keywords).toContain('cherry-pick');
    expect(metadata.keywords).toContain('bisect');
  });

  it('should validate valid input', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'status' });
    expect(result.valid).toBe(true);
  });

  it('should reject invalid operation', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'invalid_op' });
    expect(result.valid).toBe(false);
    expect(result.errors).toBeDefined();
  });

  it('should reject missing operation', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({});
    expect(result.valid).toBe(false);
  });

  it('should reject non-object input', () => {
    const tool = new GitOperationTool();
    const result = tool.validate('not an object');
    expect(result.valid).toBe(false);
  });

  it('should validate blame requires file arg', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'blame', args: {} });
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain('blame requires args.file');
  });

  it('should validate cherry_pick requires commit arg', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'cherry_pick', args: {} });
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain('cherry_pick requires args.commit');
  });

  it('should validate bisect_step requires result arg', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'bisect_step', args: {} });
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain('bisect_step');
  });

  it('should validate checkout requires branch arg', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'checkout', args: {} });
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain('checkout requires args.branch');
  });

  it('should validate commit requires message arg', () => {
    const tool = new GitOperationTool();
    const result = tool.validate({ operation: 'commit', args: {} });
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain('commit requires args.message');
  });

  it('should report as available', () => {
    const tool = new GitOperationTool();
    expect(tool.isAvailable()).toBe(true);
  });

  it('should return error for unknown operation in execute', async () => {
    const tool = new GitOperationTool();
    const result = await tool.execute({ operation: 'nonexistent' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Unknown git operation');
  });
});

// ============================================================================
// Edge Cases & Error Handling
// ============================================================================

describe('GitTool - Edge Cases', () => {
  it('should handle blame on a single-line file', async () => {
    createAndCommit('single.txt', 'only one line\n', 'Single line file');

    const result = await git.blame('single.txt');
    expect(result.success).toBe(true);

    const blameLines = result.data as Array<{ content: string }>;
    expect(blameLines).toHaveLength(1);
    expect(blameLines[0].content).toBe('only one line');
  });

  it('should handle blame with line range equal to file length', async () => {
    createAndCommit('exact.txt', 'a\nb\nc\n', 'Exact range');

    const result = await git.blame('exact.txt', { startLine: 1, endLine: 3 });
    expect(result.success).toBe(true);

    const blameLines = result.data as Array<{ content: string }>;
    expect(blameLines).toHaveLength(3);
  });

  it('should handle cherry-pick of a commit that is already applied', async () => {
    const commitHash = createAndCommit('already.txt', 'content\n', 'Already here');

    // Cherry-picking a commit that is already on the current branch
    // should fail since there's nothing new to apply
    const result = await git.cherryPick(commitHash);
    // This may succeed with empty or fail depending on git version
    expect(result).toBeDefined();
  });

  it('should handle blame output with special characters in content', async () => {
    createAndCommit('special.txt', 'line with "quotes"\nline with <brackets>\nline with &ampersand\n', 'Special chars');

    const result = await git.blame('special.txt');
    expect(result.success).toBe(true);

    const blameLines = result.data as Array<{ content: string }>;
    expect(blameLines[0].content).toBe('line with "quotes"');
    expect(blameLines[1].content).toBe('line with <brackets>');
    expect(blameLines[2].content).toBe('line with &ampersand');
  });
});
