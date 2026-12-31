import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { OSSandbox, setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

// Windows has no POSIX process groups. A zombie awaiting reaping cannot
// execute or hold the output pipe open.
function running(pid: number): boolean {
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (state.error) throw state.error;
  return state.status === 0 && !state.stdout.trim().startsWith('Z');
}

for (const backend of ['none', 'seatbelt'] as const) {
  it.skipIf(process.platform === 'win32' || (backend === 'seatbelt' && process.platform !== 'darwin'))
    .each(['timeout', 'abort'])('stops a real sleep grandchild with ' + backend + ' on %s', async reason => {
      const dir = realpathSync(makeTmpDir('group-'));
      const marker = join(dir, 'child');
      const controller = new AbortController();
      const sandbox = new OSSandbox({
        backend, allowUnsandboxed: backend === 'none', excludedCommands: ['sh'],
        workDir: dir, readWritePaths: [dir], timeout: reason === 'timeout' ? 1000 : 6000,
        abortSignal: controller.signal,
      });
      // Keep both shells waiting. sleep owns a copy of the output pipe.
      const script = 'sleep 5 & echo $! > "$1"; wait';
      const quoted = "'" + marker.replaceAll("'", "'\\''") + "'";
      const command = "sh -c '" + script + "' child " + quoted + '; wait';
      const run = backend === 'none' ? sandbox.execShellTracked(command) : sandbox.execShell(command);
      let pid: number | undefined;
      try {
        await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker, 'utf8').trim()).toMatch(/^\d+$/),
          { timeout: 3000 });
        pid = Number(readFileSync(marker, 'utf8'));
        expect(running(pid)).toBe(true);
        if (reason === 'abort') controller.abort();
        const result = await run;
        expect(result).toMatchObject({ timedOut: reason === 'timeout', backend, sandboxed: backend !== 'none' });
        if (reason === 'abort') expect(result.stderr).toBe('Command aborted by user');
        expect(result.duration).toBeLessThan(3500);
        await vi.waitFor(() => expect(running(pid!)).toBe(false), { timeout: 500 });
      } finally {
        controller.abort();
        if (pid && running(pid)) process.kill(pid, 'SIGKILL');
        await run;
        removeTmpDir(dir);
      }
    }, 12000);
}

// The stand-in receives fd 9 and its child inherits the output pipe.
it.skipIf(process.platform !== 'linux' || process.arch !== 'x64' || !existsSync('/bin/bash'))
  .each(['abort', 'timeout'])('stops the supervised Landlock group on %s', async reason => {
    const dir = realpathSync(makeTmpDir('landlock-group-'));
    const marker = join(dir, 'pids');
    const controller = new AbortController();
    writeFileSync(join(dir, 'bwrap'), [
      '#!/bin/bash', 'test -s /proc/self/fd/9 || exit 1', 'trap "" TERM',
      'sleep 5 &', 'echo "$$ $!" > "$GROUP_MARKER"', 'wait',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('PATH', dir + delimiter + process.env.PATH);
    vi.stubEnv('GROUP_MARKER', marker);
    setSandboxCapabilityProbe(() => ({
      landlock: true, bubblewrap: true, seatbelt: false, docker: false, recommended: 'landlock',
    }));
    const sandbox = new OSSandbox({
      backend: 'landlock', workDir: dir, abortSignal: controller.signal, timeout: reason === 'timeout' ? 1000 : 6000,
    });
    const run = sandbox.exec('true');
    let pids: number[] = [];
    try {
      await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker, 'utf8').trim()).toMatch(/^\d+ \d+$/),
        { timeout: 3000 });
      pids = readFileSync(marker, 'utf8').trim().split(' ').map(Number);
      expect(pids.every(running)).toBe(true);
      if (reason === 'abort') controller.abort();
      const result = await run;
      expect(result).toMatchObject({ backend: 'landlock', timedOut: reason === 'timeout', sandboxed: true });
      if (reason === 'abort') expect(result.stderr).toBe('Command aborted by user');
      expect(result.duration).toBeLessThan(3500);
      expect(pids.filter(running)).toEqual([]);
    } finally {
      controller.abort();
      for (const pid of pids) if (running(pid)) process.kill(pid, 'SIGKILL');
      await run;
      setSandboxCapabilityProbe(null);
      vi.unstubAllEnvs();
      removeTmpDir(dir);
    }
  }, 12000);

// Use a private, empty PATH so even macOS cannot find sandbox-exec.
it.skipIf(process.platform === 'win32')('cleans the profile on a real missing launch aborted in the same turn', async () => {
  const dir = realpathSync(makeTmpDir('missing-launch-'));
  const controller = new AbortController();
  vi.stubEnv('TMPDIR', dir);
  vi.stubEnv('PATH', dir);
  try {
    const sandbox = Object.assign(new OSSandbox({ workDir: dir, abortSignal: controller.signal }), {
      initialized: true, backend: 'seatbelt',
    });
    const run = sandbox.exec('true');
    const profiles = readdirSync(dir).filter(name => name.endsWith('.sb'));
    controller.abort();
    expect(profiles).toHaveLength(1);
    expect(await run).toMatchObject({
      exitCode: 1, stderr: 'Command aborted by user', sandboxed: false, timedOut: false,
    });
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    removeTmpDir(dir);
  }
}, 3000);

// Stand in only for sandbox-exec. The detached grandchild really holds both
// pipes, so waiting for close alone would wait for its whole lifetime.
it.skipIf(process.platform !== 'linux').each(['abort', 'timeout', 'exit first'])(
  'drains inherited pipes after %s and releases the temporary profile', async reason => {
    const dir = realpathSync(makeTmpDir('inherited-pipes-'));
    const marker = join(dir, 'child');
    const controller = new AbortController();
    writeFileSync(join(dir, 'sandbox-exec'), [
      '#!/bin/sh', 'echo partial', 'echo detail >&2',
      'setsid sh -c \'echo $$ > child; exec sleep 8\' &',
      reason === 'exit first' ? 'exit 0' : 'wait',
    ].join('\n'), { mode: 0o755 });
    vi.stubEnv('TMPDIR', dir);
    vi.stubEnv('PATH', dir + delimiter + process.env.PATH);
    const sandbox = Object.assign(new OSSandbox({
      workDir: dir, abortSignal: controller.signal, timeout: reason === 'abort' ? 6000 : 800,
    }), { initialized: true, backend: 'seatbelt' });
    const run = sandbox.exec('true');
    const profiles = () => readdirSync(dir).filter(name => name.endsWith('.sb'));
    let pid: number | undefined;
    let bound: NodeJS.Timeout | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker, 'utf8').trim()).toMatch(/^\d+$/));
      pid = Number(readFileSync(marker, 'utf8'));
      expect(profiles()).toHaveLength(1);
      if (reason === 'abort') controller.abort();
      const result = await Promise.race([run, new Promise(resolve => { bound = setTimeout(resolve, 2500, 'pending'); })]);
      expect(result).toMatchObject({
        stdout: 'partial\n', stderr: expect.stringContaining('detail'),
        timedOut: reason !== 'abort', sandboxed: true,
      });
      if (reason === 'abort') expect(result).toHaveProperty('stderr', expect.stringContaining('aborted'));
      expect(profiles()).toEqual([]);
      expect(running(pid)).toBe(true);
    } finally {
      clearTimeout(bound);
      controller.abort();
      if (pid && running(pid)) process.kill(pid, 'SIGKILL');
      await run;
      vi.unstubAllEnvs();
      removeTmpDir(dir);
    }
  }, 12000);

// Observe root exit independently of EOF. The surviving sleep inherits both pipes.
it.skipIf(process.platform === 'win32').each(['abort', 'timeout'])(
  'stops a group after its root has exited on %s', async reason => {
    const dir = realpathSync(makeTmpDir('root-exit-'));
    const marker = join(dir, 'pids');
    const controller = new AbortController();
    const box = Object.assign(new OSSandbox({
      allowUnsandboxed: true, timeout: reason === 'abort' ? 6000 : 1200, abortSignal: controller.signal,
    }), { initialized: true, backend: 'none' });
    const run = box.exec('sh', ['-c', 'echo partial; sleep 6 & echo "$$ $!" > "$1"; exit 0', 'fixture', marker]);
    try {
      await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker, 'utf8')).toMatch(/^\d+ \d+/));
      const [root, child] = readFileSync(marker, 'utf8').trim().split(' ').map(Number);
      // Wait for reaping, not just a zombie. The parent must have received
      // the exit event before the abort can exercise the late-stop path.
      await vi.waitFor(() => {
        const status = spawnSync('ps', ['-o', 'pid=', '-p', String(root)], { encoding: 'utf8' });
        expect(status.error).toBeUndefined();
        expect(status.stdout.trim()).toBe('');
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(running(child!)).toBe(true);
      if (reason === 'abort') controller.abort();
      expect(await run).toMatchObject({ timedOut: reason === 'timeout', stdout: 'partial\n' });
      await vi.waitFor(() => expect(running(child!)).toBe(false), { timeout: 500 });
    } finally {
      controller.abort();
      await run;
      removeTmpDir(dir);
    }
  }, 10000);

it.skipIf(process.platform === 'win32')('returns the original status and exact arguments on normal EOF', async () => {
  const box = Object.assign(new OSSandbox({ allowUnsandboxed: true, timeout: 2000 }), { initialized: true, backend: 'none' });
  expect(await box.exec('sh', ['-c', 'printf "%s" "$1"; exit 7', 'fixture', 'a " b $x'])).toMatchObject({
    exitCode: 7, stdout: 'a " b $x', timedOut: false,
  });
});

it.skipIf(process.platform === 'win32')('selects only external files in PATH and preserves their status', async () => {
  const dir = realpathSync(makeTmpDir('external tool '));
  const box = Object.assign(new OSSandbox({ allowUnsandboxed: true, timeout: 2000 }), { initialized: true, backend: 'none' });
  vi.stubEnv('PATH', dir);
  try {
    for (const name of ['true', 'echo', 'missing-fixture']) {
      expect(await box.exec(name)).toMatchObject({
        exitCode: 1, stderr: 'Command not found', sandboxed: false, timedOut: false,
      });
    }
    for (const name of ['-outil', 'true']) {
      writeFileSync(join(dir, name), '#!/bin/sh\nprintf "%s" "$1"\nexit 127\n', { mode: 0o755 });
      expect(await box.exec(name, ['two words'])).toMatchObject({
        exitCode: 127, stdout: 'two words', stderr: '', timedOut: false,
      });
    }
  } finally { vi.unstubAllEnvs(); removeTmpDir(dir); }
});
