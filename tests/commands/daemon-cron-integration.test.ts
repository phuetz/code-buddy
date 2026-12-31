import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  startDurable: vi.fn(),
  stopDurable: vi.fn(async () => {}),
  startServer: vi.fn(async () => ({ server: {} })),
  stopServer: vi.fn(async () => {}),
  releaseCurrentPid: vi.fn(async () => {}),
  attach: vi.fn(async () => true),
  legacyBridge: vi.fn(() => ({ createTaskExecutor: () => vi.fn() })),
  learningEnabled: vi.fn(() => false),
  registerLearning: vi.fn(async () => {}),
  scheduler: {
    notepadDir: '/isolated/notepad',
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    setTaskExecutor: vi.fn(),
    getStats: () => ({ totalJobs: 0 }),
  },
}));

vi.mock('../../src/daemon/durable-cron-delivery.js', () => ({
  startDurableCronWorker: mocks.startDurable,
}));
vi.mock('../../src/daemon/index.js', () => ({
  getDaemonManager: () => ({ start: mocks.start, releaseCurrentPid: mocks.releaseCurrentPid }),
}));
vi.mock('../../src/server/index.js', () => ({ startServer: mocks.startServer, stopServer: mocks.stopServer }));
vi.mock('../../src/daemon/reliable-cron.js', () => ({ attachReliableCronExecutor: mocks.attach }));
vi.mock('../../src/daemon/cron-agent-bridge.js', () => ({ getCronAgentBridge: mocks.legacyBridge }));
vi.mock('../../src/scheduler/cron-scheduler.js', () => ({
  getCronScheduler: () => mocks.scheduler,
  isReliableCronEnv: () => ['true', '1'].includes(process.env.CODEBUDDY_CRON_RELIABLE ?? ''),
}));
vi.mock('../../src/observability/run-store.js', () => ({ RunStore: { getInstance: () => ({}) } }));
vi.mock('../../src/daemon/learning-cron-job.js', () => ({
  isLearningDaemonEnabled: mocks.learningEnabled,
  registerLearningCronJob: mocks.registerLearning,
}));

import { registerDaemonCommands } from '../../src/commands/cli/daemon-commands.js';
import { GracefulShutdownManager } from '../../src/utils/graceful-shutdown.js';
import { logger } from '../../src/utils/logger.js';

async function run(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerDaemonCommands(program);
  await program.parseAsync(['node', 'test', 'daemon', ...args, '--port', '3456']);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.startDurable.mockReturnValue({ stop: mocks.stopDurable });
  vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'false');
  mocks.learningEnabled.mockReturnValue(false);
  vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', 'false');
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
  vi.stubEnv('GROK_API_KEY', '');
  vi.stubEnv('XAI_API_KEY', '');
});

afterEach(() => {
  GracefulShutdownManager.getInstance().unregisterHandler('daemon-pid');
  GracefulShutdownManager.getInstance().unregisterHandler('daemon-runtime');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('fusion du cycle de vie daemon et du cron fiable', () => {
  it.each([['start', '--foreground'], ['__run__']])(
    'attache et démarre le cron sans clé via %j',
    async (...args) => {
      await run(args);
      expect(mocks.start).toHaveBeenCalledWith(false);
      expect(mocks.startServer).toHaveBeenCalledWith({ port: 3456, host: '127.0.0.1', authEnabled: false, daemonHeartbeatControl: true });
      expect(mocks.attach).toHaveBeenCalledWith(mocks.scheduler, {
        bridge: { notepadDir: '/isolated/notepad', runStore: {} },
      });
      expect(mocks.scheduler.start).toHaveBeenCalledOnce();
      expect(mocks.startServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.attach.mock.invocationCallOrder[0]!);
      expect(mocks.attach.mock.invocationCallOrder[0]).toBeLessThan(mocks.scheduler.start.mock.invocationCallOrder[0]!);
      expect(mocks.legacyBridge).not.toHaveBeenCalled();
    },
  );

  it('garde le pont fiable quand une clé et la boucle apprentissage sont activées', async () => {
    vi.stubEnv('GROK_API_KEY', 'test-only');
    mocks.learningEnabled.mockReturnValue(true);
    await run(['start', '--foreground']);
    expect(mocks.attach).toHaveBeenCalledOnce();
    expect(mocks.registerLearning).toHaveBeenCalledWith({ scheduler: mocks.scheduler });
    expect(mocks.legacyBridge).not.toHaveBeenCalled();
    expect(mocks.scheduler.setTaskExecutor).not.toHaveBeenCalled();
  });

  it.each(['', 'false'])('conserve le chemin historique quand le drapeau vaut %j', async (value) => {
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', value);
    vi.stubEnv('GROK_API_KEY', 'test-only');
    await run(['start', '--foreground']);
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.scheduler.start).not.toHaveBeenCalled();
    expect(mocks.legacyBridge).toHaveBeenCalledOnce();
    expect(mocks.scheduler.setTaskExecutor).toHaveBeenCalledOnce();
  });

  it('libère son PID et sort en erreur avant le cron si le serveur ne démarre pas', async () => {
    mocks.startServer.mockRejectedValueOnce(new Error('EADDRINUSE'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run(['start', '--foreground'])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.scheduler.start).not.toHaveBeenCalled();
  });
});

it('sort en 78 et libère le PID si le stockage privé cron est refusé', async () => {
  const { PrivateOutputError } = await import('../../src/security/private-output.js');
  mocks.scheduler.start.mockRejectedValueOnce(new PrivateOutputError('/private', 'permissions'));
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  const log = vi.spyOn(logger, 'error');
  await expect(run(['start', '--foreground'])).rejects.toThrow('exit');
  expect(log).toHaveBeenCalledWith('[reliable-cron] failed to start the cron scheduler', expect.any(Object));
  expect(exit).toHaveBeenCalledWith(78);
  expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
});

it('sort en erreur et libère le PID si le cron échoue pour une autre raison', async () => {
  mocks.scheduler.start.mockRejectedValueOnce(new Error('cron unavailable'));
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  await expect(run(['start', '--foreground'])).rejects.toThrow('exit');
  expect(exit).toHaveBeenCalledWith(1);
  expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
});

describe('Grok daemon regressions', () => {
  it('drains scheduler then server before releasing the PID', async () => {
    const handlers = new Map<string, { priority: number; handler: () => unknown }>();
    vi.spyOn(GracefulShutdownManager.getInstance(), 'registerHandler').mockImplementation((h) => { handlers.set(h.name, h); });
    await run(['start', '--foreground']);
    expect(handlers.has('daemon-runtime')).toBe(true);
    const ordered = [...handlers.values()].sort((a, b) => b.priority - a.priority);
    for (const h of ordered) await h.handler();
    expect(mocks.scheduler.stop).toHaveBeenCalledOnce();
    expect(mocks.stopServer).toHaveBeenCalledWith({});
    expect(mocks.scheduler.stop.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopServer.mock.invocationCallOrder[0]!);
    expect(mocks.stopServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.releaseCurrentPid.mock.invocationCallOrder[0]!);
  });
  it('bounds a stuck scheduler and still closes the server before the PID', async () => {
    vi.useFakeTimers();
    const handlers = new Map<string, { priority: number; handler: () => unknown }>();
    vi.spyOn(GracefulShutdownManager.getInstance(), 'registerHandler').mockImplementation((h) => { handlers.set(h.name, h); });
    mocks.scheduler.stop.mockImplementationOnce(() => new Promise<void>(() => {}));
    try {
      await run(['start', '--foreground']);
      const pending = (async () => {
        for (const h of [...handlers.values()].sort((a, b) => b.priority - a.priority)) await h.handler();
      })();
      await vi.advanceTimersByTimeAsync(14999);
      expect(mocks.stopServer).not.toHaveBeenCalled();
      expect(mocks.releaseCurrentPid).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(mocks.stopServer).toHaveBeenCalledOnce();
      expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('refuses a broken reliable cron startup and closes the server before the PID', async () => {
    mocks.scheduler.start.mockRejectedValueOnce(new Error('private cron directory refused'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run(['start', '--foreground'])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.stopServer).toHaveBeenCalledOnce();
    expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
    expect(mocks.stopServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.releaseCurrentPid.mock.invocationCallOrder[0]!);
  });
});


it('SIGTERM waits for cron completion and releases the PID only after server shutdown', async () => {
  GracefulShutdownManager.reset();
  const shutdown = GracefulShutdownManager.getInstance({ timeoutMs: 2000, showProgress: false });
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  const previous = new Map(signals.map(signal => [signal, new Set(process.listeners(signal))]));
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  mocks.scheduler.stop.mockImplementationOnce(() => blocked);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await run(['start', '--foreground']);
    shutdown.registerSignalHandlers();
    const handler = process.listeners('SIGTERM').find(listener => !previous.get('SIGTERM')!.has(listener));
    expect(handler).toBeDefined();
    const pending = handler!('SIGTERM');
    await vi.waitFor(() => expect(mocks.scheduler.stop).toHaveBeenCalledOnce());
    expect(exit).not.toHaveBeenCalled();
    expect(mocks.releaseCurrentPid).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(mocks.stopServer).toHaveBeenCalledOnce();
    expect(mocks.stopServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.releaseCurrentPid.mock.invocationCallOrder[0]!);
    expect(exit).toHaveBeenCalledWith(0);
  } finally {
    finish();
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!previous.get(signal)!.has(listener)) process.removeListener(signal, listener);
    }
    GracefulShutdownManager.reset();
  }
});

it.each([true, false])('garde le code de refus même si le serveur refuse de fermer (privé=%s)', async (privateFailure) => {
  const { PrivateOutputError } = await import('../../src/security/private-output.js');
  mocks.scheduler.start.mockRejectedValueOnce(privateFailure
    ? new PrivateOutputError('/private', 'permissions') : new Error('cron unavailable'));
  mocks.stopServer.mockRejectedValueOnce(new Error('channel disconnect failed'));
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  await expect(run(['start', '--foreground'])).rejects.toThrow('exit');
  expect(exit).toHaveBeenCalledWith(privateFailure ? 78 : 1);
  expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
  expect(mocks.stopServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.releaseCurrentPid.mock.invocationCallOrder[0]!);
});

describe('réconciliation Hermes 4a dans le cron commun', () => {
  it.each([['start', '--foreground'], ['__run__']])('un worker après serveur, arrêté avant serveur et PID : %j', async (...args) => {
    vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'true');
    const handlers = new Map<string, { priority: number; handler: () => unknown }>();
    vi.spyOn(GracefulShutdownManager.getInstance(), 'registerHandler').mockImplementation(h => { handlers.set(h.name, h); });
    await run(args);
    expect(mocks.startDurable).toHaveBeenCalledOnce();
    expect(mocks.scheduler.start).toHaveBeenCalledOnce();
    expect(mocks.startServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.startDurable.mock.invocationCallOrder[0]!);
    expect(mocks.startDurable.mock.invocationCallOrder[0]).toBeLessThan(mocks.scheduler.start.mock.invocationCallOrder[0]!);
    for (const h of [...handlers.values()].sort((a, b) => b.priority - a.priority)) await h.handler();
    expect(mocks.stopDurable).toHaveBeenCalledOnce();
    expect(mocks.scheduler.stop.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopDurable.mock.invocationCallOrder[0]!);
    expect(mocks.stopDurable.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopServer.mock.invocationCallOrder[0]!);
    expect(mocks.stopServer.mock.invocationCallOrder[0]).toBeLessThan(mocks.releaseCurrentPid.mock.invocationCallOrder[0]!);
  });
  it('ferme le worker si le cron obligatoire refuse de démarrer', async () => {
    vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'true');
    mocks.scheduler.start.mockRejectedValueOnce(new Error('cron unavailable'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run(['start', '--foreground'])).rejects.toThrow('exit');
    expect(mocks.stopDurable).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.stopDurable.mock.invocationCallOrder[0]).toBeLessThan(mocks.stopServer.mock.invocationCallOrder[0]!);
  });
});
