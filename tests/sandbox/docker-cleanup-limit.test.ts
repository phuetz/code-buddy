import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { logger } from '../../src/utils/logger.js';

const { spawn, execFile, spawnSync } = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  spawnSync: vi.fn(),
}));
vi.mock('child_process', () => ({ spawn, execFile, spawnSync }));

function launch(signal?: AbortSignal) {
  const box = new DockerSandbox();
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  spawn.mockReturnValueOnce(proc);
  const result = box.execute('true', { signal });
  const name = box.getActive()[0]!;
  const args = spawn.mock.calls.at(-1)![1] as string[];
  const owner = args.find((arg) => arg.startsWith('codebuddy.owner='))!.split('=')[1];
  const id = 'a'.repeat(64);
  return { box, proc, result, name, id, output: id + ' ' + owner + ' /' + name };
}

it('caps pending cleanup at 100, evicts exhausted entries first and warns once per eviction', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    execFile.mockClear();
    execFile.mockImplementation((_cmd, _args, _options, callback) =>
      callback(new Error('offline'), '', 'offline')
    );
    const requests = Array.from({ length: 102 }, () => launch());
    // Start all commands before any failure so none triggers a background retry.
    for (const { proc } of requests.slice(0, 100)) proc.emit('close', 125);
    await vi.advanceTimersByTimeAsync(99);
    expect(execFile).toHaveBeenCalledTimes(100);
    await vi.advanceTimersByTimeAsync(1901);
    expect(execFile).toHaveBeenCalledTimes(2000);
    await Promise.all(requests.slice(0, 100).map((r) => r.result));
    expect(warn).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) {
      await requests[1]!.box.prune();
      await vi.advanceTimersByTimeAsync(600);
    }
    for (const { proc, result } of requests.slice(100)) {
      proc.emit('close', 125);
      await vi.advanceTimersByTimeAsync(2000);
      await result;
    }
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining(requests[1]!.name),
      expect.stringContaining(requests[0]!.name),
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/limit/i));
    execFile.mockClear();
    execFile.mockImplementation((_cmd, args, _options, callback) => {
      if (args[0] === 'rm') return callback(null, '', '');
      const name = args.at(-1);
      callback(null, requests.find((r) => r.name === name)!.output, '');
    });
    for (const { box } of requests) await box.prune();
    expect(
      execFile.mock.calls.filter(([, args]) => args[0] === 'inspect').map(([, args]) => args.at(-1))
    ).toEqual(requests.slice(2).map((r) => r.name));
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
});

it('limits both exit calls to 500 ms and the remaining shared budget', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    const { proc, result, output } = launch();
    const deadline = Date.now() + 3000;
    spawnSync.mockClear();
    spawnSync.mockImplementation((_cmd, argv) => {
      if (spawnSync.mock.calls.length > 2) {
        vi.setSystemTime(deadline);
        return { status: null, error: { code: 'ETIMEDOUT' } };
      }
      // Model scheduling delays between the two CLI calls.
      vi.setSystemTime(deadline - 37);
      return { status: argv[0] === 'inspect' ? 0 : 1, stdout: output, stderr: '' };
    });
    const onExit = process.listeners('exit').find((fn) => fn.name === 'cleanupOnExit');
    expect(onExit).toBeDefined();
    onExit!(0);
    expect(spawnSync.mock.calls.map(([, , options]) => options.timeout)).toEqual([500, 37, 37]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rm failed on exit'));
    execFile.mockImplementation((_cmd, _args, _options, callback) =>
      callback(new Error('gone'), '', 'No such container')
    );
    proc.emit('close', 137);
    await result;
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
});

it.each(['output', 'interruption'])('keeps checking a 125 with evidence of %s', async (mode) => {
  const controller = new AbortController();
  const { proc, result, id, output } = launch(controller.signal);
  execFile.mockClear();
  execFile.mockImplementation((_cmd, _args, _options, callback) => callback(null, output, ''));
  proc.stderr.emit(
    'data',
    Buffer.from(
      'docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'
    )
  );
  if (mode === 'output') proc.stdout.emit('data', Buffer.from('started'));
  else controller.abort();
  proc.emit('close', 125);
  await result;
  expect(execFile.mock.calls.at(-1)?.[1]).toEqual(['rm', '-f', id]);
});

it('shares one deadline across a whole retry pass when the daemon hangs', async () => {
  vi.useFakeTimers();
  try {
    execFile.mockReset();
    execFile.mockImplementation((_cmd, _args, options, callback) => {
      setTimeout(
        () => callback(Object.assign(new Error('hung'), { killed: true }), '', ''),
        options.timeout
      );
    });
    const requests = Array.from({ length: 5 }, () => launch());
    for (const { proc } of requests) proc.emit('close', 125);
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all(requests.map((r) => r.result));
    execFile.mockClear();
    await new DockerSandbox().dispose();
    await vi.advanceTimersByTimeAsync(2000);
    // Nothing may keep Node alive after the pass; skipped entries stay pending.
    expect(vi.getTimerCount()).toBe(0);
    expect(execFile).toHaveBeenCalledTimes(1);
    execFile.mockClear();
    execFile.mockImplementation((_cmd, _args, _options, callback) =>
      callback(new Error('gone'), '', 'No such container')
    );
    await vi.advanceTimersByTimeAsync(500);
    await new DockerSandbox().dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(execFile).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});
