import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  startDurable: vi.fn(),
  stopDurable: vi.fn(async () => {}),
  releaseCurrentPid: vi.fn(async () => {}),
  startServer: vi.fn(async () => ({ server: {} })),
  schedulerStart: vi.fn(async () => {}),
  attach: vi.fn(async () => { throw new Error('QA_SCHEDULER_FAILURE'); }),
  runDaemonService: vi.fn(async (_options: unknown) => 0),
  guardEnabled: false,
  guardAllowed: true,
  guardCheck: vi.fn(),
  guardArm: vi.fn(),
  guardGraceful: vi.fn(),
  install: vi.fn(async () => ({
    success: true, servicePath: '/qa/codebuddy.service', platform: 'linux',
    warnings: ['Linger is disabled for this user. If desired, an administrator can run: loginctl enable-linger 1000'],
  })),
}));
vi.mock('../../src/daemon/durable-cron-delivery.js', () => ({ startDurableCronWorker: mocks.startDurable }));
vi.mock('../../src/daemon/index.js', () => ({ getDaemonManager: () => ({ start: mocks.start, releaseCurrentPid: mocks.releaseCurrentPid, stop: async () => {} }) }));
vi.mock('../../src/server/index.js', () => ({ startServer: mocks.startServer, stopServer: async () => {} }));
vi.mock('../../src/scheduler/cron-scheduler.js', () => ({
  isReliableCronEnv: () => true,
  getCronScheduler: () => ({ notepadDir: '/qa', start: mocks.schedulerStart, stop: async () => {}, getStats: () => ({ totalJobs: 0 }) }),
}));
vi.mock('../../src/daemon/reliable-cron.js', () => ({ attachReliableCronExecutor: mocks.attach }));
vi.mock('../../src/observability/run-store.js', () => ({ RunStore: { getInstance: () => ({}) } }));
vi.mock('../../src/daemon/learning-cron-job.js', () => ({ isLearningDaemonEnabled: () => false }));
vi.mock('../../src/daemon/daemon-service.js', () => ({ runDaemonService: mocks.runDaemonService }));
vi.mock('../../src/daemon/restart-loop-guard.js', () => ({
  isRestartGuardEnabled: () => mocks.guardEnabled,
  RestartLoopGuard: class {
    readonly windowMinutes = 10;
    check() {
      mocks.guardCheck();
      return mocks.guardAllowed
        ? { allowed: true, recentUnstableStarts: 0 }
        : { allowed: false, exitCode: 78, reason: 'restart_loop_detected', recentUnstableStarts: 5, historyPath: '/qa/restart-history.json' };
    }
    armStableTimer() { mocks.guardArm(); }
    markGracefulStop() { mocks.guardGraceful(); }
  },
}));
vi.mock('../../src/daemon/service-installer.js', () => ({ getServiceInstaller: () => ({ install: mocks.install }) }));
import { registerDaemonCommands } from '../../src/commands/cli/daemon-commands.js';

type ServiceOptions = { port: number; startCron: () => Promise<unknown>; onReady: () => void };

let exit: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.startDurable.mockReturnValue({ stop: mocks.stopDurable });
  vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'false');
  mocks.guardEnabled = false;
  mocks.guardAllowed = true;
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});
afterEach(() => {
  exit.mockRestore();
  vi.unstubAllEnvs();
});

async function runDaemon(): Promise<void> {
  const program = new Command().exitOverride();
  registerDaemonCommands(program);
  await program.parseAsync(['daemon', '__run__', '--port', '3917'], { from: 'user' });
}

it('runs the reliable service under the flag and exits with its code', async () => {
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
  mocks.runDaemonService.mockResolvedValueOnce(1);
  await runDaemon();
  expect(mocks.runDaemonService).toHaveBeenCalledOnce();
  const options = mocks.runDaemonService.mock.calls[0]![0] as ServiceOptions;
  expect(options.port).toBe(3917);
  expect(exit).toHaveBeenCalledWith(1);
  // The historical path did not run.
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.startServer).not.toHaveBeenCalled();
});

it('makes the reliable cron mandatory for the service boot', async () => {
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
  await runDaemon();
  const options = mocks.runDaemonService.mock.calls[0]![0] as ServiceOptions;
  await expect(options.startCron()).rejects.toThrow('QA_SCHEDULER_FAILURE');
  mocks.attach.mockResolvedValueOnce(undefined as never);
  const handle = await options.startCron() as { stop: () => Promise<void> } | undefined;
  expect(mocks.schedulerStart).toHaveBeenCalledOnce();
  expect(typeof handle?.stop).toBe('function');
});

it('refuses the historical daemon when the requested reliable cron cannot start', async () => {
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
  const before = new Set(process.listeners('SIGTERM'));
  await runDaemon();
  // The historical path installs its own SIGTERM handler: do not leak it into the worker.
  for (const listener of process.listeners('SIGTERM')) if (!before.has(listener)) process.removeListener('SIGTERM', listener);
  expect(mocks.runDaemonService).not.toHaveBeenCalled();
  expect(mocks.start).toHaveBeenCalledWith(false);
  expect(mocks.startServer).toHaveBeenCalledWith({ port: 3917, host: '127.0.0.1', authEnabled: false, daemonHeartbeatControl: true });
  expect(mocks.attach).toHaveBeenCalledOnce();
  // Reconciliation 2026-10-31: Terra wins here. A requested reliable cron
  // is mandatory even without CODEBUDDY_SERVICE_RELIABILITY.
  expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(1);
});

it('prints the installer warnings (linger) of --install-daemon', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command().exitOverride();
    registerDaemonCommands(program);
    await program.parseAsync(['daemon', 'start', '--install-daemon'], { from: 'user' });
    expect(mocks.install).toHaveBeenCalledOnce();
    expect(warn.mock.calls.flat().join('\n')).toContain('loginctl enable-linger 1000');
    expect(exit).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});

it('refuses the reliable service with 78 when the restart-loop guard trips, before any boot', async () => {
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
  mocks.guardEnabled = true;
  mocks.guardAllowed = false;
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runDaemon();
    expect(mocks.guardCheck).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(78);
    expect(error.mock.calls.flat().join('\n')).toContain('Restart loop detected');
    expect(mocks.runDaemonService).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});

it('drives the restart-loop guard from the reliable service: armed after boot, released on a clean stop only', async () => {
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
  mocks.guardEnabled = true;
  mocks.runDaemonService.mockImplementationOnce(async (options: unknown) => {
    expect(mocks.guardArm).not.toHaveBeenCalled();
    await (options as ServiceOptions).startCron();
    expect(mocks.guardArm).toHaveBeenCalledOnce();
    return 0;
  });
  await runDaemon();
  expect(mocks.guardGraceful).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(0);

  vi.clearAllMocks();
  mocks.runDaemonService.mockResolvedValueOnce(1);
  await runDaemon();
  expect(mocks.guardCheck).toHaveBeenCalledOnce();
  expect(mocks.guardGraceful).not.toHaveBeenCalled();
  expect(exit).toHaveBeenCalledWith(1);
});

it('compose le worker durable dans le handle du service fiable', async () => {
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
  vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'true');
  mocks.attach.mockResolvedValueOnce(undefined as never);
  await runDaemon();
  const options = mocks.runDaemonService.mock.calls[0]![0] as ServiceOptions;
  const handle = await options.startCron() as { stop(): Promise<void> };
  expect(mocks.startDurable).toHaveBeenCalledOnce();
  expect(mocks.schedulerStart).toHaveBeenCalledOnce();
  expect(mocks.startDurable.mock.invocationCallOrder[0]).toBeLessThan(mocks.schedulerStart.mock.invocationCallOrder[0]!);
  await handle.stop();
  expect(mocks.stopDurable).toHaveBeenCalledOnce();
});

 it('transmet au parent le signal prêt du service fiable', async () => {
  vi.stubEnv('CODEBUDDY_SERVICE_RELIABILITY', 'true');
  vi.stubEnv('CODEBUDDY_DAEMON', 'true');
  const connected = vi.spyOn(process, 'connected', 'get').mockReturnValue(true);
  const send = vi.spyOn(process, 'send').mockImplementation((() => true) as typeof process.send);
  try {
    await runDaemon();
    const options = mocks.runDaemonService.mock.calls[0]![0] as ServiceOptions;
    options.onReady();
    expect(send).toHaveBeenCalledWith({ type: 'codebuddy-daemon-ready' });
  } finally { connected.mockRestore(); send.mockRestore(); }
});
