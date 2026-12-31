import fs from 'node:fs';
import path from 'node:path';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { addNativeSandboxAdditionalPath, setNativeSandboxAdditionalPaths } from '../../src/security/native-sandbox.js';
import { executableCandidates } from '../../src/utils/command-exists.js';
import * as trust from '../../src/utils/trusted-rtk.js';
import { isRTKAvailable, resetRTKCache, wrapWithRTK } from '../../src/utils/rtk-compressor.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', () => ({
  spawn: spawnMock,
}));

import {
  getRtkRewriteTimeoutMs,
  isRtkRewriteEnabled,
  rewriteCommandWithRtk,
} from '../../src/tools/bash/rtk-rewrite.js';

const ENV_KEYS = [
  'CODEBUDDY_RTK',
  'CODEBUDDY_RTK_REWRITE',
  'CODEBUDDY_RTK_TIMEOUT_MS',
  'GROK_API_KEY',
];

function mockRtkProcess(stdoutText: string, exitCode = 0): void {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.kill = vi.fn();

  spawnMock.mockReturnValue(proc);

  queueMicrotask(() => {
    if (stdoutText) stdout.write(stdoutText);
    stdout.end();
    stderr.end();
    proc.emit('close', exitCode);
  });
}

describe('RTK command rewrite integration', () => {
  let bin: string;
  let executable: string;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    spawnMock.mockReset();
    bin = makeTmpDir('rtk-bin-');
    executable = path.join(bin, process.platform === 'win32' ? 'rtk.exe' : 'rtk');
    fs.writeFileSync(executable, '', { mode: 0o755 });
    vi.stubEnv('PATH', bin);
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    setNativeSandboxAdditionalPaths([]);
    resetWorkspaceIsolation();
    resetRTKCache();
    vi.unstubAllEnvs();
    removeTestDir(bin);
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('skips the session binary, npm shims and a symlink into the session', async () => {
    const session = path.join(bin, 'project');
    const npm = path.join(bin, 'node_modules', '.bin');
    fs.mkdirSync(npm, { recursive: true });
    fs.mkdirSync(session);
    const local = path.join(session, path.basename(executable));
    fs.copyFileSync(executable, local);
    fs.copyFileSync(executable, path.join(npm, path.basename(executable)));
    const link = path.join(bin, 'links');
    fs.mkdirSync(link);
    if (process.platform !== 'win32') fs.symlinkSync(local, path.join(link, 'rtk'));
    vi.stubEnv('PATH', [session, npm, link, bin].join(path.delimiter));
    vi.stubEnv('CODEBUDDY_RTK_REWRITE', 'true');
    mockRtkProcess('rewritten');
    expect((await rewriteCommandWithRtk('echo probe', session)).rewritten).toBe(true);
    expect(spawnMock.mock.calls[0]?.[0]).toBe(executable);
  });

  it.each(['cwd', 'additional'])('allows an external RTK with a missing %s path', async kind => {
    const missing = path.join(bin, 'project', 'future');
    if (kind === 'additional') getWorkspaceIsolation().addAllowedPath(missing);
    vi.stubEnv('CODEBUDDY_RTK_REWRITE', 'true');
    mockRtkProcess('rewritten');
    const result = await rewriteCommandWithRtk('echo probe', kind === 'cwd' ? missing : process.cwd());
    expect(result.rewritten).toBe(true);
    expect(spawnMock.mock.calls[0]?.[0]).toBe(executable);
  });

  it('refuses a project shim shadowing the external command in the legacy wrapper', () => {
    const local = path.join(bin, 'project');
    fs.mkdirSync(local);
    fs.copyFileSync(executable, path.join(local, path.basename(executable)));
    getWorkspaceIsolation().addAllowedPath(local);
    vi.stubEnv('PATH', [local, bin].join(path.delimiter));
    expect(isRTKAvailable()).toBe(false);
    vi.stubEnv('PATH', bin);
    expect(isRTKAvailable()).toBe(true);
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', bin);
    fs.mkdirSync(path.join(bin, 'imported-document'));
    expect(isRTKAvailable()).toBe(false);
  });

  it.each(['session', 'npm', 'late'])('rejects a bare rewrite shadowed by a %s shim', async kind => {
    const session = path.join(bin, 'project');
    const first = kind === 'npm' ? path.join(bin, 'node_modules', '.bin') : session;
    fs.mkdirSync(first, { recursive: true });
    const install = () => fs.copyFileSync(executable, path.join(first, path.basename(executable)));
    if (kind === 'late') queueMicrotask(install);
    else install();
    vi.stubEnv('PATH', [first, bin].join(path.delimiter));
    vi.stubEnv('CODEBUDDY_RTK_REWRITE', 'true');
    mockRtkProcess('rtk git status');
    expect(await rewriteCommandWithRtk('git status', session))
      .toMatchObject({ rewritten: false, command: 'git status' });
    expect(spawnMock.mock.calls.map(call => call[0])).toEqual([executable]);
  });

  it('checks the supplied session directory again on a cache hit', () => {
    expect(isRTKAvailable()).toBe(true);
    expect(isRTKAvailable(bin)).toBe(false);
    expect(wrapWithRTK('git status', bin)).toBe('git status');
  });

  it('excludes --add-dir from both lookup modes, even after warming the cache', async () => {
    expect(isRTKAvailable()).toBe(true);
    addNativeSandboxAdditionalPath(bin);
    vi.stubEnv('CODEBUDDY_RTK_REWRITE', 'true');
    expect(isRTKAvailable()).toBe(false);
    expect((await rewriteCommandWithRtk('git status')).rewritten).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('considers cwd and PowerShell scripts before PATH executables on Windows', () => {
    const env = { PATH: 'C:\\local;D:\\tools', PATHEXT: '.EXE;.CMD' };
    const paths = trust.shellRtkCandidates('C:\\session', env, 'win32').map(file => file.toLowerCase());
    const external = paths.indexOf('d:\\tools\\rtk.exe');
    expect(external).toBeGreaterThan(0);
    for (const shadow of ['c:\\session\\rtk.cmd', 'c:\\session\\rtk.exe', 'c:\\local\\rtk.ps1']) {
      expect(paths.slice(0, external)).toContain(shadow);
    }
    for (const prefix of ['\\local', '/local', 'C:local', '.']) {
      expect(trust.shellRtkCandidates('C:\\session', { ...env, PATH: prefix + ';' + env.PATH }, 'win32')).toEqual([]);
    }
  });

  it('handles Windows PATH separators and checks script extensions in every directory', () => {
    const cwd = 'C:\\session';
    const paths = trust.shellRtkCandidates(cwd, { Path: ';C:\\bin;;D:\\tools;' }, 'win32');
    for (const ext of ['.VBS', '.JS', '.WSH', '.PS1', '.EXE']) {
      expect(paths).toContain('C:\\bin\\rtk' + ext);
    }
    expect(trust.shellRtkCandidates(cwd, { pAtH: 'C:\\bin', PathExt: '.CUSTOM' }, 'win32'))
      .toContain('C:\\bin\\rtk.CUSTOM');
    expect(trust.shellRtkCandidates('/proj', { PATH: '/usr/bin:' }, 'linux')).toEqual([]);
  });

  it('does not borrow PATH or PATHEXT from a different host', () => {
    vi.stubEnv('PATHEXT', '.HOST');
    expect(executableCandidates('rtk', 'C:\\app', {}, 'win32')).toEqual([]);
    expect(executableCandidates('rtk', 'C:\\app', { Path: 'C:\\bin' }, 'win32')).toContain('C:\\bin\\rtk.EXE');
  });

  it('uses the requested POSIX lookup on a Windows host', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(trust.shellRtkCandidates('/proj', { PATH: '/usr/bin' }, 'linux')).toEqual(['/usr/bin/rtk']);
    } finally { Object.defineProperty(process, 'platform', platform); }
  });

  it('passes mixed-case Windows keys through rewrite and both shell checks', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const original = process.env;
    const external = 'D:\\tools\\rtk.exe';
    // Simulate Windows file lookup only. Exercise the real filtered and host candidate lists.
    const resolve = vi.spyOn(trust, 'trustedRtk').mockImplementation((_cwd, paths) =>
      paths.some(file => file.toLowerCase() === external.toLowerCase()) ? external : undefined);
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env = { Path: 'D:\\tools;', PathExt: '.EXE;.CMD', ComSpec: 'cmd.exe', CODEBUDDY_RTK: '1' };
      mockRtkProcess('rtk git status');
      const result = await rewriteCommandWithRtk('git status', 'C:\\project');
      expect(result).toMatchObject({ rewritten: true, command: 'rtk git status' });
      expect(spawnMock.mock.calls[0]?.[2].env).toMatchObject({ PATH: 'D:\\tools;', PATHEXT: '.EXE;.CMD', COMSPEC: 'cmd.exe' });
      expect(isRTKAvailable('C:\\project')).toBe(true);
    } finally {
      process.env = original;
      Object.defineProperty(process, 'platform', platform);
      resolve.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32').each(['rtk.ps1', 'rtk.cmd', 'rtk.exe'])('refuses Windows session %s', file => {
    const session = path.join(bin, 'project');
    fs.mkdirSync(session);
    vi.stubEnv('PATHEXT', '.EXE;.CMD');
    if (file.endsWith('.ps1')) vi.stubEnv('PATH', [session, bin].join(path.delimiter));
    expect(isRTKAvailable(session)).toBe(true);
    fs.writeFileSync(path.join(session, file), '');
    expect(isRTKAvailable(session)).toBe(false);
  });

  it('is opt-in', async () => {
    expect(isRtkRewriteEnabled()).toBe(false);

    const result = await rewriteCommandWithRtk('git status');

    expect(result).toMatchObject({
      command: 'git status',
      rewritten: false,
      reason: 'disabled',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('uses stdout as the rewrite even when rtk exits non-zero', async () => {
    process.env.CODEBUDDY_RTK = '1';
    process.env.GROK_API_KEY = 'xai-secret-should-not-leak';
    mockRtkProcess('rtk git status\n', 3);

    const result = await rewriteCommandWithRtk('git status');

    expect(result).toMatchObject({
      originalCommand: 'git status',
      command: 'rtk git status',
      rewritten: true,
    });
    expect(spawnMock).toHaveBeenCalledWith(
      executable,
      ['rewrite', 'git status'],
      expect.objectContaining({
        shell: false,
        env: expect.not.objectContaining({
          GROK_API_KEY: 'xai-secret-should-not-leak',
        }),
      }),
    );
  });

  it('falls back to the original command when rtk proposes nothing', async () => {
    process.env.CODEBUDDY_RTK_REWRITE = 'true';
    mockRtkProcess('', 1);

    const result = await rewriteCommandWithRtk('echo ok');

    expect(result).toMatchObject({
      command: 'echo ok',
      rewritten: false,
      reason: 'no-rewrite',
    });
  });

  it('ignores already-prefixed rtk commands', async () => {
    process.env.CODEBUDDY_RTK = 'auto';

    const result = await rewriteCommandWithRtk('rtk git status');

    expect(result).toMatchObject({
      command: 'rtk git status',
      rewritten: false,
      reason: 'already-rtk',
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('bounds rewrite timeout configuration', () => {
    process.env.CODEBUDDY_RTK_TIMEOUT_MS = '25';
    expect(getRtkRewriteTimeoutMs()).toBe(1000);

    process.env.CODEBUDDY_RTK_TIMEOUT_MS = '250';
    expect(getRtkRewriteTimeoutMs()).toBe(250);
  });
});
