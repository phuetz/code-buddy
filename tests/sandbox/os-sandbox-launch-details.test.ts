import { getShellConfiguration } from '../../src/utils/shell-configuration.js';
import { closeSync, existsSync, mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { SpawnOptions } from 'node:child_process';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('fs', async original => {
  const fs = await original<typeof import('fs')>();
  return { ...fs, closeSync: vi.fn(fs.closeSync) };
});

const spawned = vi.hoisted(() => [] as Array<{ args: string[]; detached?: boolean; stdio?: SpawnOptions['stdio']; proc: { pid?: number; emit: (event: string, value: unknown) => void; stdout: PassThrough; stderr: PassThrough; control: PassThrough } }>);
vi.mock('child_process', async (original) => ({
  ...(await original<typeof import('child_process')>()),
  spawn: vi.fn((_command: string, args: string[], options?: SpawnOptions) => {
    // A peer may hold its end open after the writer finishes.
    const control = new PassThrough({ autoDestroy: false });
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true, unref: vi.fn(),
      control, stdio: [null, null, null, control],
    });
    spawned.push({ args, proc, detached: options?.detached, stdio: options?.stdio });
    return proc;
  }),
}));

vi.mock('../../src/utils/child-timeout.js', () => ({
  spawnTimed: vi.fn((...args: Parameters<typeof spawn>) => spawn(...args)), stopTimedOutChild: vi.fn(),
}));
import { spawnTimed, stopTimedOutChild } from '../../src/utils/child-timeout.js';
import { spawn } from 'child_process';
import { buildBubblewrapArgs, OSSandbox, detectCapabilities, clearCapabilitiesCache, setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';

const forced = (backend: string) => Object.assign(new OSSandbox(), { initialized: true, backend });

describe('OS sandbox launch details', () => {
  afterEach(() => { vi.restoreAllMocks(); spawned.length = 0; });

  it.each(['abort', 'exit then abort', 'exit then timeout'])('uses Windows job supervision on %s', async order => {
    vi.useFakeTimers();
    const sandbox = forced('none');
    const controller = new AbortController();
    sandbox.updateConfig({ allowUnsandboxed: true, abortSignal: controller.signal, timeout: 50 });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const run = sandbox.exec('cmd', ['/c', 'echo ok']);
      const { proc } = spawned[0]!;
      if (order.startsWith('exit')) proc.emit('exit', 0);
      if (order.endsWith('timeout')) vi.advanceTimersByTime(51);
      else controller.abort();
      proc.emit('close', null);
      expect(await run).toMatchObject({ timedOut: order.endsWith('timeout') });
      expect(spawnTimed).toHaveBeenCalledWith('cmd', ['/c', 'echo ok'], expect.anything(), true);
      expect(stopTimedOutChild).toHaveBeenCalledWith(proc);
    } finally { vi.useRealTimers(); Object.defineProperty(process, 'platform', platform); }
  });

  it('masks the entire existing profile inside Bubblewrap, even without review', () => {
    const root = makeTmpDir('profile-mask-');
    const profile = join(root, 'profile');
    mkdirSync(profile);
    vi.stubEnv('CODEBUDDY_HOME', profile);
    try {
      const sandbox = new OSSandbox({ workDir: root, readWritePaths: [root], mode: 'workspace-write' });
      const args = buildBubblewrapArgs('true', [], sandbox.getConfig());
      expect(args.join('|')).toContain(`--tmpfs|${profile}|--remount-ro|${profile}`);
    } finally { vi.unstubAllEnvs(); removeTmpDir(root); }
  });

  it.skipIf(process.platform !== 'linux' || process.arch !== 'x64')(
    'reserves a missing custom profile in the Linux creation broker', async () => {
      const root = makeTmpDir('profile-broker-');
      vi.stubEnv('CODEBUDDY_HOME', join(root, 'future-profile'));
      try {
        const sandbox = forced('bubblewrap');
        sandbox.updateConfig({ workDir: root, readWritePaths: [root], mode: 'workspace-write' });
        const run = sandbox.exec('true');
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        const { proc, args } = spawned[0]!;
        proc.emit('close', 0);
        await run;
        expect(args.at(-2)?.split(',')).toContain('future-profile');
      } finally { vi.unstubAllEnvs(); removeTmpDir(root); }
    });

  it('uses the selected interpreter for a workspace command', async () => {
    const sandbox = forced('bubblewrap');
    const exec = vi.spyOn(sandbox, 'exec').mockResolvedValue({ sandboxed: true } as never);
    await sandbox.execShellTracked('echo ok');
    const shell = getShellConfiguration();
    expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([shell.executable, [...shell.argsPrefix, 'echo ok']]);
  });

  it('gives each Seatbelt launch its own profile file', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1);
    const sandbox = forced('seatbelt');
    const runs = [sandbox.exec('true'), sandbox.exec('true')];
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    expect(spawned.every(s => s.detached === (process.platform !== 'win32'))).toBe(true);
    expect(new Set(spawned.map(({ args }) => args[args.indexOf('-f') + 1])).size).toBe(2);
    spawned.forEach(({ proc }) => proc.emit('close', 0));
    await Promise.all(runs);
  });

  it.skipIf(process.platform !== 'linux' || process.arch !== 'x64').each(['landlock', 'bubblewrap'])(
    'waits for close and keeps the output of a cancelled %s command', async backend => {
      const controller = new AbortController();
      const sandbox = forced(backend);
      sandbox.updateConfig({ abortSignal: controller.signal });
      const run = sandbox.exec('true');
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      const { proc, detached } = spawned[0]!;
      vi.spyOn(process, 'kill').mockReturnValue(true);
      proc.pid = 12345;
      proc.stdout.write('partial');
      controller.abort();
      proc.emit('error', new Error('The operation was aborted'));
      proc.stdout.write(' output');
      proc.emit('close', null);
      expect(await run).toMatchObject({ stdout: 'partial output', stderr: 'Command aborted by user', sandboxed: true });
      expect(detached).toBe(backend === 'landlock');
    });

  it.each(['unavailable backend', 'excluded command'])('cancels a command run outside the sandbox (%s)', async (why) => {
    const controller = new AbortController();
    const sandbox = forced('none');
    sandbox.updateConfig({
      abortSignal: controller.signal, allowUnsandboxed: true,
      ...(why === 'excluded command' ? { excludedCommands: ['true'] } : {}),
    });
    const run = sandbox.execShellTracked('true');
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    const { proc } = spawned[0]!;
    proc.stdout.write('partial');
    expect(spawned[0]!.detached).toBe(process.platform !== 'win32');
    controller.abort();
    proc.emit('close', null);
    expect(await run).toMatchObject({ stdout: 'partial', stderr: 'Command aborted by user', sandboxed: false });
  });

  it('does not call itself available when only Docker was detected', async () => {
    expect(await forced('docker').isAvailable()).toBe(false);
  });
});

it.each([true, false])('handles timeout then error with a started child = %s', async started => {
  vi.useFakeTimers();
  vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const sandbox = forced('none');
    sandbox.updateConfig({ timeout: 10, allowUnsandboxed: true });
    const run = sandbox.exec('true');
    const { proc } = spawned.at(-1)!;
    if (started) proc.pid = 12345;
    vi.advanceTimersByTime(11);
    proc.emit('error', new Error('launch error'));
    if (started) {
      proc.stdout.write('last bytes');
      proc.emit('close', null);
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.race([run, 'pending'])).toMatchObject({
      timedOut: true, stdout: started ? 'last bytes' : '', stderr: started ? '' : 'launch error',
    });
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    spawned.length = 0;
  }
});

it.each(['seatbelt', 'landlock'])('skips all %s file preparation on pre-abort', async backend => {
  const sandbox = forced(backend);
  const dir = makeTmpDir('no-profile-');
  const controller = new AbortController();
  controller.abort();
  sandbox.updateConfig({ abortSignal: controller.signal });
  // An attempted write here fails even if the caller would clean up afterwards.
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(key, join(dir, 'missing'));
  try {
    expect(await sandbox.exec('true')).toMatchObject({
      stderr: 'Command aborted by user', sandboxed: false, timedOut: false, backend,
    });
    expect(spawned).toHaveLength(0);
  } finally { vi.unstubAllEnvs(); removeTmpDir(dir); }
});

describe('launch lifetime', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearCapabilitiesCache();
    spawned.length = 0;
  });

  const probe = () => ({ landlock: false, bubblewrap: true, seatbelt: false, docker: false, recommended: 'bubblewrap' as const });
  const tick = () => new Promise(resolve => setImmediate(resolve));

  it('shares the bwrap help probe until capabilities are cleared', async () => {
    setSandboxCapabilityProbe(probe);
    try {
      for (const reset of [() => {}, clearCapabilitiesCache, () => setSandboxCapabilityProbe(probe)]) {
        reset();
        const calls = spawned.length;
        const pending = Promise.all([new OSSandbox().initialize(), new OSSandbox().initialize()]);
        await tick();
        for (const { proc } of spawned.slice(calls)) proc.emit('close', 0);
        await pending;
        // A successful help without the options is a cacheable answer too.
        await new OSSandbox().initialize();
        expect(spawned.slice(calls).map(call => call.args.at(-1))).toEqual(['--help']);
      }
    } finally { setSandboxCapabilityProbe(null); }
  });

  it.each(['rejection', 'missing command', 'nonzero exit'])('retries bwrap help after a %s and caches success', async failure => {
    setSandboxCapabilityProbe(probe);
    try {
      if (failure === 'rejection') {
        vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('EMFILE'); });
        await expect(new OSSandbox().initialize()).rejects.toThrow('EMFILE');
      } else if (failure === 'missing command') {
        // The Windows launcher throws a missing executable instead of emitting an error.
        vi.mocked(spawn).mockImplementationOnce(() => { throw Object.assign(new Error('spawn ENOENT: bwrap'), { code: 'ENOENT' }); });
        await new OSSandbox().initialize();
      } else {
        const first = new OSSandbox().initialize();
        await tick();
        spawned[0]!.proc.emit('close', 1);
        await first;
      }
      const calls = spawned.length;
      const retry = Promise.allSettled([new OSSandbox().initialize(), new OSSandbox().initialize()]);
      await tick();
      expect(spawned.slice(calls).map(s => s.args.at(-1))).toEqual(['--help']);
      spawned[calls]!.proc.stdout.write('--info-fd --block-fd');
      spawned[calls]!.proc.emit('close', 0);
      expect((await retry).map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      await new OSSandbox().initialize();
      expect(spawned).toHaveLength(calls + 1);
    } finally { setSandboxCapabilityProbe(null); }
  });

  it('refreshes bwrap help on PATH change even while the old probe is pending', async () => {
    setSandboxCapabilityProbe(probe);
    try {
      const old = new OSSandbox().initialize();
      await tick();
      vi.stubEnv('PATH', 'other' + delimiter + process.env.PATH);
      const current = new OSSandbox().initialize();
      await tick();
      spawned[0]!.proc.emit('close', 1);
      await old;
      expect(spawned).toHaveLength(2);
      spawned[1]!.proc.emit('close', 0);
      await current;
      await new OSSandbox().initialize();
      expect(spawned).toHaveLength(2);
    } finally { vi.unstubAllEnvs(); setSandboxCapabilityProbe(null); }
  });

  it.skipIf(process.platform !== 'linux' || !existsSync('/bin/true'))(
    'ignores stale bwrap help when PATH changes after initialization', async () => {
      setSandboxCapabilityProbe(probe);
      try {
        const box = new OSSandbox();
        const pending = box.initialize();
        await tick();
        spawned[0]!.proc.stdout.write('--info-fd --block-fd');
        spawned[0]!.proc.emit('close', 0);
        await pending;
        const first = box.exec('true');
        const { proc, stdio } = spawned[1]!;
        proc.emit('close', 0);
        await first;
        expect(stdio).toMatchObject({ 3: 'ignore', 4: 'pipe', 5: expect.any(Number) });
        vi.stubEnv('PATH', 'other' + delimiter + process.env.PATH);
        const second = box.exec('true');
        spawned[2]!.proc.emit('close', 0);
        await second;
        expect(spawned[2]!.args).not.toContain('--info-fd');
        expect(spawned[2]!.stdio).toEqual(['ignore', 'pipe', 'pipe']);
      } finally { vi.unstubAllEnvs(); setSandboxCapabilityProbe(null); }
    });

  it.skipIf(process.platform !== 'linux' || process.arch !== 'x64' || !existsSync('/bin/true'))(
    'closes seccomp despite a barrier close error and keeps the command result', async () => {
      const box = Object.assign(forced('landlock'), { observeMounts: true, mountPath: process.env.PATH });
      const run = box.exec('true');
      const { proc, args } = spawned[0]!;
      expect(args).toContain('--block-fd');
      expect(args).toContain('--seccomp');
      const real = await vi.importActual<typeof import('fs')>('fs');
      const close = vi.mocked(closeSync).mockClear().mockImplementationOnce(fd => {
        real.closeSync(fd);
        throw new Error('late close error');
      });
      proc.stdout.write('done');
      proc.emit('close', 0);
      const result = await run;
      expect(close).toHaveBeenCalledTimes(2);
      expect(close.mock.calls[0]![0]).not.toBe(close.mock.calls[1]![0]);
      expect(spawned[0]!.stdio).toMatchObject({
        3: 'pipe', 4: 'pipe', 5: close.mock.calls[0]![0], 9: close.mock.calls[1]![0],
      });
      expect(result).toMatchObject({ exitCode: 0, stdout: 'done', sandboxed: true });
      expect(spawned).toHaveLength(1);
    });

  it('does not count or probe a pre-aborted tracked command', async () => {
    const box = new OSSandbox({ abortSignal: AbortSignal.abort() });
    const probe = vi.spyOn(box, 'isAvailable').mockResolvedValue(false);
    expect(await box.execShellTracked('true')).toMatchObject({ sandboxed: false });
    expect(box.getStats().commandsRun).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it('skips start if initialization aborts the command', async () => {
    const controller = new AbortController();
    const box = new OSSandbox({ abortSignal: controller.signal });
    vi.spyOn(box, 'initialize').mockImplementation(async () => controller.abort());
    const started = vi.fn();
    box.on('exec:start', started);
    expect(await box.exec('true')).toMatchObject({ sandboxed: false });
    expect(started).not.toHaveBeenCalled();
  });

  it('checks again immediately before spawn if an exec:start listener cancels', async () => {
    const controller = new AbortController();
    const box = forced('none');
    box.updateConfig({ allowUnsandboxed: true, abortSignal: controller.signal });
    box.on('exec:start', () => controller.abort());
    const complete = vi.fn();
    box.on('exec:complete', complete);
    const run = box.exec('true');
    spawned[0]?.proc.emit('close', 0);
    expect(await run).toMatchObject({ sandboxed: false });
    expect(complete).toHaveBeenCalledOnce();
    expect(spawned).toHaveLength(0);
  });

  it.each([true, false])('returns an unavailable Windows job result, excluded = %s', async excluded => {
    vi.stubEnv('ComSpec', 'C:\\Test\\pwsh.exe');
    const box = forced('none');
    box.updateConfig({ allowUnsandboxed: true, excludedCommands: excluded ? ['true'] : [] });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(spawnTimed).mockImplementationOnce(() => { throw new Error('Windows job supervision unavailable'); });
    try {
      await expect(box.execShellTracked('true')).resolves.toMatchObject({
        exitCode: 1, stderr: 'Windows job supervision unavailable', sandboxed: false, timedOut: false,
      });
      expect(spawned).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); Object.defineProperty(process, 'platform', platform); }
  });

  it.skipIf(process.platform === 'win32')('closes the probe control channel even without peer EOF', async () => {
    vi.useFakeTimers();
    clearCapabilitiesCache();
    const probe = detectCapabilities();
    await vi.advanceTimersByTimeAsync(60000);
    await probe;
    expect(spawned.length).toBeGreaterThan(0);
    for (const { proc } of spawned) expect(proc.control.destroyed).toBe(true);
  });

  it.skipIf(process.platform === 'win32').each(['abort', 'timeout', 'error', 'normal'])(
    'releases the control channel without peer EOF on %s', async reason => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const box = forced('none');
      box.updateConfig({ allowUnsandboxed: true, timeout: 20, abortSignal: controller.signal });
      const run = box.exec('true');
      const { proc } = spawned[0]!;
      if (reason === 'error') proc.emit('error', new Error('launch'));
      else {
        proc.emit('exit', 0);
        if (reason === 'normal') {
          proc.stdout.destroy();
          proc.stderr.destroy();
          await vi.advanceTimersByTimeAsync(1);
        } else {
          if (reason === 'abort') controller.abort();
          await vi.advanceTimersByTimeAsync(150);
        }
      }
      expect(proc.control.destroyed).toBe(true);
      proc.emit('close', 0);
      await run;
    });

  it('supervises Windows probes and releases both streams on timeout', async () => {
    vi.useFakeTimers();
    clearCapabilitiesCache();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.mocked(spawnTimed).mockClear();
    try {
      const probe = detectCapabilities();
      await vi.advanceTimersByTimeAsync(16000);
      expect((await probe).docker).toBe(false);
      expect(spawnTimed).toHaveBeenCalledWith('docker', expect.any(Array), expect.anything(), true);
      const { proc } = spawned.at(-1)!;
      expect(proc.stdout.destroyed && proc.stderr.destroyed).toBe(true);
    } finally { Object.defineProperty(process, 'platform', platform); }
  });

  it.skipIf(process.platform === 'win32')('uses only the control pipe after POSIX exit', async () => {
    const controller = new AbortController();
    const box = forced('none');
    box.updateConfig({ allowUnsandboxed: true, abortSignal: controller.signal });
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const run = box.exec('true');
    const { proc } = spawned[0]!;
    proc.pid = 12345;
    const end = vi.spyOn(proc.control, 'end');
    proc.emit('exit', 0);
    controller.abort();
    proc.emit('close', 0);
    await run;
    expect(end).toHaveBeenCalledWith('stop\n');
    expect(kill).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux' || process.arch !== 'x64').each(['landlock', 'bubblewrap'])(
    'never retries without a launch signal in %s', async backend => {
      const box = forced(backend);
      const run = box.exec('true');
      for (let attempt = 0; attempt < 3 && spawned[attempt]; attempt++) {
        const { proc } = spawned[attempt]!;
        proc.stderr.write("bwrap: Can't mount fixture: No such file or directory");
        proc.emit('close', 1);
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(await run).toMatchObject({ exitCode: 1, backend, stderr: expect.stringContaining('fixture') });
      expect(spawned).toHaveLength(1);
    });
});
