import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { builtEntry, runValidation, validateCheckout } from '../../scripts/validate.mjs';
import { writeRuntimeManifest } from '../../scripts/write-runtime-manifest.mjs';
import { initializeGitFixture } from '../helpers/git-fixture.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });

/** A small repository whose product was just built. */
beforeEach(() => {
  root = makeTmpDir('validate-product-');
  for (const name of ['CODEBUDDY_SOURCE_REVISION', 'GITHUB_SHA', 'CI_COMMIT_SHA', 'VERCEL_GIT_COMMIT_SHA', 'SOURCE_VERSION']) {
    vi.stubEnv(name, undefined);
  }
  initializeGitFixture(root);
  mkdirSync(join(root, 'dist/desktop'), { recursive: true });
  cpSync(fileURLToPath(new URL('../../package.json', import.meta.url)), join(root, 'package.json'));
  const { bin } = JSON.parse(execFileSync('node', ['-p', 'JSON.stringify(require("./package.json"))'], { cwd: root, encoding: 'utf8' })) as { bin: Record<string, string> };
  for (const file of new Set(Object.values(bin))) writeFileSync(join(root, file), '#!/usr/bin/env node\n', { mode: 0o755 });
  writeFileSync(join(root, 'dist/desktop/codebuddy-engine-adapter.js'), 'export {};\n');
  writeFileSync(join(root, '.gitignore'), 'dist\ncodebuddy-runtime.json\n');
  git('add', '.gitignore', 'package.json');
  git('commit', '-m', 'fixture');
  writeRuntimeManifest(root);
});
afterEach(() => { vi.unstubAllEnvs(); removeTmpDir(root); });

it('gives the absolute path of a product built from the current commit', () => {
  const entry = builtEntry(root);
  expect(isAbsolute(entry)).toBe(true);
  expect(entry).toBe(join(root, 'dist', 'cli-boot.js'));
});

it('refuses a product built from another commit', () => {
  git('commit', '--allow-empty', '-m', 'later');
  expect(() => builtEntry(root)).toThrow(/another commit/);
});

it('refuses a product changed after its build', () => {
  writeFileSync(join(root, 'dist/cli-boot.js'), 'changed\n');
  expect(() => builtEntry(root)).toThrow(/digest/i);
});

it('builds first, then hands the verified product to the tests', () => {
  const spawn = vi.fn((_node: string, _args: string[], _options: { env?: NodeJS.ProcessEnv }) => ({ status: 0 }));
  const entry = vi.fn(() => {
    expect(spawn.mock.calls.at(-1)![1].slice(1)).toEqual(['run', 'build']);
    return '/product/dist/cli-boot.js';
  });
  expect(runValidation([], { npmPath: 'npm-cli.js', spawn, entry })).toBe(0);
  const tests = spawn.mock.calls.find(call => call[1][1] === 'test')!;
  expect(tests[2].env?.CODEBUDDY_TEST_CLI_ENTRY).toBe('/product/dist/cli-boot.js');
  const names = spawn.mock.calls.map(call => call[1].slice(1).join(' '));
  expect(names.indexOf('run build')).toBeLessThan(names.indexOf('run check:pack'));
});

it.each(['build', 'provenance'])('never tests an older product when the %s fails', cause => {
  const spawn = vi.fn((_node: string, args: string[], _options: { env?: NodeJS.ProcessEnv }) =>
    ({ status: cause === 'build' && args.includes('build') ? 2 : 0 }));
  const entry = vi.fn(() => { throw new Error('built from another commit'); });
  expect(runValidation([], { npmPath: 'npm-cli.js', spawn, entry })).not.toBe(0);
  expect(entry).toHaveBeenCalledTimes(cause === 'build' ? 0 : 1);
  const tests = spawn.mock.calls.find(call => call[1][1] === 'test')!;
  expect(tests[2].env?.CODEBUDDY_TEST_CLI_ENTRY).toBeUndefined();
});

it('starts the build empty and keeps a concurrent validation away until tests finish', () => {
  const dist = join(root, 'dist');
  writeFileSync(join(dist, 'retired.js'), 'old');
  const npmPath = 'npm-cli.js';
  let tested = false;
  const spawn = vi.fn((_node: string, args: string[]) => {
    if (args[2] === 'build') {
      expect(readdirSync(dist)).toEqual([]);
      writeFileSync(join(dist, 'new.js'), 'new');
    }
    if (args[1] === 'test') {
      expect(() => validateCheckout([], { root, npmPath, spawn })).toThrow(/in use/);
      expect(readFileSync(join(dist, 'new.js'), 'utf8')).toBe('new');
      tested = true;
    }
    return { status: 0 };
  });
  expect(validateCheckout([], { root, npmPath, spawn, entry: () => join(dist, 'new.js') })).toBe(0);
  expect(tested).toBe(true);
});

it.each([null, true] as const)('rejects unknown or dirty build state (%s)', sourceDirty => {
  const file = join(root, 'codebuddy-runtime.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...manifest, sourceDirty }));
  expect(() => builtEntry(root)).toThrow(/dirty|clean/i);
});

it('does not trust an environment revision over HEAD or a dirty checkout', () => {
  vi.stubEnv('CODEBUDDY_SOURCE_REVISION', 'a'.repeat(40));
  vi.stubEnv('CODEBUDDY_SOURCE_DIRTY', 'false');
  const { manifest } = writeRuntimeManifest(root);
  expect(manifest.sourceRevisionOrigin).toBe('git');
  expect(builtEntry(root)).toBe(join(root, 'dist/cli-boot.js'));
  writeFileSync(join(root, 'extra.ts'), 'export {};');
  expect(() => builtEntry(root)).toThrow(/dirty|clean/i);
  expect(writeRuntimeManifest(root).manifest.sourceDirty).toBe(true);
});

it('names the Git-free archive and never accepts two missing revisions', () => {
  renameSync(join(root, '.git'), join(root, 'saved-git'));
  vi.stubEnv('GIT_CEILING_DIRECTORIES', join(root, '..'));
  writeRuntimeManifest(root);
  expect(() => builtEntry(root)).toThrow(/archive.*git/i);
  vi.stubEnv('CODEBUDDY_SOURCE_REVISION', 'a'.repeat(40));
  vi.stubEnv('CODEBUDDY_SOURCE_DIRTY', 'false');
  writeRuntimeManifest(root);
  expect(() => builtEntry(root)).toThrow(/archive.*git/i);
});

it('rejects a missing manifest revision even in a checkout', () => {
  const file = join(root, 'codebuddy-runtime.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...manifest, sourceRevision: null }));
  expect(() => builtEntry(root)).toThrow(/revision/i);
});

it('does not re-attest JavaScript left by a removed TypeScript source', () => {
  const compiler = fileURLToPath(new URL('../../node_modules/typescript7/bin/tsc', import.meta.url));
  const source = join(root, 'src');
  mkdirSync(join(source, 'desktop'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'dist\ncodebuddy-runtime.json\ntmp/\n');
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { rootDir: 'src', outDir: 'dist', types: [], skipLibCheck: true },
    include: ['src/**/*.ts'],
  }));
  for (const file of ['retired.ts', 'cli-boot.ts', 'desktop/codebuddy-engine-adapter.ts']) {
    writeFileSync(join(source, file), 'export {};\n');
  }
  git('add', '.gitignore', 'tsconfig.json', 'src');
  git('commit', '-m', 'sources');
  const build = () => {
    let tested = false;
    const spawn = (_node: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
      if (args[2] === 'build') {
        execFileSync(process.execPath, [compiler, '-p', root], { cwd: root });
        writeRuntimeManifest(root);
      }
      if (args[1] === 'test') {
        expect(env.CODEBUDDY_TEST_CLI_ENTRY).toBe(join(root, 'dist/cli-boot.js'));
        tested = true;
      }
      return { status: 0 };
    };
    expect(validateCheckout([], { root, npmPath: 'npm-cli.js', spawn })).toBe(0);
    expect(tested).toBe(true);
    return readdirSync(join(root, 'dist'));
  };
  expect(build()).toContain('retired.js');
  renameSync(join(source, 'retired.ts'), join(root, 'retired.txt'));
  git('add', 'src/retired.ts', 'retired.txt');
  git('commit', '-m', 'retire source');
  expect(build()).not.toContain('retired.js');
});

it('rejects a clean product if HEAD changed during compilation, even with a matching manifest', () => {
  writeFileSync(join(root, '.gitignore'), 'dist\ncodebuddy-runtime.json\ntmp/\n');
  git('add', '.gitignore');
  git('commit', '-m', 'ignore validation output');
  let tested = false;
  const spawn = (_node: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
    if (args[2] === 'build') {
      git('commit', '--allow-empty', '-m', 'concurrent commit');
      const previous = readdirSync(join(root, 'tmp')).find(name => name.startsWith('previous-build-'))!;
      cpSync(join(root, 'tmp', previous, 'dist'), join(root, 'dist'), { recursive: true });
      writeRuntimeManifest(root);
      expect(builtEntry(root)).toBe(join(root, 'dist/cli-boot.js'));
    }
    if (args[1] === 'test') {
      expect(env.CODEBUDDY_TEST_CLI_ENTRY).toBeUndefined();
      tested = true;
    }
    return { status: 0 };
  };
  expect(validateCheckout([], { root, npmPath: 'npm-cli.js', spawn })).toBe(1);
  expect(tested).toBe(true);
});

it('retains only its latest backup and leaves unmarked lookalikes intact', () => {
  const tmp = join(root, 'tmp');
  const unrelated = join(tmp, 'previous-build-Ab1234');
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, 'notes'), 'keep');
  const build = (version: string) => {
    const spawn = (_node: string, args: string[]) => {
      if (args[2] === 'build') writeFileSync(join(root, 'dist/version'), version);
      return { status: 0 };
    };
    expect(validateCheckout([], { root, npmPath: 'npm-cli.js', spawn, entry: () => 'fixture' })).toBe(0);
  };
  build('first');
  build('second');
  build('third');
  expect(readFileSync(join(unrelated, 'notes'), 'utf8')).toBe('keep');
  const owned = readdirSync(tmp).filter(name => name !== 'previous-build-Ab1234');
  expect(owned).toHaveLength(1);
  expect(readFileSync(join(tmp, owned[0]!, 'dist/version'), 'utf8')).toBe('second');
});

// Windows does not deliver a catchable SIGINT via process.kill.
it.skipIf(process.platform === 'win32').each(['signal', 'exit code'])(
  'returns the validation lock after Ctrl+C when npm reports %s', outcome => {
  const scripts = join(root, 'scripts');
  mkdirSync(scripts);
  for (const file of ['validate.mjs', 'write-runtime-manifest.mjs', 'runtime-manifest-utils.cjs']) {
    cpSync(fileURLToPath(new URL('../../scripts/' + file, import.meta.url)), join(scripts, file));
  }
  const npm = join(root, 'test-npm.mjs');
  writeFileSync(npm, `
    import fs from 'node:fs';
    const step = process.argv.slice(2).join(' ');
    fs.appendFileSync('steps', step + '\\n');
    if (${outcome === 'exit code'}) {
      // On the last step there is no next spawn to catch a lost interrupt.
      if (step !== 'run check:no-hardcoded-models') process.exit(step === 'run build' ? 1 : 0);
      process.on('SIGINT', () => process.exit(0));
    }
    process.kill(process.ppid, 'SIGINT');
    setTimeout(() => process.exit(1), 3000);
  `);
  const result = spawnSync(process.execPath, [join(scripts, 'validate.mjs')], {
    cwd: root, env: { ...process.env, npm_execpath: npm }, timeout: 8000,
  });
  expect(result.status, result.stderr.toString()).toBe(130);
  const steps = readFileSync(join(root, 'steps'), 'utf8').trim().split('\n');
  if (outcome === 'signal') expect(steps).toEqual(['run lint']);
  else expect(steps.at(-1)).toBe('run check:no-hardcoded-models');
  expect(existsSync(join(root, 'tmp/validation-product.lock'))).toBe(false);
});

it.each(['owned', 'pre-existing', 'modified', 'same size', 'removed', 'failed'])('cleans only its own companion build (%s)', async kind => {
  const dist = join(root, 'packages/companion-core/dist');
  const warning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const old = join(dist, 'retired.js');
  const notes = join(dist, 'notes');
  mkdirSync(join(root, 'packages/companion-core'), { recursive: true });
  if (kind === 'pre-existing') {
    mkdirSync(dist);
    writeFileSync(notes, 'keep');
  }
  const build = (first: boolean) => {
    const spawn = (_node: string, args: string[]) => {
      if (args[2] === 'build') {
        mkdirSync(dist, { recursive: true });
        if (first) writeFileSync(old, 'retired');
        else {
          if (kind === 'owned' || kind === 'removed') expect(readdirSync(dist)).toEqual([]);
          else if (kind === 'same size') expect(readFileSync(old, 'utf8')).toBe('changed');
          else if (kind === 'failed') expect(readFileSync(old, 'utf8')).toBe('retired');
          else expect(readFileSync(notes, 'utf8')).toBe('keep');
        }
        if (kind === 'failed' && first) return { status: 1 };
        writeFileSync(join(dist, 'index.js'), 'built');
      }
      return { status: 0 };
    };
    expect(validateCheckout([], { root, npmPath: 'npm-cli.js', spawn, entry: () => 'fixture' }))
      .toBe(first && kind === 'failed' ? 1 : 0);
  };
  try {
    build(true);
    if (kind === 'modified') writeFileSync(notes, 'keep');
    if (kind === 'removed') renameSync(dist, dist + '-saved');
    if (kind === 'same size') {
      const previous = lstatSync(old, { bigint: true });
      // Keep the inode and size fixed, including on coarse timestamp filesystems.
      const end = Date.now() + 2000;
      writeFileSync(old, 'changed');
      while (lstatSync(old, { bigint: true }).ctimeNs === previous.ctimeNs && Date.now() < end) {
        await new Promise(resolve => setTimeout(resolve, 20));
        writeFileSync(old, 'changed');
      }
      expect(lstatSync(old, { bigint: true }).ctimeNs).not.toBe(previous.ctimeNs);
    }
    warning.mockClear();
    build(false);
    if (kind === 'owned') expect(warning).not.toHaveBeenCalled();
    else expect(warning).toHaveBeenCalledWith(expect.stringMatching(/companion-core\/dist.*not cleaned.*manually.*validation-companion/i));
    expect(readFileSync(join(dist, 'index.js'), 'utf8')).toBe('built');
  } finally { warning.mockRestore(); }
});
