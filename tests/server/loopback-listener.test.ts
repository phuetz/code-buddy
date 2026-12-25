import { EventEmitter } from 'node:events';
import type { RequestListener, Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ http: vi.fn(), https: vi.fn(), warn: vi.fn(), info: vi.fn() }));
vi.mock('node:http', async (original) => ({
  ...await original<typeof import('node:http')>(), createServer: mocks.http,
}));
vi.mock('node:https', async (original) => ({
  ...await original<typeof import('node:https')>(), createServer: mocks.https,
}));
vi.mock('../../src/utils/logger.js', () => ({ logger: { warn: mocks.warn, info: mocks.info } }));

import { closeServerListeners, startLoopbackListener } from '../../src/server/loopback-listener.js';

class Listener extends EventEmitter {
  closed?: (error?: Error) => void;
  address = vi.fn(() => ({ address: '192.0.2.1', family: 'IPv4', port: 15763 }));
  listen = vi.fn((_port: number, _host: string, ready: () => void) => { ready(); return this; });
  close = vi.fn((done: (error?: Error) => void) => { this.closed = done; return this; });
  asServer(): Server { return this as unknown as Server; }
}

let primary: Listener;
let secondary: Listener;
const app: RequestListener = (_req, res) => res.end('fixture');
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('CODEBUDDY_SERVER_LOOPBACK_ALSO', 'true');
  primary = new Listener();
  secondary = new Listener();
  mocks.http.mockReturnValue(secondary);
  mocks.https.mockReturnValue(secondary);
});
afterEach(() => vi.unstubAllEnvs());

describe('optional loopback listener lifecycle', () => {
  it.each([undefined, '', 'false', '1', 'TRUE'])('does nothing with opt-in %j', async (value) => {
    vi.stubEnv('CODEBUDDY_SERVER_LOOPBACK_ALSO', value);
    await startLoopbackListener(primary.asServer(), app, '192.0.2.1', null);
    expect(primary.address).not.toHaveBeenCalled();
    expect(mocks.http).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.info).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '127.8.9.10', '::1', '0::1', '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', 'localhost'])(
    'does not duplicate loopback %s', async (host) => {
      await startLoopbackListener(primary.asServer(), app, host, null);
      expect(mocks.http).not.toHaveBeenCalled();
      expect(mocks.warn).not.toHaveBeenCalled();
    },
  );

  it.each(['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '::ffff:0:0', 'example.invalid'])(
    'refuses an additional listener for %s with a warning', async (host) => {
      await startLoopbackListener(primary.asServer(), app, host, null);
      expect(mocks.http).not.toHaveBeenCalled();
      expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('refused'));
    },
  );

  it.each(['192.0.2.1', '2001:db8::1'])('shares the app and actual port for %s; waits for both closes', async (host) => {
    await startLoopbackListener(primary.asServer(), app, host, null);
    expect(mocks.http).toHaveBeenCalledWith(app);
    expect(secondary.listen).toHaveBeenCalledWith(15763, '127.0.0.1', expect.any(Function));
    const done = vi.fn();
    closeServerListeners(primary.asServer(), done);
    expect(primary.close).toHaveBeenCalledOnce();
    expect(secondary.close).toHaveBeenCalledOnce();
    primary.closed?.();
    expect(done).not.toHaveBeenCalled();
    secondary.closed?.();
    expect(done).toHaveBeenCalledWith(undefined);
  });

  it('keeps TLS and rejects upgrades without mounting another WebSocket handler', async () => {
    const tls = { cert: Buffer.from('fixture'), key: Buffer.from('fixture') };
    await startLoopbackListener(primary.asServer(), app, '192.0.2.1', tls);
    expect(mocks.https).toHaveBeenCalledWith(tls, app);
    expect(mocks.http).not.toHaveBeenCalled();
    const socket = { destroy: vi.fn() };
    secondary.emit('upgrade', {}, socket);
    expect(socket.destroy).toHaveBeenCalledOnce();
  });

  it('logs EADDRINUSE without closing or rejecting the primary', async () => {
    secondary.listen.mockImplementation(() => {
      secondary.emit('error', Object.assign(new Error('port taken'), { code: 'EADDRINUSE' }));
      return secondary;
    });
    await expect(startLoopbackListener(primary.asServer(), app, '192.0.2.1', null)).resolves.toBeUndefined();
    expect(primary.close).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('primary remains available'),
      expect.objectContaining({ code: 'EADDRINUSE' }));
    closeServerListeners(primary.asServer(), vi.fn());
    expect(secondary.close).not.toHaveBeenCalled();
  });

  it('also contains a synchronous listen failure', async () => {
    secondary.listen.mockImplementation(() => { throw new Error('listen failed'); });
    await expect(startLoopbackListener(primary.asServer(), app, '192.0.2.1', null)).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('primary remains available'),
      { error: 'listen failed' });
    expect(primary.close).not.toHaveBeenCalled();
  });

  it('contains listener construction failures as well', async () => {
    mocks.http.mockImplementationOnce(() => { throw new Error('construction failed'); });
    await expect(startLoopbackListener(primary.asServer(), app, '192.0.2.1', null)).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledWith(expect.stringContaining('primary remains available'),
      { error: 'construction failed' });
    expect(primary.close).not.toHaveBeenCalled();
  });

  it('still waits for the secondary if closing the primary fails', async () => {
    await startLoopbackListener(primary.asServer(), app, '192.0.2.1', null);
    const failure = new Error('primary close failed');
    const done = vi.fn();
    closeServerListeners(primary.asServer(), done);
    primary.closed?.(failure);
    expect(done).not.toHaveBeenCalled();
    secondary.closed?.();
    expect(done).toHaveBeenCalledWith(failure);
  });
});
