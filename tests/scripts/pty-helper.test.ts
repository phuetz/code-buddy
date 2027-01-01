import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestDir } from '../helpers/tmp.js';

const manifest = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const script = 'fix-pty-helper.cjs';

describe.skipIf(process.platform === 'win32')('npm postinstall for node-pty on macOS', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pty-install-')));
    expect(manifest.scripts.postinstall).toBe('node ' + script);
    expect(manifest.files).toContain(script);
    fs.copyFileSync(new URL('../../' + script, import.meta.url), path.join(root, script));
  });
  afterEach(() => removeTestDir(root));

  function install(platform = 'darwin', arch = 'arm64') {
    execFileSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
      Object.defineProperty(process, 'arch', { value: ${JSON.stringify(arch)} });
      require('./${script}');
    `], { cwd: root });
  }
  function helper(arch: string) {
    const dir = path.join(root, 'node_modules', 'node-pty', 'prebuilds', 'darwin-' + arch);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'spawn-helper');
  }
  const mode = (file: string) => fs.statSync(file).mode & 0o777;

  it.each(['arm64', 'x64'])('repairs only the %s helper and preserves existing permissions', arch => {
    const file = helper(arch);
    const other = helper(arch === 'arm64' ? 'x64' : 'arm64');
    for (const target of [file, other]) {
      fs.writeFileSync(target, 'fixture');
      fs.chmodSync(target, 0o644);
    }
    install('linux', arch);
    expect(mode(file)).toBe(0o644);
    install('darwin', arch);
    expect(mode(file)).toBe(0o755);
    expect(mode(other)).toBe(0o644);
    fs.chmodSync(file, 0o700);
    install('darwin', arch);
    expect(mode(file)).toBe(0o700);
  });

  it('repairs a local helper even when Node preserves a symlink above the package', () => {
    const file = helper('arm64');
    fs.writeFileSync(file, 'fixture');
    fs.chmodSync(file, 0o644);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(root, alias, 'dir');
    const preload = path.join(root, 'platform.cjs');
    fs.writeFileSync(preload, `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
    `);
    execFileSync(process.execPath, ['--preserve-symlinks-main', '-r', preload, path.join(alias, script)]);
    expect(mode(file)).toBe(0o755);
  });

  it('does not follow a linked node-pty directory', () => {
    const file = helper('arm64');
    fs.writeFileSync(file, 'fixture');
    fs.chmodSync(file, 0o600);
    const dependency = path.join(root, 'node_modules', 'node-pty');
    const shared = path.join(root, 'shared');
    fs.renameSync(dependency, shared);
    fs.symlinkSync(shared, dependency, 'dir');
    install();
    expect(mode(file)).toBe(0o600);
  });

  it('requires Darwin to reject links in every component at open time, without a weaker retry', () => {
    const file = helper('arm64');
    fs.writeFileSync(file, 'fixture');
    fs.chmodSync(file, 0o600);
    const result = spawnSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      const fs = require('node:fs');
      const open = fs.openSync;
      let attempts = 0;
      fs.openSync = (name, flags, ...args) => {
        if (name !== ${JSON.stringify(file)}) return open(name, flags, ...args);
        attempts++;
        // Darwin rejects combining O_NOFOLLOW_ANY and O_NOFOLLOW (EINVAL).
        const any = fs.constants.O_NOFOLLOW_ANY ?? 0x20000000;
        if (!(flags & any) || (flags & fs.constants.O_NOFOLLOW)) process.exitCode = 1;
        throw Object.assign(new Error(), { code: 'ELOOP' });
      };
      require('./${script}');
      if (attempts !== 1) throw new Error('expected exactly one guarded open');
    `], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(mode(file)).toBe(0o600);
  });

  it('does not chmod a different file opened after a directory change', () => {
    const file = helper('arm64');
    fs.writeFileSync(file, 'fixture');
    const other = path.join(root, 'other');
    fs.writeFileSync(other, 'fixture');
    fs.chmodSync(other, 0o600);
    execFileSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      const fs = require('node:fs');
      const open = fs.openSync;
      // Model a parent replaced for the duration of open() alone.
      fs.openSync = (name, ...args) => open(name.endsWith('spawn-helper') ? 'other' : name, ...args);
      require('./${script}');
    `], { cwd: root });
    expect(mode(other)).toBe(0o600);
  });

  it('checks the opened identity again after a temporary parent substitution', () => {
    const file = helper('arm64');
    const dir = path.dirname(file);
    const shared = path.join(root, 'shared');
    const other = path.join(shared, 'spawn-helper');
    fs.mkdirSync(shared);
    for (const target of [file, other]) {
      fs.writeFileSync(target, 'fixture');
      fs.chmodSync(target, 0o600);
    }
    execFileSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      const fs = require('node:fs');
      const dir = ${JSON.stringify(dir)};
      const realpath = fs.realpathSync;
      const open = fs.openSync;
      let swapped = false, restored = false;
      fs.realpathSync = (name, ...args) => {
        const result = realpath(name, ...args);
        if (!swapped && name === ${JSON.stringify(file)}) {
          fs.renameSync(dir, dir + '.local');
          fs.symlinkSync(${JSON.stringify(shared)}, dir);
          swapped = true;
        }
        return result;
      };
      fs.openSync = (name, ...args) => {
        try {
          return open(name, ...args);
        } finally {
          // A real Darwin kernel can refuse this open before lstat is repeated.
          if (swapped && name === ${JSON.stringify(file)}) {
            fs.renameSync(dir, dir + '.link');
            fs.renameSync(dir + '.local', dir);
            restored = true;
          }
        }
      };
      require('./${script}');
      if (!restored) throw new Error('substitution did not cover open');
    `], { cwd: root });
    expect(mode(other)).toBe(0o600);
    expect(mode(file)).toBe(0o600);
  });

  it.each([0o4644, 0o2644, 0o1644])('leaves special mode %i untouched', bits => {
    const file = helper('arm64');
    fs.writeFileSync(file, 'fixture');
    try {
      fs.chmodSync(file, bits);
    } catch (error) {
      if (!['EFTYPE', 'EPERM', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    if ((fs.statSync(file).mode & 0o7777) === bits) {
      install();
      expect(fs.statSync(file).mode & 0o7777).toBe(bits);
    }
    // Some kernels refuse or strip the bit on regular files. Exercise the
    // same decision with the requested mode on the real open descriptor.
    execFileSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      const fs = require('node:fs');
      const stat = fs.fstatSync;
      const lstat = fs.lstatSync;
      fs.lstatSync = (name, ...args) => {
        const result = lstat(name, ...args);
        if (name === ${JSON.stringify(file)} && typeof result.mode === 'bigint') {
          result.mode = (result.mode & ~0o7777n) | BigInt(${bits});
        }
        return result;
      };
      let checked = false;
      fs.fstatSync = (...args) => {
        const result = stat(...args);
        if (typeof result.mode === 'bigint') {
          result.mode = (result.mode & ~0o7777n) | BigInt(${bits});
          checked = true;
        }
        return result;
      };
      fs.fchmodSync = () => { process.exitCode = 1; };
      require('./${script}');
      if (!checked) throw new Error('mode not checked');
    `], { cwd: root });
  });

  it('warns without aborting installation if the optional helper is read-only', () => {
    const file = helper('arm64');
    fs.writeFileSync(file, 'fixture');
    fs.chmodSync(file, 0o644);
    const result = spawnSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      require('node:fs').fchmodSync = () => { throw Object.assign(new Error(), { code: 'EROFS' }); };
      require('./${script}');
    `], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/node-pty.*EROFS/);
    expect(mode(file)).toBe(0o644);
  });

  it('allows an absent optional package and leaves linked files alone', () => {
    install();
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'fixture', { mode: 0o600 });
    fs.symlinkSync(outside, helper('arm64'));
    install();
    expect(mode(outside)).toBe(0o600);
    fs.linkSync(outside, helper('x64'));
    install('darwin', 'x64');
    expect(mode(outside)).toBe(0o600);
  });
});
