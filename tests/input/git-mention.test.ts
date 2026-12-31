/** "@git log|diff|blame" with a real Git: no shell, options from a list, files of the project only. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processMentions } from '../../src/input/context-mentions.js';
import { gitMentionArgs } from '../../src/input/git-mention.js';
import { trackedSecretShellRefusal } from '../../src/security/tracked-secret-shell.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const posix = process.platform !== 'win32';
let top: string;
let root: string;
let before: string;

const git = (...args: string[]): string => execFileSync('git',
  ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8' });
const mention = async (text: string): Promise<string> =>
  (await processMentions(text, { projectRoot: root })).contextBlocks.map(block => block.content).join('\n');

beforeEach(() => {
  vi.stubEnv('LC_ALL', 'C'); // the messages of Git, in English
  top = fs.realpathSync(makeTmpDir('git-mention-'));
  root = path.join(top, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(top, 'outside.txt'), 'OUTSIDE-MARKER\n');
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'first\n');
  fs.writeFileSync(path.join(root, 'gone.ts'), 'gone\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first commit');
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'second\n');
  fs.rmSync(path.join(root, 'gone.ts'));
  git('add', '-A');
  git('commit', '-q', '-m', 'second commit');
  before = process.cwd();
  process.chdir(root);
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(before);
  removeTmpDir(top);
});

const files = (): string[] => [...fs.readdirSync(top), ...fs.readdirSync(root), ...fs.readdirSync(path.join(root, 'src'))].sort();

describe('what @git refuses', () => {
  it.each([
    '@git log --output=../written.txt',
    '@git log --output ../written.txt',
    '@git log --outpu=../written.txt',
    '@git diff HEAD~1 --output=../written.txt',
    '@git diff HEAD~1 --output=written.txt',
    '@git log "--output=../written.txt"',
    '@git log > ../written.txt',
    '@git log >> written.txt',
    '@git diff HEAD~1 >../written.txt',
    '@git blame src/a.ts > ../written.txt',
    'Please look at @git log --output=../written.txt',
  ])('writes no file: %s', async text => {
    const seen = files();
    const content = await mention(text);
    expect(files()).toEqual(seen);
    expect(content).toContain('Error resolving');
  });

  it.each([
    '@git diff --no-index ../outside.txt src/a.ts',
    '@git diff ../outside.txt src/a.ts',
    '@git diff -- ../outside.txt src/a.ts',
    '@git diff TOP/outside.txt src/a.ts',
    '@git diff TOP/outside.txt --',
    '@git diff src/../../outside.txt src/a.ts',
    '@git blame --contents ../outside.txt src/a.ts',
    '@git blame --contents=../outside.txt src/a.ts',
    '@git blame -S ../outside.txt src/a.ts',
    '@git blame --ignore-revs-file=../outside.txt src/a.ts',
    '@git log -O../outside.txt -p',
    '@git log < ../outside.txt',
  ])('reads no file outside the project: %s', async text => {
    const content = await mention(text.replace('TOP', top.replaceAll('\\', '/')));
    expect(content).not.toContain('OUTSIDE-MARKER');
    expect(content).toContain('Error resolving');
  });

  it.runIf(posix)('follows no link which leaves the project', async () => {
    fs.symlinkSync(top, path.join(root, 'link'));
    for (const text of ['@git diff link/outside.txt src/a.ts', '@git diff --no-index link/outside.txt src/a.ts', '@git blame link/outside.txt']) {
      const content = await mention(text);
      expect(content).not.toContain('OUTSIDE-MARKER');
      expect(content).toContain('Error resolving');
    }
  });

  it.runIf(posix)('starts no program for a signature', async () => {
    const program = path.join(top, 'gpg.sh');
    fs.writeFileSync(program, `#!/bin/sh\necho ran > "${top}/ran"\n`, { mode: 0o755 });
    git('config', 'gpg.program', program);
    // A signed commit, made by hand.
    const raw = git('cat-file', 'commit', 'HEAD').replace(/^(committer .*)$/m, '$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----');
    const signed = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: root, input: raw, encoding: 'utf8' }).trim();
    git('update-ref', 'HEAD', signed);
    git('config', 'pretty.mine', '%G?');
    for (const text of ['@git log --format=%G?', '@git log --pretty=format:%-GS', '@git log "--format=% GK"', '@git log --format=mine', '@git log --show-signature']) {
      expect(await mention(text)).toContain('Error resolving');
      expect(fs.existsSync(path.join(top, 'ran')), text).toBe(false);
    }
  });

  it('never gives the text to a shell', async () => {
    const seen = files();
    for (const text of ['@git log $(touch made)', '@git log `touch made`', '@git log --oneline; touch made', '@git log --oneline & touch made',
      '@git blame src/a.ts\rtouch made', '@git log --format=$HOME']) await mention(text);
    expect(files()).toEqual(seen);
    fs.writeFileSync(path.join(root, 'b$(touch made).ts'), 'odd\n');
    git('add', '.');
    git('commit', '-q', '-m', 'odd name');
    expect(await mention('@git blame "b$(touch made).ts"')).toContain('odd');
    expect(fs.existsSync(path.join(root, 'made'))).toBe(false);
  });

  it.each([
    ['log', '-S "" -- --output=../written.txt'],
    ['log', "-S '' -- --output=../written.txt"],
    ['log', '-n "" -- --output=../written.txt'],
    ['log', '-S "" -- --show-signature'],
    ['log', '-S "" -- -O../outside.txt'],
    ['log', '--since "" -- -p'],
    ['log', '-S ""'],
    ['diff', '-G "" -- --output=../written.txt'],
    ['diff', '-S "" -- --ext-diff --textconv'],
    ['blame', '-L "" -- --contents=../outside.txt src/a.ts'],
  ])('refuses an empty value, which would be a bare option: %s %s', async (subcommand, text) => {
    expect(() => gitMentionArgs(subcommand, text, root)).toThrow('needs a value');
    const seen = files();
    expect(await mention(`@git ${subcommand} ${text}`)).toContain('Error resolving');
    expect(files()).toEqual(seen);
  });

  it('gives Git no path which it could read as an option or as magic', () => {
    expect(gitMentionArgs('log', '-- --output=x ./:(top)gone.ts', root).slice(-3)).toEqual(['--', './--output=x', './:(top)gone.ts']);
  });

  it('refuses a path of the repository above the project', async () => {
    const repository = root;
    root = path.join(repository, 'src');
    try {
      for (const text of ["@git log -p -- ':(top)gone.ts'", '@git log -p -- :/gone.ts', "@git log -p -- ':!a.ts'", '@git log -p -- ../gone.ts']) {
        const content = await mention(text);
        expect(content).toContain('Error resolving');
        expect(content).not.toContain('+gone');
      }
    } finally {
      root = repository;
    }
  });

  it.runIf(posix)('never starts a git of the project, nor gives the keys to Git', async () => {
    const record = (name: string): string => `#!/bin/sh\necho "$FIXTURE_API_KEY $GIT_CONFIG_COUNT" >> "${top}/${name}"\n`;
    fs.mkdirSync(path.join(root, 'tools'));
    fs.writeFileSync(path.join(root, 'tools', 'git'), record('ran'), { mode: 0o755 });
    fs.symlinkSync(path.join(root, 'tools'), path.join(top, 'tools'));
    // A Git outside the project, which records what it receives.
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.mkdirSync(path.join(top, 'outer'));
    fs.writeFileSync(path.join(top, 'outer', 'git'), record('seen') + `exec "${real}" "$@"\n`, { mode: 0o755 });
    vi.stubEnv('FIXTURE_API_KEY', 'fixture-marker');
    const PATH = process.env.PATH;
    for (const folder of ['project/tools', 'tools']) {
      vi.stubEnv('PATH', [path.join(top, folder), path.join(top, 'outer'), PATH].join(path.delimiter));
      for (const text of ['@git log', '@git diff HEAD~1', '@git blame src/a.ts']) expect(await mention(text)).not.toContain('Error resolving');
      expect(await trackedSecretShellRefusal(root)).toBeUndefined();
    }
    expect(fs.existsSync(path.join(top, 'ran'))).toBe(false);
    expect(fs.readFileSync(path.join(top, 'seen'), 'utf8')).not.toContain('fixture-marker');
  });

  it('ignores GIT_* of the parent process', async () => {
    vi.stubEnv('GIT_DIR', path.join(top, 'elsewhere'));
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.abbrev');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'wrong');
    expect(await mention('@git log --oneline')).toContain('second commit');
  });

  it.runIf(posix)('starts no program of the repository configuration', async () => {
    const program = path.join(top, 'program.sh');
    fs.writeFileSync(program, `#!/bin/sh\necho ran > "${top}/ran"\ncat\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.ts filter=x diff=x\n');
    for (const key of ['filter.x.clean', 'filter.x.process', 'diff.x.textconv', 'diff.x.command', 'gpg.program']) git('config', key, program);
    git('config', 'log.showSignature', 'true');
    git('config', 'format.pretty', '%G? %s');
    const raw = git('cat-file', 'commit', 'HEAD').replace(/^(committer .*)$/m, '$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----');
    git('update-ref', 'HEAD', execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: root, input: raw, encoding: 'utf8' }).trim());
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'third\n');
    for (const text of ['@git log', '@git log -1', '@git log -p', '@git diff', '@git blame src/a.ts']) {
      expect(await mention(text)).not.toContain('Error resolving');
      expect(fs.existsSync(path.join(top, 'ran')), text).toBe(false);
    }
  });

  it('refuses a project which is not a Git work tree', async () => {
    const plain = path.join(top, 'plain');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'a.ts'), 'inside\n');
    fs.mkdirSync(path.join(top, 'other'));
    fs.writeFileSync(path.join(top, 'other', 'x.txt'), 'OUTSIDE-MARKER\n');
    fs.symlinkSync(path.join(top, 'other'), path.join(plain, 'link'), 'junction');
    root = plain;
    for (const text of ['@git diff link/x.txt a.ts --', '@git diff TOP/outside.txt a.ts --', '@git diff TOP/outside.txt -- a.ts', '@git log']) {
      const content = await mention(text.replace('TOP', top.replaceAll('\\', '/')));
      expect(content).toContain('Error resolving');
      expect(content).not.toContain('OUTSIDE-MARKER');
    }
  });

  it('refuses a repository which tracks a credential, as the git tool does', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
    git('add', '-f', '.env');
    git('commit', '-q', '-m', 'credential');
    expect(await mention('@git log -p')).toContain('TRACKED_SECRET');
  });

  it('names the refused option and the accepted ones', async () => {
    const content = await mention('@git log --output=x');
    expect(content).toContain('--output');
    expect(content).toContain('--since');
  });
});

describe('what @git still accepts', () => {
  it.each([
    ['@git log', 'second commit'],
    ['@git log --since=1week', 'second commit'],
    ['@git log --since="1 week ago" --oneline', 'second commit'],
    ['@git log --since yesterday -n 1 --stat', 'second commit'],
    ['@git log -1 --format="%h %s"', 'second commit'],
    ['@git log --pretty=fuller -2', 'Commit:'],
    ['@git log --author=Ada --grep "first commit"', 'first commit'],
    ['@git log HEAD~1..HEAD --oneline src/a.ts', 'second commit'],
    ['@git log --oneline src/*.ts', 'second commit'],
    ['@git log --oneline -- gone.ts', 'first commit'],
    ['@git log -p -U0 src', '+second'],
    ['@git diff HEAD~1..HEAD', '+second'],
    ['@git diff HEAD~3..HEAD', 'bad revision'],
    ['@git diff -U 0 --diff-filter M HEAD~1', '+second'],
    ['@git diff HEAD~1', '+second'],
    ['@git diff HEAD~1 HEAD --stat', 'src/a.ts'],
    ['@git diff HEAD~1 src/a.ts', '-first'],
    ['@git diff --name-only HEAD^{commit}~1 --', 'src/a.ts'],
    ['@git blame src/a.ts', 'second'],
    ['@git blame -L 1,1 -w src/a.ts', 'second'],
    ['@git blame HEAD~1 src/a.ts', 'first'],
    ['@git blame HEAD~1 -- src/a.ts', 'first'],
    ['Look at @git log --oneline @git diff HEAD~1', '+second'],
  ])('%s', async (text, expected) => {
    expect(await mention(text)).toContain(expected);
  });

  it.runIf(posix)('takes the words before "--" as revisions, also with the name of a link', async () => {
    fs.symlinkSync(top, path.join(root, 'docs'));
    git('branch', 'docs');
    expect(await mention('@git log --oneline docs --')).toContain('second commit');
    expect(await mention('@git log --oneline docs')).toContain('Only a path of the project');
  });

  it('shows staged changes and the default diff', async () => {
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'third\n');
    expect(await mention('@git diff')).toContain('+third');
    expect(await mention('@git diff --cached')).not.toContain('+third');
    git('add', '.');
    expect(await mention('@git diff --staged --word-diff')).toContain('third');
  });

  it('asks blame for a file', async () => {
    expect(await mention('@git blame')).toContain('requires a file path');
    expect(await mention('@git blame -w')).toContain('requires a file path');
  });

  it('reads the project of the message, not the current folder', async () => {
    process.chdir(top);
    expect(await mention('@git log --oneline')).toContain('second commit');
  });
});
