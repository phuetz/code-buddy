import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  startServer: vi.fn(async () => {}),
  releaseCurrentPid: vi.fn(async () => {}),
}));

vi.mock('../../src/daemon/index.js', () => ({
  getDaemonManager: () => ({ start: mocks.start, stop: vi.fn(async () => {}), releaseCurrentPid: mocks.releaseCurrentPid }),
}));
vi.mock('../../src/server/index.js', () => ({ startServer: mocks.startServer }));
vi.mock('../../src/daemon/learning-cron-job.js', () => ({ isLearningDaemonEnabled: () => false }));

import * as fs from 'fs';
import * as path from 'path';
import { registerDaemonCommands } from '../../src/commands/cli/daemon-commands.js';
import { GracefulShutdownManager } from '../../src/utils/graceful-shutdown.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

afterEach(() => {
  GracefulShutdownManager.getInstance().unregisterHandler('daemon-pid');
  GracefulShutdownManager.getInstance().unregisterHandler('daemon-restart-guard');
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  mocks.start.mockClear();
  mocks.startServer.mockReset();
  mocks.startServer.mockResolvedValue(undefined);
  mocks.releaseCurrentPid.mockClear();
});

describe('daemon interne', () => {

  it('démarre le serveur par le même chemin en mode foreground', async () => {
    const before = new Set(process.listeners('SIGTERM'));
    const program = new Command();
    registerDaemonCommands(program);
    try {
      await program.parseAsync(['node', 'test', 'daemon', 'start', '--foreground', '--port', '3456']);
      expect(mocks.start).toHaveBeenCalledWith(false);
      expect(mocks.startServer).toHaveBeenCalledWith({ port: 3456, host: '127.0.0.1', authEnabled: false, daemonHeartbeatControl: true });
    } finally {
      for (const listener of process.listeners('SIGTERM')) {
        if (!before.has(listener)) process.removeListener('SIGTERM', listener);
      }
    }
  });

  it('nettoie le PID et quitte en erreur quand le serveur échoue', async () => {
    mocks.startServer.mockRejectedValueOnce(new Error('EADDRINUSE'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as typeof process.exit);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerDaemonCommands(program);
    await expect(program.parseAsync(['node', 'test', 'daemon', 'start', '--foreground'])).rejects.toThrow('exit');
    expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.releaseCurrentPid.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]!);
  });

  it('quitte proprement en 1 quand un autre démon tient déjà le PID', async () => {
    mocks.start.mockRejectedValueOnce(new Error('Daemon already running (PID: 4242)'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as typeof process.exit);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const program = new Command();
    registerDaemonCommands(program);
    await expect(program.parseAsync(['node', 'test', 'daemon', 'start', '--foreground'])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toHaveBeenCalledWith('Failed to start daemon:', 'Daemon already running (PID: 4242)');
    // Le PID appartient à l'autre démon : ni serveur, ni nettoyage, ni handler d'arrêt.
    expect(mocks.startServer).not.toHaveBeenCalled();
    expect(mocks.releaseCurrentPid).not.toHaveBeenCalled();
    expect(GracefulShutdownManager.getInstance().unregisterHandler('daemon-pid')).toBe(false);
  });

  describe('garde de boucle de redémarrage (CODEBUDDY_DAEMON_RESTART_GUARD)', () => {
    let home: string;
    let historyPath: string;

    beforeEach(() => {
      home = makeTmpDir('daemon-guard-home-');
      historyPath = path.join(home, '.codebuddy', 'daemon', 'restart-history.json');
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('CODEBUDDY_DAEMON_RESTART_GUARD', 'true');
      vi.stubEnv('GROK_API_KEY', '');
      vi.stubEnv('XAI_API_KEY', '');
    });

    afterEach(() => {
      removeTestDir(home);
    });

    it('sort en 78 avant de toucher au PID ou au port après 5 démarrages instables', async () => {
      const now = Date.now();
      fs.mkdirSync(path.dirname(historyPath), { recursive: true });
      fs.writeFileSync(historyPath, JSON.stringify({
        version: 1,
        starts: [1, 2, 3, 4, 5].map(i => ({ at: now - i * 10_000, pid: 1000 + i })),
      }));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as typeof process.exit);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const program = new Command();
      registerDaemonCommands(program);
      await expect(program.parseAsync(['node', 'test', 'daemon', 'start', '--foreground'])).rejects.toThrow('exit');
      expect(exit).toHaveBeenCalledWith(78);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('Restart loop detected: 5 unstable daemon starts'));
      expect(mocks.start).not.toHaveBeenCalled();
      expect(mocks.startServer).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toHaveLength(5);
    });

    it('enregistre le démarrage, puis le compte comme instable si un autre démon tient le PID', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const before = new Set(process.listeners('SIGTERM'));
      const program = new Command();
      registerDaemonCommands(program);
      try {
        await program.parseAsync(['node', 'test', 'daemon', 'start', '--foreground']);
      } finally {
        for (const listener of process.listeners('SIGTERM')) {
          if (!before.has(listener)) process.removeListener('SIGTERM', listener);
        }
      }
      expect(mocks.startServer).toHaveBeenCalledOnce();
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toEqual([{ at: expect.any(Number), pid: process.pid }]);
      vi.advanceTimersByTime(60_000);
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toEqual([]);

      mocks.start.mockRejectedValueOnce(new Error('Daemon already running (PID: 4242)'));
      vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as typeof process.exit);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const second = new Command();
      registerDaemonCommands(second);
      await expect(second.parseAsync(['node', 'test', 'daemon', 'start', '--foreground'])).rejects.toThrow('exit');
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toHaveLength(1);
    });

    it('un arrêt gracieux (SIGTERM) ne compte pas comme démarrage instable', async () => {
      const before = new Set(process.listeners('SIGTERM'));
      const program = new Command();
      registerDaemonCommands(program);
      try {
        await program.parseAsync(['node', 'test', 'daemon', 'start', '--foreground']);
      } finally {
        for (const listener of process.listeners('SIGTERM')) {
          if (!before.has(listener)) process.removeListener('SIGTERM', listener);
        }
      }
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toHaveLength(1);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as typeof process.exit);
      try {
        await GracefulShutdownManager.getInstance().shutdown({ exitCode: 0, showProgress: false });
      } finally {
        GracefulShutdownManager.reset();
      }
      expect(exit).toHaveBeenCalledWith(0);
      expect(mocks.releaseCurrentPid).toHaveBeenCalledOnce();
      expect(JSON.parse(fs.readFileSync(historyPath, 'utf8')).starts).toEqual([]);
    });
  });

  it('ne démarre pas un serveur sans authentification sur toutes les interfaces', async () => {
    vi.stubEnv('GROK_API_KEY', '');
    vi.stubEnv('XAI_API_KEY', '');
    const before = new Set(process.listeners('SIGTERM'));
    const program = new Command();
    program.exitOverride();
    registerDaemonCommands(program);
    try {
      await program.parseAsync(['node', 'test', 'daemon', '__run__', '--port', '3456']);
      expect(mocks.startServer).toHaveBeenCalledWith({
        port: 3456,
        host: '127.0.0.1',
        authEnabled: false,
        daemonHeartbeatControl: true,
      });
    } finally {
      for (const listener of process.listeners('SIGTERM')) {
        if (!before.has(listener)) process.removeListener('SIGTERM', listener);
      }
    }
  });
});
