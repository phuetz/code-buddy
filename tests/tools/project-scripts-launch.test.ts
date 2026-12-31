/** lint_project, format_project, test_runner and build_project follow the rules of project-tool.ts. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../../src/types/index.js';
import { BuildProjectTool } from '../../src/tools/build-project-tool.js';
import { FormatProjectTool } from '../../src/tools/format-project-tool.js';
import { LintProjectTool } from '../../src/tools/lint-project-tool.js';
import { TestRunnerTool } from '../../src/tools/test-runner-tool.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const posix = process.platform !== 'win32';
let top: string;
let root: string;

beforeEach(() => {
  top = fs.realpathSync(makeTmpDir('project-scripts-'));
  root = path.join(top, 'project');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  vi.stubEnv('FIXTURE_API_KEY', 'fixture-marker');
  vi.stubEnv('FIXTURE_PLAIN', 'plain');
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTmpDir(top);
});

/** Records that it ran, with the environment. */
const recorder = (then = ''): string =>
  `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(path.join(top, 'ran.json'))}, JSON.stringify({ env: process.env, args: process.argv.slice(2) }));\n${then}\n`;
const ran = (): { env: NodeJS.ProcessEnv; args: string[] } | undefined => {
  const file = path.join(top, 'ran.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as { env: NodeJS.ProcessEnv; args: string[] } : undefined;
};

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

/** A package as npm installs it, at "home". */
function install(name: string, home = path.join(root, 'node_modules', name)): void {
  write(path.join(home, 'package.json'), JSON.stringify({ name, bin: { [name]: 'bin/cli.js' } }));
  write(path.join(home, 'bin', 'cli.js'), recorder("console.log('[]')"));
  const shim = path.join(root, 'node_modules', '.bin', posix ? name : name + '.cmd');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  if (posix) fs.symlinkSync(path.join(home, 'bin', 'cli.js'), shim);
  else fs.writeFileSync(shim, '@exit /b 2\r\n');
}

const linters: [string, string, () => Promise<ToolResult>, string[]][] = [
  ['lint_project', 'eslint', () => new LintProjectTool().execute({ root }), ['.', '--format', 'json']],
  ['format_project', 'prettier', () => new FormatProjectTool().execute({ root }), ['--check', '.']],
];

describe.each(linters)('%s', (_tool, name, run, args) => {
  it('starts the package of the project, without the keys', async () => {
    install(name);
    const result = await run();
    expect(result.success, result.error).toBe(true);
    expect(ran()?.args).toEqual(args);
    expect(ran()?.env['FIXTURE_PLAIN']).toBe('plain');
    expect(ran()?.env['FIXTURE_API_KEY']).toBeUndefined();
  });

  it('finds the package at the root of the repository, as npm and /lint do', async () => {
    install(name);
    const repository = root;
    root = path.join(repository, 'packages', 'app');
    fs.mkdirSync(root, { recursive: true });
    const result = await run();
    expect(result.success, result.error).toBe(true);
    expect(ran()?.args).toEqual(args);
  });

  it.runIf(posix)('refuses a .bin link which leaves the project', async () => {
    const outside = write(path.join(top, 'outside', 'cli.js'), recorder("console.log('[]')"));
    fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'node_modules', '.bin', name));
    const result = await run();
    expect(ran()).toBeUndefined();
    expect(result.success).toBe(false);
    expect(result.data).toMatchObject({ missing: true });
  });

  it('refuses a package linked from outside the project', async () => {
    const home = path.join(top, 'outside', name);
    install(name, home);
    fs.symlinkSync(home, path.join(root, 'node_modules', name), 'junction');
    const result = await run();
    expect(ran()).toBeUndefined();
    expect(result.success).toBe(false);
    expect(result.error).toContain('installed outside the project');
  });

  it('refuses a node_modules linked from outside the project', async () => {
    const modules = path.join(top, 'outside', 'node_modules');
    install(name, path.join(modules, name));
    fs.renameSync(path.join(root, 'node_modules', '.bin'), path.join(modules, '.bin'));
    fs.rmdirSync(path.join(root, 'node_modules'));
    fs.symlinkSync(modules, path.join(root, 'node_modules'), 'junction');
    const result = await run();
    expect(ran()).toBeUndefined();
    expect(result.success).toBe(false);
  });
});

const scripts: [string, string, () => Promise<ToolResult>][] = [
  ['test_runner', 'test', () => new TestRunnerTool().execute({ root })],
  ['build_project', 'build', () => new BuildProjectTool().execute({ root })],
];

describe.each(scripts)('%s', (_tool, script, run) => {
  beforeEach(() => {
    write(path.join(root, 'script.cjs'), recorder());
    write(path.join(root, 'package.json'), JSON.stringify({ scripts: { [script]: 'node script.cjs' } }));
  });

  it('does not give npm the GIT_* and npm_config_* of the parent process', async () => {
    const values = { NPM_CONFIG_SCRIPT_SHELL: path.join(top, 'none'), npm_config_userconfig: path.join(top, 'none'), GIT_DIR: top };
    for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
    const result = await run();
    expect(result.success, JSON.stringify(result)).toBe(true);
    // npm sets some npm_config_* for its scripts.
    for (const value of [path.join(top, 'none'), top]) expect(Object.values(ran()!.env)).not.toContain(value);
  });

  it('runs the script without the keys', async () => {
    const result = await run();
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(ran()?.env['FIXTURE_PLAIN']).toBe('plain');
    expect(ran()?.env['FIXTURE_API_KEY']).toBeUndefined();
  });

  it.runIf(posix)('ignores an npm of the project on PATH, also through a link', async () => {
    write(path.join(root, 'tools', 'npm'), recorder());
    fs.symlinkSync(path.join(root, 'tools'), path.join(top, 'tools'));
    for (const folder of [path.join(root, 'tools'), path.join(top, 'tools')]) {
      vi.stubEnv('PATH', folder + path.delimiter + process.env.PATH);
      const result = await run();
      expect(result.success, JSON.stringify(result)).toBe(true);
      // The recorder in place of npm would see "run <script>".
      expect(ran()?.args).toEqual([]);
    }
  });

  it.runIf(posix)('says why npm did not start', async () => {
    const folder = path.join(top, 'only-git');
    fs.mkdirSync(folder);
    fs.symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), path.join(folder, 'git'));
    vi.stubEnv('PATH', folder);
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.error).toContain('Install npm');
  });
});
