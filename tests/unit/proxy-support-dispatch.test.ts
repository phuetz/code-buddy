import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { expect, it, vi } from 'vitest';
import { configureProxy, shouldBypassProxy } from '../../src/utils/proxy-support.js';

it('reaches a loopback provider directly while proxying other origins', async () => {
  const provider = createServer((_request, response) => response.end('provider fixture'));
  // Darwin only binds configured loopback addresses. Keep a direct request
  // outside NO_PROXY there too, and check the whole 127/8 decision separately.
  const secondHost = process.platform === 'darwin' ? '127.0.0.1' : '127.0.0.2';
  const otherLoopback = createServer((_request, response) => response.end('other loopback'));
  let proxyConnections = 0;
  const proxy = createServer();
  proxy.on('connect', (_request, socket) => {
    proxyConnections++;
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const previous = getGlobalDispatcher();

  try {
    for (const server of [provider, proxy]) {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
    }
    await new Promise<void>((resolve, reject) => {
      otherLoopback.once('error', reject);
      otherLoopback.listen(0, secondHost, resolve);
    });
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    vi.stubEnv('HTTP_PROXY', proxyUrl);
    vi.stubEnv('HTTPS_PROXY', proxyUrl);
    vi.stubEnv('NO_PROXY', 'fixture.invalid');
    configureProxy();
    await vi.waitFor(() => expect(getGlobalDispatcher()).not.toBe(previous));

    const reply = await fetch(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`, {
      signal: AbortSignal.timeout(2000),
    });
    expect(await reply.text()).toBe('provider fixture');
    expect(proxyConnections).toBe(0);

    expect(shouldBypassProxy('127.0.0.2')).toBe(true);
    const second = await fetch(`http://${secondHost}:${(otherLoopback.address() as AddressInfo).port}/`, {
      signal: AbortSignal.timeout(2000),
    });
    expect(await second.text()).toBe('other loopback');
    expect(proxyConnections).toBe(0);
    await expect(fetch('http://outside.invalid/', { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
    expect(proxyConnections).toBe(1);
  } finally {
    const dispatcher = getGlobalDispatcher();
    setGlobalDispatcher(previous);
    if (dispatcher !== previous) await dispatcher.destroy();
    for (const server of [provider, otherLoopback, proxy]) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    vi.unstubAllEnvs();
  }
});
