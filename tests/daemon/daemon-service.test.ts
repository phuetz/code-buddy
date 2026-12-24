import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDaemonService, type DaemonServiceDeps } from '../../src/daemon/daemon-service.js';
import { readServiceState, type ProcessSignals } from '../../src/daemon/reliable-service.js';
import type { NotifySender } from '../../src/daemon/systemd-notifier.js';
import { PrivateOutputError } from '../../src/security/private-output.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const defaults = vi.hoisted(() => ({
  startServer: vi.fn(async (_config: unknown) => { throw new Error('QA_DEFAULT_SERVER'); }),
  start: vi.fn(async (_detach: boolean) => {}),
  releaseOwnPid: vi.fn(async () => true),
  pidFile: '',
}));
// Only the default dependencies use these; the other tests inject their own.
vi.mock('../../src/server/index.js', () => ({ startServer: defaults.startServer, stopServer: async () => {} }));
vi.mock('../../src/daemon/daemon-manager.js', () => ({
  getDaemonManager: () => ({
    start: defaults.start,
    releaseOwnPid: defaults.releaseOwnPid,
    getConfig: () => ({ pidFile: defaults.pidFile }),
  }),
}));

function fakeSignals(): ProcessSignals & { emit(signal: NodeJS.Signals): void } {
  const emitter = new EventEmitter();
  return {
    on: (signal, listener) => emitter.on(signal, listener),
    removeListener: (signal, listener) => emitter.removeListener(signal, listener),
    emit: (signal) => { emitter.emit(signal, signal); },
  };
}

function recorder(): { notifier: NotifySender; sent: string[][] } {
  const sent: string[][] = [];
  return { sent, notifier: { assertAvailable: async () => {}, send: async (fields) => { sent.push(fields); } } };
}

function listen(port = 0): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => { res.end('ok'); });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

let dir: string;
let statePath: string;
const servers: http.Server[] = [];
const order: string[] = [];

function deps(overrides: Partial<DaemonServiceDeps> = {}): Partial<DaemonServiceDeps> {
  return {
    claimPid: async () => { order.push('claimPid'); },
    releasePid: async () => { order.push('releasePid'); },
    startServer: async () => {
      order.push('startServer');
      const server = await listen();
      servers.push(server);
      return server;
    },
    stopServer: (server) => new Promise<void>((resolve, reject) => {
      order.push('stopServer');
      server.close((error) => (error ? reject(error) : resolve()));
    }),
    ...overrides,
  };
}

beforeEach(() => {
  dir = makeTmpDir('daemon-service-');
  statePath = path.join(dir, 'daemon-service-state.json');
  order.length = 0;
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  removeTestDir(dir);
});

describe('runDaemonService', () => {
  it('keeps the unauthenticated server on loopback and its state next to the PID file', async () => {
    defaults.pidFile = path.join(dir, 'daemon', 'codebuddy.pid');
    const code = await runDaemonService({
      port: 3456,
      notifier: recorder().notifier,
      heartbeatMs: 0,
      processSignals: fakeSignals(),
      startCron: async () => undefined,
    });
    expect(code).toBe(1);
    expect(defaults.start).toHaveBeenCalledWith(false);
    expect(defaults.startServer).toHaveBeenCalledWith({ port: 3456, host: '127.0.0.1', authEnabled: false, daemonHeartbeatControl: true });
    expect(defaults.releaseOwnPid).toHaveBeenCalledOnce();
    expect(await readServiceState(path.join(dir, 'daemon', 'daemon-service-state.json')))
      .toMatchObject({ state: 'failed', error: 'QA_DEFAULT_SERVER' });
  });

  it('boots PID, server and cron before READY, and stops them all on SIGTERM', async () => {
    const signals = fakeSignals();
    const { notifier, sent } = recorder();
    const exit = runDaemonService({
      port: 0,
      statePath,
      notifier,
      heartbeatMs: 0,
      processSignals: signals,
      deps: deps(),
      startCron: async () => { order.push('startCron'); return { stop: () => { order.push('stopCron'); } }; },
      onReady: () => { order.push('onReady'); },
    });
    await vi.waitFor(() => expect(sent[0]).toEqual(['READY=1', 'STATUS=codebuddy-daemon ready']));
    await vi.waitFor(() => expect(order).toContain('onReady'));
    expect(order).toEqual(['claimPid', 'startServer', 'startCron', 'onReady']);
    const port = (servers[0]!.address() as AddressInfo).port;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
    expect(order.slice(4)).toEqual(['stopCron', 'stopServer', 'releasePid']);
    expect(servers[0]!.listening).toBe(false);
    expect((await readServiceState(statePath))?.state).toBe('stopped');
  });

  it('refuses the start when the server cannot listen, and releases its PID', async () => {
    const occupied = await listen();
    servers.push(occupied);
    const busyPort = (occupied.address() as AddressInfo).port;
    const { notifier, sent } = recorder();
    const startCron = vi.fn(async () => undefined);
    const code = await runDaemonService({
      port: busyPort,
      statePath,
      notifier,
      heartbeatMs: 0,
      processSignals: fakeSignals(),
      deps: deps({ startServer: (port) => listen(port) }),
      startCron,
    });
    expect(code).toBe(1);
    expect(sent.some((fields) => fields[0] === 'READY=1')).toBe(false);
    expect(startCron).not.toHaveBeenCalled();
    expect(order).toEqual(['claimPid', 'releasePid']);
    expect((await readServiceState(statePath))?.error).toMatch(/EADDRINUSE/);
  });

  it('refuses the start when the reliable cron fails, and closes the server it opened', async () => {
    const { notifier, sent } = recorder();
    const code = await runDaemonService({
      port: 0,
      statePath,
      notifier,
      heartbeatMs: 0,
      processSignals: fakeSignals(),
      deps: deps(),
      startCron: async () => { throw new Error('QA_SCHEDULER_FAILURE'); },
    });
    expect(code).toBe(1);
    expect(sent.some((fields) => fields[0] === 'READY=1')).toBe(false);
    expect(servers[0]!.listening).toBe(false);
    expect(order).toEqual(['claimPid', 'startServer', 'stopServer', 'releasePid']);
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'QA_SCHEDULER_FAILURE' });
  });

  it.each(['claimPid', 'startServer', 'startCron'] as const)('exits 78 on a private output refusal during %s, without READY and with cleanup', async (stage) => {
    const { notifier, sent } = recorder();
    const refusal = new PrivateOutputError('/qa/cron', 'permissions');
    // No socket is needed to prove boot error classification. Real server
    // shutdown on a cron failure is covered by the preceding integration test.
    const unopened = http.createServer();
    const onBootFailure = vi.fn(async (_error: unknown) => {});
    const code = await runDaemonService({
      port: 0, statePath, notifier, heartbeatMs: 0, processSignals: fakeSignals(), onBootFailure,
      deps: deps({
        startServer: async () => { order.push('startServer'); return unopened; },
        ...(stage === 'startCron' ? {} : { [stage]: async () => { throw refusal; } }),
      }),
      startCron: async () => { throw refusal; },
    });
    expect(code).toBe(78);
    expect(onBootFailure).toHaveBeenCalledWith(refusal);
    expect(sent.some((fields) => fields[0] === 'READY=1')).toBe(false);
    expect(order).toContain('releasePid');
    if (stage === 'startCron') {
      expect(order).toEqual(['claimPid', 'startServer', 'releasePid']);
      expect(unopened.listening).toBe(false);
    }
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: refusal.message });
  });

  it('exits 1 when the server closes on its own after READY', async () => {
    const { notifier, sent } = recorder();
    const exit = runDaemonService({
      port: 0,
      statePath,
      notifier,
      heartbeatMs: 0,
      processSignals: fakeSignals(),
      deps: deps(),
      startCron: async () => undefined,
    });
    await vi.waitFor(() => expect(sent[0]?.[0]).toBe('READY=1'));
    servers[0]!.close();
    expect(await exit).toBe(1);
    expect(order.at(-1)).toBe('releasePid');
    expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'daemon server closed unexpectedly' });
  });

  // Seen as an "Unhandled Rejection" of the suite under load (integration of
  // the train, 31/10): the server closing before `run()` subscribes (here during
  // the cron boot step) rejected the serving promise with no handler. On the
  // real CLI that reaches the global unhandledRejection handler, which exits
  // through the shutdown manager instead of the bounded service stop.
  it('handles a server closing during the boot without an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { notifier } = recorder();
      const onReady = vi.fn();
      const code = await runDaemonService({
        port: 0,
        statePath,
        onReady,
        notifier,
        heartbeatMs: 0,
        processSignals: fakeSignals(),
        deps: deps(),
        startCron: async () => {
          servers[0]!.close();
          // Let the 'close' event fire and the rejection be checked.
          await new Promise((resolve) => setTimeout(resolve, 50));
          return undefined;
        },
      });
      expect(code).toBe(1);
      expect(onReady).not.toHaveBeenCalled();
      expect(order.at(-1)).toBe('releasePid');
      expect(await readServiceState(statePath)).toMatchObject({ state: 'failed', error: 'daemon server closed unexpectedly' });
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  // Found by the end-to-end run of `daemon __run__`: an agent turn still in
  // flight over HTTP held server.close() past the cleanup bound, so the stop
  // ended `failed`, exit 1, PID file left behind.
  it('cuts an HTTP request still in flight after a grace, then releases the PID and ends stopped', async () => {
    const signals = fakeSignals();
    const { notifier, sent } = recorder();
    let received!: () => void;
    const requestReceived = new Promise<void>((resolve) => { received = resolve; });
    const exit = runDaemonService({
      port: 0,
      statePath,
      notifier,
      heartbeatMs: 0,
      requestGraceMs: 50,
      processSignals: signals,
      deps: deps({
        startServer: async () => {
          order.push('startServer');
          const server = http.createServer(() => { received(); /* a long agent turn: never answers */ });
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          servers.push(server);
          return server;
        },
      }),
      startCron: async () => undefined,
    });
    await vi.waitFor(() => expect(sent[0]?.[0]).toBe('READY=1'));
    const port = (servers[0]!.address() as AddressInfo).port;
    const pending = fetch(`http://127.0.0.1:${port}/api/chat`, { method: 'POST', body: '{}' }).then(
      () => 'answered',
      () => 'cut',
    );
    await requestReceived;
    const started = Date.now();
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await pending).toBe('cut');
    expect(order.at(-1)).toBe('releasePid');
    expect((await readServiceState(statePath))?.state).toBe('stopped');
  }, 15_000);

  it('withholds the watchdog heartbeat while the server is not listening', async () => {
    const { notifier, sent } = recorder();
    const signals = fakeSignals();
    let release!: () => void;
    const exit = runDaemonService({
      port: 0,
      statePath,
      notifier,
      heartbeatMs: 20,
      processSignals: signals,
      deps: deps(),
      startCron: async () => ({ stop: () => new Promise<void>((resolve) => { release = resolve; release(); }) }),
    });
    await vi.waitFor(() => expect(sent[0]?.[0]).toBe('READY=1'));
    // Simulate a lost listener after a valid startup, without emitting close.
    Object.defineProperty(servers[0]!, 'listening', { value: false, configurable: true });
    const heartbeatsBefore = sent.filter((fields) => fields[0] === 'WATCHDOG=1').length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent.filter((fields) => fields[0] === 'WATCHDOG=1')).toHaveLength(heartbeatsBefore);
    delete (servers[0]! as unknown as { listening?: boolean }).listening;
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
  });
});
