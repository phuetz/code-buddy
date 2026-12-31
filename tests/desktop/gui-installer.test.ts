/**
 * `buddy install-gui` must not announce a GUI it could not install: a missing
 * `cowork/` (npm package), a failed electron-rebuild or build, or a missing
 * Electron executable stops with an error and no success line.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, resolve } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { GuiInstallError, runGuiInstall, type GuiInstallDeps } from '../../src/desktop/installer.js';
import { electronExecutablePath } from '../../src/desktop/electron-paths.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { resolveNpmLaunch } from '../../src/tools/local-binary-launch.js';

const root = resolve('/opt/codebuddy');
const cowork = resolve(root, 'cowork');
const entryPoint = resolve(cowork, 'dist-electron', 'main', 'index.js');
const renderer = resolve(cowork, 'dist', 'index.html');
const preload = resolve(cowork, 'dist-electron', 'preload', 'index.js');
const buildEntries = [entryPoint, renderer, preload];
const executable = resolve(cowork, 'node_modules', 'electron', 'dist', 'electron');

interface Fake {
  deps: GuiInstallDeps;
  runs: string[];
  logs: string[];
  files: Set<string>;
}

function fake(options: {
  files?: string[];
  failOn?: string;
  electron?: boolean;
  buildFiles?: string[];
} = {}): Fake {
  const files = new Set(options.files ?? [resolve(cowork, 'package.json'), resolve(cowork, 'node_modules')]);
  const runs: string[] = [];
  const logs: string[] = [];
  const deps: GuiInstallDeps = {
    projectRoot: root,
    platform: 'linux',
    exists: (pathValue) => files.has(pathValue),
    isFile: (pathValue) => files.has(pathValue),
    run: (command, args) => {
      const line = [command, ...args].join(' ');
      runs.push(line);
      if (options.failOn && line.includes(options.failOn)) throw new Error(`${options.failOn} exited with 1`);
      if (line === 'npm run build:vite') {
        for (const file of options.buildFiles ?? buildEntries) files.add(file);
      }
    },
    electronExecutable: () => (options.electron === false ? null : executable),
    log: (message) => logs.push(message),
  };
  return { deps, runs, logs, files };
}

function succeeded(logs: string[]): boolean {
  return logs.some((line) => line.includes('installed successfully'));
}

describe('buddy install-gui', () => {
  it('refuses from the npm package (no cowork/) before downloading anything', () => {
    const run = fake({ files: [] });
    expect(() => runGuiInstall(run.deps)).toThrow(GuiInstallError);
    expect(() => runGuiInstall(run.deps)).toThrow(/cowork\/ is missing.*source checkout/s);
    expect(run.runs).toEqual([]);
    expect(succeeded(run.logs)).toBe(false);
  });

  it('fails when electron-rebuild fails', () => {
    const run = fake({ failOn: 'npm run rebuild' });
    expect(() => runGuiInstall(run.deps)).toThrow(/electron-rebuild failed: npm run rebuild exited with 1/);
    expect(succeeded(run.logs)).toBe(false);
  });

  it('fails when the Electron executable is absent, even with a .bin shim', () => {
    const run = fake({ electron: false });
    expect(() => runGuiInstall(run.deps)).toThrow(/Electron executable is missing/);
    expect(run.runs).not.toContain('npm run rebuild');
    expect(succeeded(run.logs)).toBe(false);
  });

  it('fails when the Cowork build fails or produces no entry point', () => {
    const failed = fake({ failOn: 'npm run build:vite' });
    expect(() => runGuiInstall(failed.deps)).toThrow(/Building Cowork failed/);
    expect(succeeded(failed.logs)).toBe(false);

    const empty = fake({ buildFiles: [] });
    expect(() => runGuiInstall(empty.deps)).toThrow(/produced no/);
    expect(succeeded(empty.logs)).toBe(false);
  });

  it('rebuilds a partial Cowork installation and skips Vite once every entry exists', () => {
    const run = fake({ buildFiles: [renderer, preload] });
    run.files.add(entryPoint);
    runGuiInstall(run.deps);
    expect(run.runs).toEqual(['npm run rebuild', 'npm run build:vite']);
    expect(succeeded(run.logs)).toBe(true);

    run.runs.length = 0;
    runGuiInstall(run.deps);
    expect(run.runs).toEqual(['npm run rebuild']);
  });

  it.each([renderer, preload])('refuses a partial build that did not produce %s', (missing) => {
    const run = fake({ buildFiles: buildEntries.filter(file => file !== missing) });
    expect(() => runGuiInstall(run.deps)).toThrow(/Building Cowork/);
    expect(succeeded(run.logs)).toBe(false);
  });

  it('reports success only after every step from a source checkout', () => {
    const run = fake({ files: [resolve(cowork, 'package.json')] });
    runGuiInstall(run.deps);
    expect(run.runs).toEqual(['npm install', 'npm run rebuild', 'npm run build:vite']);
    expect(succeeded(run.logs)).toBe(true);
  });

  it('passes the npm JavaScript CLI and Cowork paths with spaces directly to Node on Windows', () => {
    const dir = makeTmpDir('cowork with spaces-');
    const npmCli = resolve(dir, 'npm-cli.js');
    const coworkDir = resolve(dir, 'cowork');
    const run = fake({ files: [resolve(coworkDir, 'package.json')] });
    const launch = vi.fn((_command: string, args: string[]) => {
      if (args.at(-1) === 'build:vite') {
        for (const entry of buildEntries) run.files.add(resolve(coworkDir, entry.slice(cowork.length + 1)));
      }
    });
    try {
      writeFileSync(npmCli, '');
      vi.stubEnv('npm_execpath', npmCli);
      runGuiInstall({ ...run.deps, projectRoot: dir, platform: 'win32', run: launch });
      expect(launch.mock.calls).toEqual([
        [process.execPath, [npmCli, 'install'], coworkDir],
        [process.execPath, [npmCli, 'run', 'rebuild'], coworkDir],
        [process.execPath, [npmCli, 'run', 'build:vite'], coworkDir],
      ]);
      expect(succeeded(run.logs)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      removeTestDir(dir);
    }
  });

  it.each(['pnpm.cjs', 'yarn.js'])('does not use %s as npm under Windows', (name) => {
    const dir = makeTmpDir('foreign package manager-');
    const cli = resolve(dir, name);
    try {
      writeFileSync(cli, '');
      vi.stubEnv('npm_execpath', cli);
      expect(resolveNpmLaunch(['install'], 'win32').args).not.toContain(cli);
    } finally {
      vi.unstubAllEnvs();
      removeTestDir(dir);
    }
  });
});

describe('electronExecutablePath', () => {
  function withElectronFixture(check: (base: string, packageDir: string) => void): void {
    const base = realpathSync(mkdtempSync(resolve(tmpdir(), 'cb-electron-dist-')));
    const packageDir = resolve(base, 'node_modules', 'electron');
    mkdirSync(resolve(packageDir, 'dist'), { recursive: true });
    try {
      check(base, packageDir);
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }

  function write(file: string, contents = ''): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }

  it('follows path.txt into dist/ and ignores a lone .bin shim', () => {
    withElectronFixture((base, packageDir) => {
      const entry = 'Electron.app/Contents/MacOS/Electron';
      write(resolve(packageDir, 'path.txt'), entry + '\n');
      write(resolve(base, 'node_modules', '.bin', 'electron'));
      expect(electronExecutablePath(base)).toBeNull();

      const binary = resolve(packageDir, 'dist', entry);
      write(binary);
      expect(electronExecutablePath(base)).toBe(binary);
    });
  });

  it('requires a relative path strictly inside dist/', () => {
    withElectronFixture((base, packageDir) => {
      mkdirSync(resolve(packageDir, 'dist', 'folder'));
      write(resolve(packageDir, 'fixture'));
      write(resolve(packageDir, 'dist', 'inside'));
      for (const entry of [resolve(packageDir, 'dist', 'inside'), '../fixture', '.', 'folder']) {
        write(resolve(packageDir, 'path.txt'), entry);
        expect(electronExecutablePath(base), entry).toBeNull();
      }
    });
  });

  it.skipIf(process.platform === 'win32')('checks the canonical file behind a symlink', () => {
    withElectronFixture((base, packageDir) => {
      const outside = resolve(packageDir, 'fixture');
      write(outside);
      symlinkSync(outside, resolve(packageDir, 'dist', 'linked-file'));
      write(resolve(packageDir, 'path.txt'), 'linked-file');
      expect(electronExecutablePath(base)).toBeNull();
    });
  });
});
