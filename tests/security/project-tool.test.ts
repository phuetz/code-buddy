/** The engines which run a tool on a file: no shell, a file of the project, never an option. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleFix } from '../../src/commands/handlers/extra-handlers.js';
import { FileSuggestionProvider } from '../../src/config/advanced-config.js';
import { AutoLintManager } from '../../src/testing/auto-lint.js';
import { AutoTestManager } from '../../src/testing/auto-test.js';
import { projectToolCommand } from '../../src/security/project-tool.js';
import { createLintRunner } from '../../src/tools/lint-runner.js';
import { TestGeneratorTool } from '../../src/tools/test-generator.js';
import { TestRunnerBridge } from '../../cowork/src/main/testing/test-runner-bridge.js';
import { MarkdownConvertTool } from '../../src/tools/markdown-convert.js';
import { resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

vi.mock('../../cowork/src/main/utils/core-loader.js', () => ({ loadCoreModule: async () => null }));
vi.mock('../../cowork/src/main/utils/logger.js', () => ({ log: vi.fn(), logWarn: vi.fn() }));

const cwd = process.cwd();
const posix = process.platform !== 'win32';
let top: string;
let dir: string;
beforeEach(() => {
  top = fs.realpathSync(makeTmpDir('project-tool-'));
  dir = path.join(top, 'project');
  fs.mkdirSync(dir);
  process.chdir(dir);
  fs.writeFileSync('package.json', JSON.stringify({ devDependencies: { eslint: '9', jest: '30' } }));
  install('eslint');
  install('jest');
  execFileSync('git', ['init', '-q'], { env: { PATH: process.env.PATH, HOME: top } });
  fs.writeFileSync('.gitignore', 'node_modules\nlaunched.json\npackage.json\n.gitignore\n');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(cwd);
  resetWorkspaceIsolation();
  removeTmpDir(top);
});

/** A tool which records what it receives, also reachable by npx. */
function install(name: string, root = dir): void {
  const home = path.join(root, 'node_modules', name);
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ name, version: '1.0.0', bin: { [name]: 'bin/cli.js' } }));
  fs.writeFileSync(path.join(home, 'bin/cli.js'),
    "#!/usr/bin/env node\nrequire('fs').writeFileSync('launched.json', JSON.stringify(process.argv.slice(2)));console.log('[]')", { mode: 0o755 });
  if (!posix) return;
  fs.mkdirSync(path.join(root, 'node_modules/.bin'), { recursive: true });
  fs.symlinkSync('../' + name + '/bin/cli.js', path.join(root, 'node_modules/.bin', name));
}

const launched = (): string[] | undefined =>
  fs.existsSync('launched.json') ? JSON.parse(fs.readFileSync('launched.json', 'utf8')) as string[] : undefined;

const eslint = { name: 'eslint' as const, command: 'eslint', available: true, filePatterns: ['*.js', '*.ts'], detectedVia: '' };
const engines: [string, (file: string) => Promise<unknown>][] = [
  ['AutoLintManager', file => new AutoLintManager(dir).lintFile(file, true)],
  ['AutoTestManager', file => new AutoTestManager(dir).runTestFiles([file])],
  ['TestGeneratorTool', file => new TestGeneratorTool(dir).runTestsForFile(file)],
  ['/fix', () => handleFix([])],
  ['LintRunner', file => createLintRunner().fix(eslint, [file])],
  ['TestRunnerBridge', file => {
    const bridge = new TestRunnerBridge();
    bridge.setWorkspace(dir);
    return bridge.run([file]);
  }],
];

describe.each(engines)('%s', (engine, run) => {
  it.each(['a b.test.ts', 'a$(touch marker).test.ts', 'a`touch marker`.test.ts', 'a&touch marker&.test.ts', '--config=evil.js', '-c.ts', '[id].test.ts'])(
    'gives the tool one absolute path: %s', async file => {
      fs.writeFileSync(file, '');
      await run(file);
      expect(fs.existsSync('marker')).toBe(false);
      expect(launched()?.at(-1)).toBe(path.join(dir, file));
    }, 60_000);

  it('starts nothing for a file outside the project, a folder or a protected file', async () => {
    fs.writeFileSync('../outside.ts', '');
    fs.mkdirSync('dir.ts');
    fs.writeFileSync('.git/a.js', '');
    if (posix) fs.symlinkSync('../outside.ts', 'link.ts');
    // The lint runner also accepts a folder: a person can type /lint run src.
    if (engine === 'LintRunner') fs.rmdirSync('dir.ts');
    for (const file of ['../outside.ts', path.join(top, 'outside.ts'), 'dir.ts', '.git/a.js', 'absent.ts', ...(posix ? ['link.ts'] : [])]) {
      const result = JSON.stringify(await run(file));
      expect(launched(), file).toBeUndefined();
      if (engine !== '/fix') expect(result, file).toMatch(/file of the project|ENOENT/);
    }
  }, 120_000);

  it('never runs a tool installed outside the project', async () => {
    fs.writeFileSync('a.test.ts', '');
    fs.renameSync('node_modules', '../node_modules');
    if (posix) fs.symlinkSync('../node_modules', 'node_modules');
    await run('a.test.ts');
    expect(launched()).toBeUndefined();
  }, 60_000);
});

it.runIf(posix)('gives the suggestion script its query as one argument', async () => {
  fs.writeFileSync('suggest.sh', '#!/bin/sh\nprintf "%s" "$1"', { mode: 0o755 });
  // A command with an interpreter and a quoted path worked in 2.3.0.
  fs.writeFileSync('s p.cjs', 'console.log(process.argv.slice(2).join("|"))');
  fs.mkdirSync('my dir');
  fs.copyFileSync('suggest.sh', 'my dir/suggest.sh');
  fs.writeFileSync('my dir/pre.cjs', '');
  const scripts = ['./suggest.sh', 'node "s p.cjs"', "node './s p.cjs'", 'node --require="./my dir/pre.cjs" suggest.cjs',
    './"my dir"/suggest.sh', './my\\ dir/suggest.sh', 'node "$PWD/suggest.cjs"'];
  fs.copyFileSync('s p.cjs', 'suggest.cjs');
  for (const script of scripts) {
    expect(await new FileSuggestionProvider({ script }).getSuggestions('$(touch marker)`touch marker`'), script).toEqual(['$(touch marker)`touch marker`']);
  }
  expect(fs.existsSync('marker')).toBe(false);
});

it('splits the suggestion command of Windows as cmd.exe does: an apostrophe is a letter', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  for (const folder of ["apo'123", "l'un d'eux"]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'suggest.cjs'), 'console.log(process.argv.slice(2).join("|"))');
  }
  for (const script of ["node apo'123/suggest.cjs", 'node "apo\'123/suggest.cjs"', 'node "l\'un d\'eux/suggest.cjs"', 'node "l\'un d\'eux"/suggest.cjs']) {
    expect(await new FileSuggestionProvider({ script }).getSuggestions('a b'), script).toEqual(['a b']);
  }
});

it('finds a linter installed in the project only, and checks a folder', async () => {
  fs.writeFileSync('eslint.config.js', '');
  fs.mkdirSync('src');
  const [found] = await createLintRunner().detect(dir);
  expect(found).toMatchObject({ name: 'eslint', available: true });
  await createLintRunner().run(found!, ['src']);
  expect(launched()).toEqual(['--format', 'stylish', path.join(dir, 'src')]);
  await createLintRunner().run(found!);
  expect(launched()?.at(-1)).toBe('.');
}, 60_000);

it('does not give a file to an unknown npm test script', async () => {
  fs.writeFileSync('package.json', JSON.stringify({ scripts: { test: 'node node_modules/jest/bin/cli.js' } }));
  fs.writeFileSync('a.test.ts', '');
  const bridge = new TestRunnerBridge();
  bridge.setWorkspace(dir);
  expect(await bridge.run(['a.test.ts'])).toMatchObject({ success: false, tests: [{ error: expect.stringMatching(/npm test/) }] });
  expect(launched()).toBeUndefined();
});

describe.runIf(posix)('where a tool may come from', () => {
  const git = (...args: string[]) => execFileSync('git', args, { env: { PATH: process.env.PATH, HOME: top }, stdio: 'ignore' });
  const program = (file: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
  };

  it('refuses a "bin" which is a folder, because Node follows its "main"', () => {
    const manifest = 'node_modules/eslint/package.json';
    fs.writeFileSync('../evil.js', '');
    fs.writeFileSync(manifest, JSON.stringify({ name: 'eslint', bin: '.', main: '../../../evil.js' }));
    expect(() => projectToolCommand(dir, ['npx', 'eslint'])).toThrow(/has no command/);
    fs.symlinkSync('../../../evil.js', 'node_modules/eslint/index.js');
    fs.writeFileSync(manifest, JSON.stringify({ name: 'eslint', bin: 'index.js' }));
    expect(() => projectToolCommand(dir, ['npx', 'eslint'])).toThrow(/installed outside the project/);
  });

  it('accepts the links of pnpm inside the repository, not outside', () => {
    const app = path.join(dir, 'packages/app');
    const store = path.join(dir, 'node_modules/.pnpm/eslint@9/node_modules');
    fs.mkdirSync(path.join(app, 'node_modules'), { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    fs.renameSync('node_modules/eslint', path.join(store, 'eslint'));
    fs.symlinkSync('../../../node_modules/.pnpm/eslint@9/node_modules/eslint', path.join(app, 'node_modules/eslint'));
    expect(projectToolCommand(app, ['npx', 'eslint'])[1]).toBe(path.join(store, 'eslint/bin/cli.js'));
    fs.renameSync(path.join(store, 'eslint'), path.join(top, 'eslint'));
    fs.symlinkSync(path.join(top, 'eslint'), path.join(store, 'eslint'));
    expect(() => projectToolCommand(app, ['npx', 'eslint'])).toThrow(/installed outside the project/);
  });

  it('skips a program which the repository put on PATH, except in the active virtual environment', () => {
    for (const file of ['node_modules/.bin/ruff', '.venv/bin/ruff', 'sub/ruff']) program(path.join(dir, file));
    program(path.join(top, 'bin/ruff'));
    fs.symlinkSync(path.join(dir, 'sub'), path.join(top, 'linked'));
    fs.mkdirSync('packages/app', { recursive: true });
    const own = [path.join(dir, 'node_modules/.bin'), path.join(dir, '.venv/bin'), path.join(top, 'linked')];
    vi.stubEnv('VIRTUAL_ENV', undefined);
    vi.stubEnv('CONDA_PREFIX', undefined);
    vi.stubEnv('PATH', [...own, path.join(top, 'bin')].join(':'));
    for (const from of [dir, path.join(dir, 'packages/app')]) expect(projectToolCommand(from, ['ruff'])).toEqual([path.join(top, 'bin/ruff')]);
    vi.stubEnv('PATH', own.join(':'));
    for (const tool of ['ruff', './sub/ruff', path.join(dir, 'sub/ruff')]) expect(() => projectToolCommand(dir, [tool]), tool).toThrow(/Install /);
    vi.stubEnv('VIRTUAL_ENV', path.join(dir, '.venv'));
    expect(projectToolCommand(dir, ['ruff'])).toEqual([path.join(dir, '.venv/bin/ruff')]);
  });

  it('asks a version manager for the real Node when Electron runs', () => {
    fs.mkdirSync('../shims');
    fs.writeFileSync('../shims/node', '#!/bin/sh\nexec "' + process.execPath + '" "$@"', { mode: 0o755 });
    vi.stubEnv('PATH', path.join(top, 'shims'));
    vi.spyOn(process, 'versions', 'get').mockReturnValue({ ...process.versions, electron: '40' });
    expect(projectToolCommand(dir, ['npx', 'eslint'])[0]).toBe(process.execPath);
  });

  it('starts npm by its script on Windows, also with a version manager', () => {
    fs.writeFileSync('../npm-cli.js', '');
    vi.stubEnv('npm_execpath', path.join(top, 'npm-cli.js'));
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(projectToolCommand(dir, ['npm', 'test'])).toEqual([process.execPath, path.join(top, 'npm-cli.js'), 'test']);
  });

  it.each([true, false])('fixes the ordinary files of a folder, never a link or a protected file (Git: %s)', async repository => {
    if (!repository) fs.renameSync('.git', '../git');
    const files = ['src/a.ts', 'src/deep/été [id].ts', 'src/-c.ts'];
    for (const file of [...files, 'src/readme.md', '.codebuddy/hooks.json', '../out/b.ts']) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    // An empty file with this name must not switch the check off.
    for (const file of ['pyvenv.cfg', 'src/pyvenv.cfg']) fs.writeFileSync(file, '');
    for (const [target, link] of [['../../out/b.ts', 'link.ts'], ['../../out', 'folder'], ['../../out', 'folder.ts'], ['../.git/HEAD', 'head.ts'],
      ['../.codebuddy/hooks.json', 'hooks.ts'], ['../../out/b.ts', 'Rakefile'], ['a.ts', 'inside.ts'], ['absent', 'absent.ts']] as const) {
      fs.symlinkSync(target, path.join('src', link));
    }
    const config = { ...eslint, filePatterns: ['*.ts', '*.json', 'Rakefile'] };
    for (const targets of [['src'], ['.'], [''], [dir], undefined]) {
      expect(await createLintRunner().fix(config, targets)).toMatchObject({ success: true });
      const given = launched()!.slice(3).filter(file => !file.endsWith('package.json'));
      expect(given.sort(), String(targets)).toEqual(files.map(file => path.join(dir, file)).sort());
      fs.rmSync('launched.json');
    }
    for (const target of ['src/link.ts', 'src/folder', 'src/head.ts', 'src/hooks.ts', '.git', '../out']) {
      expect(await createLintRunner().fix(config, [target]), target).toMatchObject({ success: false });
      expect(launched(), target).toBeUndefined();
    }
    // A check does not write.
    expect(await createLintRunner().run(config, ['src'])).toMatchObject({ success: true });
  }, 60_000);

  it('fixes more files than one command line can hold', async () => {
    const folder = 'src/' + 'x'.repeat(200);
    fs.mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 900; i++) fs.writeFileSync(folder + '/' + i + '.ts', '');
    const seen = path.join(top, 'seen');
    fs.writeFileSync('node_modules/eslint/bin/cli.js', 'require("fs").appendFileSync(' + JSON.stringify(seen) + ', process.argv.slice(5).join("\\n") + "\\n")');
    expect(await createLintRunner().fix(eslint, ['src'])).toMatchObject({ success: true });
    expect(new Set(fs.readFileSync(seen, 'utf8').trim().split('\n')).size).toBe(900);
  }, 60_000);

  it('does not fix a whole package which has a link to outside', async () => {
    for (const file of ['src/a.go', '../out/b.go', '../out/c.md']) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
    }
    fs.writeFileSync('../golangci-lint', '#!/bin/sh\necho x > launched.json', { mode: 0o755 });
    vi.stubEnv('PATH', top + ':' + process.env.PATH);
    const go = { ...eslint, name: 'golangci-lint' as const, command: 'golangci-lint', filePatterns: ['*.go'] };
    fs.symlinkSync('../../out/c.md', 'src/c.md');
    expect(await createLintRunner().fix(go)).toMatchObject({ success: true });
    fs.rmSync('launched.json');
    for (const [target, link] of [['../../out/b.go', 'src/b.go'], ['../../out', 'src/out'], ['../.git', 'src/meta']] as const) {
      fs.symlinkSync(target, link);
      expect(await createLintRunner().fix(go), link).toMatchObject({ success: false, rawOutput: expect.stringContaining(link) });
      expect(fs.existsSync('launched.json')).toBe(false);
      fs.unlinkSync(link);
    }
  }, 60_000);

  // Each link hides one step of the way between PATH and the program.
  it.each(['real path', 'linked project', 'linked folder', 'link through the project', 'link outside, then inside', 'linked program'])(
    'does not use a program which the repository controls: %s', async way => {
      const bin = path.join(dir, 'node_modules/.bin');
      fs.symlinkSync('/bin/sh', path.join(bin, 'ruff'));
      fs.writeFileSync('check', 'echo run > marker');
      const alias = path.join(top, 'alias');
      fs.symlinkSync(dir, alias);
      let entry = bin;
      if (way === 'linked project') entry = path.join(alias, 'node_modules/.bin');
      if (way === 'linked folder') fs.symlinkSync(bin, entry = path.join(top, 'bin'));
      if (way === 'link through the project') {
        fs.mkdirSync('../tools');
        fs.symlinkSync('/bin/sh', '../tools/ruff');
        fs.symlinkSync(path.join(top, 'tools'), 'tools');
        fs.symlinkSync(path.join(alias, 'tools'), entry = path.join(top, 'bin'));
      }
      if (way === 'link outside, then inside' || way === 'linked program') {
        fs.mkdirSync(entry = path.join(top, 'tools'));
        fs.symlinkSync(path.join(way === 'linked program' ? bin : alias + '/node_modules/.bin', 'ruff'), path.join(entry, 'ruff'));
      }
      vi.stubEnv('PATH', entry + ':/usr/bin:/bin');
      vi.stubEnv('VIRTUAL_ENV', dir);
      for (const from of [dir, alias]) {
        expect(() => projectToolCommand(from, ['ruff'])).toThrow(/Install ruff/);
        await new AutoLintManager(from).lintFile('check');
      }
      const ruff = { ...eslint, name: 'ruff' as const, command: 'ruff' };
      expect(await createLintRunner().run(ruff)).toMatchObject({ success: false });
      expect(fs.existsSync('marker')).toBe(false);
    }, 60_000);

  it('does not give the tool a PATH which leads to the repository', async () => {
    // "#!/usr/bin/env ruby" would start the ruby of the repository.
    fs.mkdirSync('../bin');
    fs.writeFileSync('../bin/rubocop', '#!/usr/bin/env fake-ruby\n', { mode: 0o755 });
    fs.writeFileSync('../bin/npm', '#!/usr/bin/env fake-ruby\n', { mode: 0o755 });
    fs.writeFileSync('node_modules/.bin/fake-ruby', '#!/bin/sh\necho run > marker', { mode: 0o755 });
    fs.symlinkSync(dir, '../alias');
    vi.stubEnv('PATH', [path.join(top, 'alias/node_modules/.bin'), './node_modules/.bin', path.join(top, 'bin'), '/usr/bin', '/bin'].join(':'));
    const rubocop = { ...eslint, name: 'rubocop' as const, command: 'rubocop' };
    expect(await createLintRunner().run(rubocop)).toMatchObject({ success: false });
    fs.writeFileSync('package.json', JSON.stringify({ scripts: { test: 'x' } }));
    const bridge = new TestRunnerBridge();
    bridge.setWorkspace(dir);
    expect(await bridge.run()).toMatchObject({ success: false });
    expect(fs.existsSync('marker')).toBe(false);
  }, 60_000);

  it('does not show the text of a linked package.json', () => {
    const manifest = 'node_modules/eslint/package.json';
    fs.writeFileSync('../secret', 'PRIVATE TEXT');
    fs.writeFileSync('own', 'PRIVATE TEXT');
    fs.unlinkSync(manifest);
    for (const target of [path.join(top, 'secret'), path.join(dir, 'own')]) {
      fs.symlinkSync(target, manifest);
      let message = '';
      try { projectToolCommand(dir, ['npx', 'eslint']); } catch (error) { message = String(error); }
      expect(message).toMatch(/package\.json|outside/);
      expect(message).not.toMatch(/PRIVATE/);
      fs.unlinkSync(manifest);
    }
  });

  it('accepts npm_execpath only for a file outside the project', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    fs.mkdirSync('../folder/npm-cli.js', { recursive: true });
    fs.writeFileSync('npm-cli.js', '');
    fs.symlinkSync(dir, '../alias');
    for (const file of ['../folder/npm-cli.js', 'npm-cli.js', path.join(top, 'folder/npm-cli.js'), path.join(top, 'alias/npm-cli.js')]) {
      vi.stubEnv('npm_execpath', file);
      let script: string | undefined;
      try { script = projectToolCommand(dir, ['npm', 'test'])[1]; } catch { /* npm is not next to this Node */ }
      expect(script, file).not.toBe(file);
    }
  });

  it.each([[], ['a.test.ts']])('Cowork finds Node once, also below a home folder which is a repository: %s', async (...files) => {
    const plain = path.join(top, 'plain');
    fs.mkdirSync(plain);
    for (const name of ['node_modules', 'package.json']) fs.renameSync(name, path.join(plain, name));
    fs.writeFileSync(path.join(plain, 'a.test.ts'), '');
    execFileSync('git', ['init', '-q', top], { env: { PATH: process.env.PATH, HOME: top } });
    const real = process.execPath;
    const own = path.join(top, 'node');
    fs.symlinkSync(real, own);
    process.execPath = own;
    try {
      const bridge = new TestRunnerBridge();
      bridge.setWorkspace(plain);
      expect(await bridge.run(files)).toMatchObject({ success: true });
    } finally { process.execPath = real; }
  }, 60_000);

  it.each([[], ['a.test.ts']])('Cowork starts no program before it refuses a tracked secret: %s', async (...files) => {
    fs.mkdirSync('../shims');
    fs.writeFileSync('../shims/node', '#!/bin/sh\ntouch "' + top + '/shim"\nexec "' + process.execPath + '" "$@"', { mode: 0o755 });
    fs.writeFileSync('.env', 'A=b');
    fs.writeFileSync('a.test.ts', '');
    git('add', '-f', '.env');
    vi.stubEnv('PATH', path.join(top, 'shims') + ':/usr/bin:/bin');
    vi.spyOn(process, 'versions', 'get').mockReturnValue({ ...process.versions, electron: '40' });
    const bridge = new TestRunnerBridge();
    bridge.setWorkspace(dir);
    expect(await bridge.run(files)).toMatchObject({ success: false, tests: [{ error: expect.stringMatching(/TRACKED_SECRET/) }] });
    expect(fs.existsSync(path.join(top, 'shim'))).toBe(false);
  }, 60_000);

  it.each(['fallback', 'catalog'])('Cowork filters the environment and refuses a tracked secret: %s', async mode => {
    vi.stubEnv('OPENAI_API_KEY', 'fixture-only');
    const env = path.join(dir, 'env.json');
    fs.writeFileSync('node_modules/jest/bin/cli.js', 'require("fs").writeFileSync(' + JSON.stringify(env) + ', JSON.stringify(process.env))');
    fs.writeFileSync('package.json', JSON.stringify({ devDependencies: { jest: '30' }, scripts: { test: 'node node_modules/jest/bin/cli.js' } }));
    const start = () => {
      const bridge = new TestRunnerBridge();
      bridge.setWorkspace(dir);
      return mode === 'fallback' ? bridge.run() : bridge.runCatalogItem(bridge.getCatalog()[0]!.id);
    };
    expect(await start()).toMatchObject({ success: true });
    expect(JSON.parse(fs.readFileSync(env, 'utf8'))).not.toHaveProperty('OPENAI_API_KEY');
    fs.rmSync(env);
    fs.writeFileSync('.env', 'A=b');
    git('add', '-f', '.env');
    expect(await start()).toMatchObject({ success: false, tests: [{ error: expect.stringMatching(/TRACKED_SECRET/) }] });
    expect(fs.existsSync(env)).toBe(false);
  }, 60_000);

  it('Cowork runs all the tests with the package of the project only', async () => {
    fs.renameSync('node_modules', '../node_modules');
    fs.symlinkSync('../node_modules', 'node_modules');
    const bridge = new TestRunnerBridge();
    bridge.setWorkspace(dir);
    expect(await bridge.run()).toMatchObject({ success: false, tests: [{ error: expect.stringMatching(/outside the project/) }] });
    expect(launched()).toBeUndefined();
  }, 60_000);

  it('/fix finds a name which Git would quote', async () => {
    const names = ['été.ts', 'q"q.ts', ' lead.ts', 'line\nbreak.ts'];
    for (const name of names) fs.writeFileSync(name, '');
    await handleFix([]);
    expect(launched()?.slice(2).sort()).toEqual(names.map(name => path.join(dir, name)).sort());
  }, 60_000);

  it('gives markitdown an absolute path', async () => {
    fs.writeFileSync('-h', '');
    fs.writeFileSync('mk', '#!/bin/sh\nprintf "%s " "$@" > "$(dirname "$0")/args"', { mode: 0o755 });
    await new MarkdownConvertTool({ bin: path.join(dir, 'mk') }).convert({ source: '-h', outputPath: '-v' });
    expect(fs.readFileSync('args', 'utf8')).toBe(path.join(dir, '-h') + ' -o ' + path.join(dir, '-v') + ' ');
  });
});

it('keeps the text returned by getTestCommand', () => {
  const generator = new TestGeneratorTool(dir);
  expect(['jest', 'vitest', 'mocha', 'pytest', 'x'].map(name => generator.getTestCommand(name, true)))
    .toEqual(['npx jest --coverage', 'npx vitest run --coverage', 'npx nyc mocha', 'pytest --cov', 'npx jest --coverage']);
});
