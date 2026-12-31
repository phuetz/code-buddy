import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ServiceReliabilityRefusedError,
  SystemdNotifier,
  stripNotifyEnv,
  watchdogIntervalMs,
  type NotifyRunner,
} from '../../src/daemon/systemd-notifier.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'notify-socket-double.py');

function available(command: string, args: string[]): boolean {
  return spawnSync(command, args, { timeout: 5_000 }).status === 0;
}

const canRunRealNotify = process.platform === 'linux'
  && available('python3', ['--version'])
  && available('systemd-notify', ['--version']);

describe('SystemdNotifier', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('refuses notification without a systemd socket', async () => {
    vi.stubEnv('NOTIFY_SOCKET', undefined);
    await expect(new SystemdNotifier().send(['READY=1'])).rejects.toThrow('NOTIFY_SOCKET');
  });

  it('refuses the reliable mode explicitly when NOTIFY_SOCKET is missing', async () => {
    const run = vi.fn<NotifyRunner>(async () => undefined);
    const notifier = new SystemdNotifier({}, 'systemd-notify', run);
    await expect(notifier.assertAvailable()).rejects.toBeInstanceOf(ServiceReliabilityRefusedError);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses the reliable mode explicitly when the binary is missing', async () => {
    const notifier = new SystemdNotifier({ NOTIFY_SOCKET: '/nonexistent' }, '/nonexistent/systemd-notify');
    await expect(notifier.assertAvailable()).rejects.toThrow(/refused: \/nonexistent\/systemd-notify is unavailable/);
  });

  it('probes the binary without exposing the notification socket', async () => {
    const run = vi.fn<NotifyRunner>(async () => undefined);
    await new SystemdNotifier({ NOTIFY_SOCKET: '/run/x', PATH: '/bin' }, 'systemd-notify', run).assertAvailable();
    expect(run).toHaveBeenCalledWith('systemd-notify', ['--version'], { env: { PATH: '/bin' }, timeout: 5000 });
  });

  it('runs the binary without a shell, without --no-block and without --pid', async () => {
    const run = vi.fn<NotifyRunner>(async () => undefined);
    const env = { NOTIFY_SOCKET: '/run/x' };
    await new SystemdNotifier(env, 'systemd-notify', run).send(['READY=1', 'STATUS=ready']);
    expect(run).toHaveBeenCalledWith('systemd-notify', ['READY=1', 'STATUS=ready'], { env, timeout: 5000 });
    const args = run.mock.calls[0]![1];
    expect(args.some((arg) => arg.startsWith('--no-block') || arg.startsWith('--pid'))).toBe(false);
  });

  it('reports a failed notification instead of hiding it', async () => {
    const run = vi.fn<NotifyRunner>(async () => { throw new Error('boom'); });
    await expect(new SystemdNotifier({ NOTIFY_SOCKET: '/run/x' }, 'systemd-notify', run).send(['WATCHDOG=1']))
      .rejects.toThrow('systemd-notify failed: boom');
  });
});

describe('watchdogIntervalMs', () => {
  it('halves WATCHDOG_USEC', () => {
    expect(watchdogIntervalMs({ WATCHDOG_USEC: '30000000' }, 42)).toBe(15_000);
  });
  it('ignores a watchdog addressed to another process', () => {
    expect(watchdogIntervalMs({ WATCHDOG_USEC: '30000000', WATCHDOG_PID: '7' }, 42)).toBeUndefined();
    expect(watchdogIntervalMs({ WATCHDOG_USEC: '30000000', WATCHDOG_PID: '42' }, 42)).toBe(15_000);
  });
  it('returns undefined without a valid deadline', () => {
    expect(watchdogIntervalMs({}, 42)).toBeUndefined();
    expect(watchdogIntervalMs({ WATCHDOG_USEC: 'abc' }, 42)).toBeUndefined();
    expect(watchdogIntervalMs({ WATCHDOG_USEC: '0' }, 42)).toBeUndefined();
  });
});

describe('stripNotifyEnv', () => {
  it('removes the notification channel from a child environment', () => {
    expect(stripNotifyEnv({ NOTIFY_SOCKET: '/s', WATCHDOG_USEC: '1', WATCHDOG_PID: '2', PATH: '/bin' }))
      .toEqual({ PATH: '/bin' });
  });
});

describe.skipIf(!canRunRealNotify)('SystemdNotifier against a real datagram socket', () => {
  let dir: string | undefined;
  let receiver: ChildProcess | undefined;

  afterEach(async () => {
    if (receiver && receiver.exitCode === null) {
      const exited = new Promise((resolve) => receiver!.once('exit', resolve));
      receiver.kill('SIGTERM');
      await exited;
    }
    receiver = undefined;
    removeTestDir(dir);
    dir = undefined;
  });

  it('delivers READY=1 through the barrier with no MAINPID field', async () => {
    dir = makeTmpDir('notify-double-');
    const socketPath = path.join(dir, 'notify.sock');
    const logPath = path.join(dir, 'notify.log');
    receiver = spawn('python3', ['-I', fixture, socketPath, logPath], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      receiver!.stdout!.once('data', () => resolve());
      receiver!.once('exit', (code) => reject(new Error(`receiver exited ${code}`)));
    });

    const env = { ...process.env, NOTIFY_SOCKET: socketPath };
    const notifier = new SystemdNotifier(env);
    await notifier.assertAvailable();
    await notifier.send(['READY=1', 'STATUS=ready']);
    await notifier.send(['WATCHDOG=1']);

    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((line) => line.split(' ').slice(1).join(' '));
    const payloads = lines.filter((line) => line !== 'BARRIER=1');
    expect(payloads).toEqual(['READY=1|STATUS=ready', 'WATCHDOG=1']);
    expect(lines.join('\n')).not.toContain('MAINPID=');
    // The barrier proves systemd-notify waited until the datagram was read.
    expect(lines.filter((line) => line === 'BARRIER=1')).toHaveLength(2);
  });
});
