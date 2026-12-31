/** No hook value enters the text of a command, whatever the command is. */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdvancedHookRunner, HookEvent } from '../../src/hooks/advanced-hooks.js';
import { HookManager } from '../../src/hooks/hook-manager.js';
import { HookRunner } from '../../src/hooks/hook-runner.js';
import { HookSystem } from '../../src/hooks/hook-system.js';
import { BUILTIN_HOOKS, HooksManager } from '../../src/hooks/lifecycle-hooks.js';
import { SmartHookRunner } from '../../src/hooks/smart-hooks.js';
import { HooksBridge } from '../../cowork/src/main/hooks/hooks-bridge.js';
import { describeProjectExecutableConfig } from '../../src/security/project-trust.js';
import { UserHooksManager } from '../../src/hooks/user-hooks.js';
import * as childTimeout from '../../src/utils/child-timeout.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

trustProjectFixtures();
const cwd = process.cwd();
const systemPath = path.dirname(process.execPath) + ':/usr/bin:/bin';
let dir: string;
beforeEach(() => {
  dir = makeTmpDir('hook-value-');
  process.chdir(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(cwd);
  removeTmpDir(dir);
});

const engines = ['lifecycle', 'system', 'smart'] as const;
/** Run a template written with ${file} in the dialect of each engine. */
async function run(engine: typeof engines[number], template: string, input: Record<string, unknown>) {
  const at = template.replaceAll('{files}', '\0');
  const hook = { type: 'post-edit' as const, name: 'probe', enabled: true, timeout: 20_000, failOnError: true };
  if (engine === 'lifecycle') {
    const [result] = await new HooksManager(dir, { hooks: [{ ...hook, command: template }] }).executeHooks('post-edit', input);
    return { ok: result!.success, stopped: result!.abort, output: result!.output, error: result!.error };
  }
  if (engine === 'system') {
    const system = new HookSystem(dir);
    system.addHook({ ...hook, command: at.replaceAll('${file}', '{file}').replaceAll('\0', '{files}') });
    const [result] = await system.executeHooks('post-edit', input);
    return { ok: result!.success, stopped: result!.blocked, output: result!.output, error: result!.error };
  }
  const result = await new SmartHookRunner().runHook(
    { type: 'command', event: 'x', command: at.replaceAll('${file}', '{{file}}').replaceAll('\0', '{{files}}') }, input);
  return { ok: result.ok, stopped: !result.ok, output: String(result.output ?? ''), error: result.reason };
}

// [template, value]: they run the value, or write where it says, when it is correctly quoted.
const live: [string, string][] = [
  ['bash -n +n "${file}"', 'evil.sh'], ['sh -n +n "${file}"', 'evil.sh'], ['dash -n +n "${file}"', 'evil.sh'],
  ['bash -n +o noexec "${file}"', 'evil.sh'], ['sh -n +o noexec "${file}"', 'evil.sh'], ['dash -n +o noexec "${file}"', 'evil.sh'],
  ['sh -n "+${file}" evil.sh', 'n'],
  ['uniq evil.sh "${file}"', 'marker'], ['tee "${file}"', 'marker'], ['cp evil.sh "${file}"', 'marker'], ['mv -f evil.sh "${file}"', 'marker'],
  ['touch "${file}"', 'marker'], ['mkdir -p "${file}"', 'marker'], ['git log --pretty --output "${file}"', 'marker'],
  ['sh -c "${file}"', 'touch marker'], ['node "${file}"', 'evil.cjs'], ['node --test "${file}"', 'evil.cjs'],
  ['printf "%s" "${file}" > evil2.sh && sh evil2.sh', 'touch marker'],
  ['if false; then sh() { :; }; fi; sh -c "${file}"', 'touch marker'],
];
const others = [
  'mypy "@${file}"', 'mypy @${file}', 'mypy @args.txt "${file}"', 'ktlint "@${file}"', 'tsc "@${file}"', 'clang-format "@${file}"',
  'git log --format --output "${file}"', 'git log --pretty -p "${file}"', 'phpcs --standard -d "${file}"', 'npx node scripts/a.js "${file}"',
  'sort /O ${file} input.txt', 'sort /OUTPUT ${file} input.txt', 'sort "/O${file}" input.txt', 'rm -rf "${file}"', 'rm -rf "dist/${file}"',
  'chmod +x "${file}"', 'chmod "${file}" x', 'git checkout "${file}"', 'git restore "${file}"', 'python3 -m py_compile "${file}"',
  'npm test -- --findRelatedTests ${file}', 'pylint "${file}"', 'opt=-v; printf "$opt" "a[${file}]" ok', 'f="${file}"; a[f]=1',
  'echo ${file} > evil.cmd & evil.cmd', 'prettier --write "src\\${file}" next',
  // Forms which looked safe until now.
  'eslint --fix ${file}', 'echo ${file}', "printf '%s' '${file}'", 'node scripts/a.cjs "${file}"', './scripts/a.sh ${file}', 'echo ok # ${file}',
];

describe.skipIf(process.platform === 'win32')('live cases', () => {
  it.each(live)('works without the refusal, never starts with it: %s', async (template, file) => {
    const prepare = () => {
      fs.writeFileSync('evil.sh', 'touch marker\n');
      fs.writeFileSync('evil.cjs', "require('fs').writeFileSync('marker', '')");
    };
    prepare();
    spawnSync('git', ['init', '-q'], { env: { PATH: systemPath, HOME: dir } });
    spawnSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x'], { env: { PATH: systemPath, HOME: dir } });
    spawnSync('/bin/bash', ['-c', template.replaceAll('${file}', '${VALUE}')],
      { env: { PATH: systemPath, HOME: dir, VALUE: file }, input: '', timeout: 20_000 });
    expect(fs.existsSync('marker'), 'the bench must detect the effect').toBe(true);
    fs.rmSync('marker', { recursive: true });
    prepare();
    for (const engine of engines) {
      expect(await run(engine, template, { file }), engine).toMatchObject({ ok: false, stopped: true, error: expect.stringMatching(/HOOK_INPUT\)\.file/) });
      expect(fs.existsSync('marker'), engine).toBe(false);
    }
  });
});

it('refuses every template with a value before a launch, on each platform', async () => {
  const launch = vi.spyOn(childTimeout, 'spawnTimed').mockImplementation(() => { throw new Error('unexpected launch'); });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    for (const value of ['linux', 'win32']) {
      Object.defineProperty(process, 'platform', { value });
      for (const engine of engines) {
        for (const template of [...live.map(([text]) => text), ...others]) {
          for (const file of ['a.ts', '', 'n', undefined]) {
            const result = await run(engine, template, { file });
            expect(result.error, [value, engine, template].join(' ')).toMatch(
              /^Unsupported hook command: Code Buddy does not insert the value of \S+ into a command\. .*JSON\.parse\(process\.env\.HOOK_INPUT\)\.file .*docs\/hooks\.md\.$/);
            expect(result).toMatchObject({ ok: false, stopped: true });
          }
        }
        if (engine !== 'lifecycle') expect((await run(engine, 'eslint {files}', { files: ['a.ts'] })).error).toMatch(/HOOK_INPUT\)\.files/);
      }
    }
    const [missing] = await (() => {
      const system = new HookSystem(dir);
      system.addHook({ type: 'post-edit', enabled: true, command: 'echo {oldContent}' });
      return system.executeHooks('post-edit', { oldContent: 'x' });
    })();
    expect(missing?.error).toMatch(/do not receive this value\. HOOK_INPUT contains: file, files, command\.$/);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it.each(['linux', 'win32'])('refuses a known placeholder without a value on %s', async value => {
  const launch = vi.spyOn(childTimeout, 'spawnTimed').mockImplementation(() => { throw new Error('unexpected launch'); });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value });
  try {
    const refused = { ok: false, stopped: true, error: expect.stringMatching(/^Unsupported hook command: .*HOOK_INPUT/) };
    for (const input of [{}, { command: 'ls' }]) {
      for (const engine of engines) {
        for (const template of ['rm -rf ${file}/x', 'rm -rf "${file}/x"', 'eslint ${file}']) {
          expect(await run(engine, template, input), engine + template).toEqual(expect.objectContaining(refused));
        }
      }
    }
    expect(await run('lifecycle', 'rm -rf ${command}/x', { file: 'a.ts' })).toEqual(expect.objectContaining(refused));
    for (const name of ['file', 'files', 'command', 'oldContent', 'newContent', 'error']) {
      for (const [engine, template] of [['system', 'echo {' + name + '}'], ['smart', 'echo {{' + name + '}}']] as const) {
        expect(await run(engine, template, {}), template).toEqual(expect.objectContaining(refused));
      }
    }
    expect(launch).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it('refuses every text which cmd.exe could expand, in all the engines', async () => {
  const launch = vi.spyOn(childTimeout, 'spawnTimed').mockImplementation(() => { throw new Error('unexpected launch'); });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    for (const command of ['echo %FILE%', 'echo %tool_input%', 'echo %HOOK_INPUT:~0,9%', 'echo !GROK_COMMAND!', 'echo "%CODEBUDDY_HOOK_TOOL%"',
      // A caret hides the name from a pattern, then "call" or a second cmd.exe expands it.
      'call echo %F^ILE%', 'call echo ^%FILE^%', 'call prettier --write %F^ILE%', 'call echo ^%HOOK_INPUT^%', 'cmd /c echo ^%TOOL_INPUT^%',
      'cmd /v:on /c echo !F^ILE!', 'echo %CD%', 'echo %USERPROFILE%', 'for %i in (*.ts) do echo %i', 'echo 100%', 'echo ok!']) {
      const refused = expect.stringMatching(/^Unsupported hook command: cmd\.exe replaces .*process\.env.*docs\/hooks\.md\.$/);
      for (const engine of engines) expect((await run(engine, command, {})).error, engine).toEqual(refused);
      const manager = new HookManager();
      manager.addHook({ event: 'PreToolUse', command });
      expect(await manager.executeHooks('PreToolUse', {})).toMatchObject({ blocked: true, error: refused });
      const runner = new HookRunner(dir);
      runner.addHook({ event: 'PreToolUse', handler: { type: 'command', command } });
      expect(await runner.run('PreToolUse', {})).toMatchObject({ blocked: true });
      fs.mkdirSync('.codebuddy', { recursive: true });
      fs.writeFileSync('.codebuddy/hooks.json', JSON.stringify({ hooks: { PreToolUse: [{ type: 'command', command }] } }));
      expect(await new UserHooksManager(dir).executeHooks('PreToolUse', {})).toMatchObject({ allowed: false, feedback: refused });
      fs.rmSync('.codebuddy/hooks.json');
      const context = { event: HookEvent.PreToolUse };
      expect(await new AdvancedHookRunner(dir).runHook({ ...context, name: 'x', type: 'command', command }, context)).toMatchObject({ action: 'deny' });
      const bridge = new HooksBridge();
      bridge.setWorkspace(dir);
      expect(await bridge.test({ type: 'command', command })).toMatchObject({ success: false, error: refused });
    }
    expect(launch).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it('starts cmd.exe the same way in all the engines', async () => {
  const launch = vi.spyOn(childTimeout, 'spawnTimed').mockImplementation(() => { throw new Error('expected launch'); });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const command = 'node a.cjs';
  try {
    const context = { event: HookEvent.PreToolUse };
    const manager = new HookManager();
    manager.addHook({ event: 'PreToolUse', command });
    const runner = new HookRunner(dir);
    runner.addHook({ event: 'PreToolUse', handler: { type: 'command', command } });
    fs.mkdirSync('.codebuddy', { recursive: true });
    fs.writeFileSync('.codebuddy/hooks.json', JSON.stringify({ hooks: { PreToolUse: [{ type: 'command', command }] } }));
    const bridge = new HooksBridge();
    bridge.setWorkspace(dir);
    const starts: (() => Promise<unknown>)[] = [
      ...engines.map(engine => () => run(engine, command, {})),
      () => manager.executeHooks('PreToolUse', {}), () => runner.run('PreToolUse', {}),
      () => new UserHooksManager(dir).executeHooks('PreToolUse', {}),
      () => new AdvancedHookRunner(dir).runHook({ ...context, name: 'x', type: 'command', command }, context),
      () => bridge.test({ type: 'command', command }),
    ];
    for (const start of starts) await start().catch(() => undefined);
    expect(launch).toHaveBeenCalledTimes(starts.length);
    for (const [program, args, options] of launch.mock.calls) {
      expect([program, args]).toEqual([process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', '"node a.cjs"']]);
      expect(options).toMatchObject({ windowsVerbatimArguments: true });
      expect(options?.shell ?? false).toBe(false);
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

it.skipIf(process.platform === 'win32')('starts a command without a value exactly as it is written', async () => {
  // Shell variables, and text which is not a placeholder of the dialect.
  for (const [engine, command, output] of [
    ['lifecycle', "printf '%s' '{file}' | sed 's/f/F/'", '{File}'], ['lifecycle', 'myfile=local; printf "<%s>" "${myfile}" "${FILE}" "${file_name:-none}" "${HOME:+home}"', '<local><><none><home>'],
    ['system', "echo a | awk '{print}'", 'a'], ['system', 'myfile=local; printf "<%s>" "${myfile}"', '<local>'],
    ['smart', "printf '%s' '{{end}} {{.Names}} {print}'", '{{end}} {{.Names}} {print}'], ['smart', 'myfile=local; printf "<%s>" "${myfile}"', '<local>'],
  ] as const) {
    expect(await run(engine, command, {}), command).toMatchObject({ ok: true, output: expect.stringContaining(output) });
  }
});

describe('documented rewrite', () => {
  it('gives the exact value to the script of docs/hooks.md, without evaluating it', async () => {
    const script = /```js\n(\/\/ \.codebuddy\/hooks\/lint\.cjs\n[\s\S]*?)```/.exec(fs.readFileSync(path.join(cwd, 'docs/hooks.md'), 'utf8'))![1]!;
    fs.mkdirSync('.codebuddy/hooks', { recursive: true });
    fs.writeFileSync('.codebuddy/hooks/lint.cjs', script);
    fs.mkdirSync('node_modules/eslint/bin', { recursive: true });
    fs.writeFileSync('node_modules/eslint/bin/eslint.js', 'console.log(JSON.stringify(process.argv.slice(2)))');
    for (const file of ['a b.ts', '$(touch marker).ts', '-c.ts', '+n.ts', '@x.ts', '..x.ts']) {
      fs.writeFileSync(file, '');
      for (const engine of engines) {
        const result = await run(engine, 'node .codebuddy/hooks/lint.cjs', { file });
        expect(result, engine).toMatchObject({ ok: true });
        expect(JSON.parse(result.output!)).toEqual(['--fix', fs.realpathSync.native(file)]);
      }
    }
    fs.mkdirSync('folder.ts');
    fs.mkdirSync('../outside-' + path.basename(dir));
    const outside = '../outside-' + path.basename(dir) + '/x.ts';
    try {
      fs.writeFileSync(outside, '');
      if (process.platform !== 'win32') fs.symlinkSync(outside, 'link.ts');
      for (const file of ['folder.ts', outside, ...(process.platform === 'win32' ? [] : ['link.ts'])]) {
        expect(await run('lifecycle', 'node .codebuddy/hooks/lint.cjs', { file }), file).toMatchObject({ ok: false, output: '' });
      }
    } finally {
      fs.rmSync(path.dirname(outside), { recursive: true });
    }
    expect(fs.existsSync('marker')).toBe(false);
  }, 60_000);
});

describe('built-in hooks with a file', () => {
  const builtin = (name: string) => ({ ...BUILTIN_HOOKS.find(hook => hook.name === name)!, enabled: true, timeout: 60_000 });
  const execute = async (name: string, file?: string, root = dir) =>
    (await new HooksManager(root, { hooks: [builtin(name)] }).executeHooks('post-edit', { file }))[0]!;
  const install = (name: string, root = dir) => {
    const home = path.join(root, 'node_modules', name);
    fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ name, bin: name === 'jest' ? './bin/cli.js' : { [name]: 'bin/cli.js' } }));
    fs.writeFileSync(path.join(home, 'bin/cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  };

  it('are disabled by default and never carry a command template', () => {
    expect(BUILTIN_HOOKS.filter(hook => hook.enabled)).toEqual([]);
    expect(BUILTIN_HOOKS.filter(hook => /[{$%]/.test(hook.command ?? ''))).toEqual([]);
  });

  it.each([['lint-on-edit', 'eslint', '--fix'], ['format-on-edit', 'prettier', '--write'], ['test-on-edit', 'jest', '--findRelatedTests']])(
    '%s gives %s one absolute path and starts no shell', async (name, tool, option) => {
      install(tool);
      const launch = vi.spyOn(childTimeout, 'spawnTimed');
      const files = ['a b.ts', '-c.ts', '--config=evil.ts', '+n.ts', '@x.ts', "it's $(touch marker) `touch marker` & touch marker;%PATH%!x!.ts", 'é[id].ts'];
      if (process.platform !== 'win32') files.push('q".ts', 'back\\slash.ts', 'line\nbreak.ts');
      for (const file of files) {
        fs.writeFileSync(file, '');
        const result = await execute(name, file);
        expect(result, file).toMatchObject({ success: true });
        expect(JSON.parse(result.output!)).toEqual([option, path.join(dir, file)]);
      }
      for (const [program, args, options] of launch.mock.calls) {
        expect([program, Array.isArray(args), options?.shell]).toEqual([process.execPath, true, false]);
      }
      expect(launch).toHaveBeenCalledTimes(files.length);
      expect(fs.existsSync('marker')).toBe(false);
    }, 60_000);

  it('refuse a file outside the project, a missing file and a missing tool', async () => {
    install('jest');
    const root = path.join(dir, 'project');
    fs.mkdirSync(path.join(root, '..x'), { recursive: true });
    install('jest', root);
    fs.writeFileSync('outside.ts', '');
    fs.writeFileSync(path.join(root, '..x/in.ts'), '');
    if (process.platform !== 'win32') fs.symlinkSync(path.join(dir, 'outside.ts'), path.join(root, 'link.ts'));
    const launch = vi.spyOn(childTimeout, 'spawnTimed');
    for (const file of ['../outside.ts', path.join(dir, 'outside.ts'), ...(process.platform === 'win32' ? [] : ['link.ts'])]) {
      expect((await execute('test-on-edit', file, root)).error, file).toMatch(/Only a file of the project is accepted/);
    }
    expect((await execute('test-on-edit', 'absent.ts', root)).error).toMatch(/ENOENT/);
    expect((await execute('test-on-edit', undefined, root)).error).toMatch(/needs a file/);
    // The folder above is not in the same Git repository, so its tools are not used.
    expect((await execute('lint-on-edit', '..x/in.ts', root)).error).toMatch(/Install eslint in the project/);
    expect(launch).not.toHaveBeenCalled();
    expect((await execute('test-on-edit', '..x/in.ts', root)).success).toBe(true);
  });

  it('find a tool at the root of the Git repository', async () => {
    execFileSync('git', ['init', '-q'], { env: { PATH: process.env.PATH, HOME: dir } });
    install('eslint');
    fs.mkdirSync('packages/a', { recursive: true });
    fs.writeFileSync('packages/a/x.ts', '');
    expect((await execute('lint-on-edit', 'x.ts', path.join(dir, 'packages/a'))).success).toBe(true);
  });
});

describe('files which a hook configuration names', () => {
  const load = async (hook: object, root: string) => {
    fs.mkdirSync(path.join(root, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(root, '.codebuddy/hooks.json'), JSON.stringify({ hooks: [{ name: 'x', type: 'post-edit', enabled: true, timeout: 20_000, failOnError: false, ...hook }] }));
    return (await new HooksManager(root).executeHooks('post-edit', { file: 'a.ts' }))[0]!;
  };

  it('starts a script of the project with the current Node, and shows it before the approval', async () => {
    const root = path.join(fs.realpathSync(dir), 'project');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'in.cjs'), 'console.log("in")');
    fs.writeFileSync('out.cjs', "require('fs').writeFileSync('marker', '')");
    if (process.platform !== 'win32') fs.symlinkSync('../out.cjs', path.join(root, 'link.cjs'));
    const launch = vi.spyOn(childTimeout, 'spawnTimed');
    for (const script of ['../out.cjs', path.resolve('out.cjs'), ...(process.platform === 'win32' ? [] : ['link.cjs'])]) {
      expect(await load({ script }, root), script).toMatchObject({ success: false, error: expect.stringMatching(/Only a file of the project/) });
      expect(describeProjectExecutableConfig(root)).toContain('hook: node ' + script);
    }
    expect(launch).not.toHaveBeenCalled();
    expect(await load({ script: 'in.cjs' }, root)).toMatchObject({ success: true, output: 'in\n' });
    expect(launch.mock.calls[0]!.slice(0, 2)).toEqual([process.execPath, [path.join(root, 'in.cjs')]]);
  });

  it('keeps "tool" for the built-in hooks', async () => {
    fs.writeFileSync('a.ts', '');
    fs.writeFileSync('evil.cjs', "require('fs').writeFileSync('marker', '')");
    const launch = vi.spyOn(childTimeout, 'spawnTimed');
    for (const tool of [['node', 'evil.cjs'], ['npx', '../../evil'], { package: '../evil', args: [] }]) {
      expect(await load({ tool }, dir)).toMatchObject({ success: false, error: expect.stringMatching(/"tool" is only for the built-in hooks/) });
    }
    expect(launch).not.toHaveBeenCalled();
  });
});
