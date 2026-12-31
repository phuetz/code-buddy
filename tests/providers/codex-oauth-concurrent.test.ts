import type { IncomingHttpHeaders, RequestListener, Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Only the transport is simulated: exercise the real login lifetime, cancel
// handler and port fallback without requiring permission to listen on sockets.
const transport = vi.hoisted(() => ({
  servers: new Map<number, { handler: RequestListener; close: () => void }>(),
  requests: [] as string[],
  bindErrors: new Map<string, string>(),
  ipv6Servers: new Map<number, { handler: RequestListener; close: () => void }>(),
}));
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    createServer: (handler: RequestListener) => {
      const server = new EventEmitter() as Server;
      let boundPort: number | undefined;
      let boundServers = transport.servers;
      server.listen = ((port: number, host: string) => {
        boundServers = host === '::1' ? transport.ipv6Servers : transport.servers;
        queueMicrotask(() => {
          const code = transport.bindErrors.get(`${host}:${port}`);
          if (code) {
            server.emit('error', Object.assign(new Error('bind failed'), { code }));
          } else if (boundServers.has(port)) {
            server.emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }));
          } else {
            boundPort = port;
            boundServers.set(port, { handler, close: () => { server.close(); } });
            server.emit('listening');
          }
        });
        return server;
      }) as Server['listen'];
      server.close = (() => {
        if (boundPort !== undefined) boundServers.delete(boundPort);
        return server;
      }) as Server['close'];
      return server;
    },
  };
});

async function request(input: string | URL | Request, headers: IncomingHttpHeaders = {}): Promise<Response> {
  const url = new URL(String(input));
  transport.requests.push(url.pathname + url.search);
  const server = transport.servers.get(Number(url.port));
  if (!server) throw new Error('connection refused');
  return new Promise<Response>((resolve) => {
    let status = 200;
    const response = {
      writeHead: (code: number) => { status = code; },
      end: (body?: string) => { resolve(new Response(body, { status })); },
    };
    void server.handler(
      { url: url.pathname + url.search, headers: { host: url.host, ...headers } } as Parameters<RequestListener>[0],
      response as unknown as Parameters<RequestListener>[1],
    );
  });
}

beforeEach(() => {
  transport.servers.clear();
  transport.ipv6Servers.clear();
  transport.requests.length = 0;
  transport.bindErrors.clear();
  vi.stubGlobal('fetch', vi.fn(request));
});
afterEach(() => { vi.unstubAllGlobals(); });

import { __test, loginInteractive } from '../../src/providers/codex-oauth.js';

function start() {
  let opened!: (url: string) => void;
  const url = new Promise<string>((resolve) => { opened = resolve; });
  const outcome = loginInteractive(opened).then((auth) => auth, (error: unknown) => error);
  return { url, outcome };
}

async function cancel(url: string) {
  const callback = new URL(new URL(url).searchParams.get('redirect_uri')!);
  await request(new URL('/cancel', callback), { authorization: `Bearer ${new URL(url).searchParams.get('state')}` });
}

describe('concurrent ChatGPT logins', () => {
  it.each(['EAFNOSUPPORT', 'EADDRNOTAVAIL'])('keeps IPv4 login available when IPv6 is disabled (%s)', async (code) => {
    transport.bindErrors.set('::1:1455', code);
    const result = await __test.bindCallbackServer([1455, 1457], (_req, res) => res.end());
    try {
      expect(result.port).toBe(1455);
      expect(transport.servers.has(1455)).toBe(true);
      expect(transport.ipv6Servers.size).toBe(0);
    } finally {
      result.close();
    }
    expect(transport.servers.size).toBe(0);
  });

  it('releases IPv4 before falling back when the IPv6 port belongs to another process', async () => {
    transport.bindErrors.set('::1:1455', 'EADDRINUSE');
    const result = await __test.bindCallbackServer([1455, 1457], (_req, res) => res.end());
    try {
      expect(result.port).toBe(1457);
      expect(transport.servers.has(1455)).toBe(false);
      expect(transport.servers.has(1457)).toBe(true);
      expect(transport.ipv6Servers.has(1457)).toBe(true);
    } finally {
      result.close();
    }
    expect(transport.servers.size).toBe(0);
    expect(transport.ipv6Servers.size).toBe(0);
  });

  it('releases IPv4 and rejects unexpected IPv6 bind failures', async () => {
    transport.bindErrors.set('::1:1455', 'EACCES');
    await expect(__test.bindCallbackServer([1455, 1457], (_req, res) => res.end())).rejects.toMatchObject({ code: 'EACCES' });
    expect(transport.servers.size).toBe(0);
    expect(transport.ipv6Servers.size).toBe(0);
  });

  it('does not let one attempt secret cancel the other login', async () => {
    const first = start();
    const firstUrl = await first.url;
    const second = start();
    const secondUrl = await second.url;
    try {
      const firstAuthorize = new URL(firstUrl);
      const secondAuthorize = new URL(secondUrl);
      expect(firstAuthorize.searchParams.get('state')).not.toBe(secondAuthorize.searchParams.get('state'));
      const secondCallback = new URL(secondAuthorize.searchParams.get('redirect_uri')!);
      const response = await request(new URL('/cancel', secondCallback), {
        authorization: `Bearer ${firstAuthorize.searchParams.get('state')}`,
      });
      expect(response.status).toBe(403);
      expect(transport.servers.size).toBe(2);
    } finally {
      await cancel(firstUrl);
      await cancel(secondUrl);
      await Promise.all([first.outcome, second.outcome]);
    }
    expect(transport.ipv6Servers.size).toBe(0);
  });

  it('requires the attempt secret for cancellation even without browser headers', async () => {
    const first = start();
    const authorize = new URL(await first.url);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    const cancellation = new URL('/cancel', callback);
    try {
      for (const authorization of [undefined, 'Bearer wrong', 'Bearer ' + 'x'.repeat(43)]) {
        expect((await request(cancellation, { authorization })).status).toBe(403);
        expect(transport.servers.has(Number(callback.port))).toBe(true);
      }
      const accepted = await request(cancellation, { authorization: `Bearer ${authorize.searchParams.get('state')}` });
      expect(accepted.status).toBe(200);
      expect(await first.outcome).toEqual(expect.objectContaining({ message: 'Login cancelled by another instance' }));
    } finally {
      if (transport.servers.has(Number(callback.port))) {
        callback.searchParams.set('state', authorize.searchParams.get('state')!);
        callback.searchParams.set('error', 'access_denied');
        await request(callback);
      }
      await first.outcome;
    }
  });

  it('serves the registered localhost redirect on both loopback families', async () => {
    const first = start();
    const authorize = new URL(await first.url);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    try {
      expect(callback.hostname).toBe('localhost');
      expect(transport.servers.has(Number(callback.port))).toBe(true);
      expect(transport.ipv6Servers.has(Number(callback.port))).toBe(true);
    } finally {
      callback.searchParams.set('state', authorize.searchParams.get('state')!);
      callback.searchParams.set('error', 'access_denied');
      await request(callback);
      await first.outcome;
    }
    expect(transport.ipv6Servers.size).toBe(0);
  });

  it.each([undefined, '', 'wrong-state'])('keeps login active after an error with invalid state %s', async (state) => {
    const first = start();
    const firstUrl = await first.url;
    const authorize = new URL(firstUrl);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    let settled = false;
    void first.outcome.then(() => { settled = true; });
    callback.searchParams.set('error', 'access_denied');
    if (state !== undefined) callback.searchParams.set('state', state);
    try {
      const response = await request(callback);
      expect(response.status).toBe(400);
      expect(settled).toBe(false);
      expect(await response.text()).not.toContain('OpenAI a refusé');
      expect(transport.servers.has(Number(callback.port))).toBe(true);
      callback.searchParams.set('state', authorize.searchParams.get('state')!);
      expect((await request(callback)).status).toBe(400);
      expect(await first.outcome).toEqual(expect.objectContaining({ message: 'OAuth provider error: access_denied' }));
    } finally {
      await cancel(firstUrl).catch(() => {});
      await first.outcome;
    }
    expect(transport.servers.size).toBe(0);
  });

  it.each(['error', 'code'])('refuses foreign or missing callback Host before handling %s', async (parameter) => {
    const first = start();
    const firstUrl = await first.url;
    const authorize = new URL(firstUrl);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    callback.searchParams.set(parameter, parameter === 'error' ? 'access_denied' : 'test-code');
    callback.searchParams.set('state', authorize.searchParams.get('state')!);
    let settled = false;
    void first.outcome.then(() => { settled = true; });
    try {
      for (const host of [`attacker.invalid:${callback.port}`, 'localhost:1', undefined]) {
        expect((await request(callback, { host })).status).toBe(403);
        expect(settled).toBe(false);
        expect(transport.servers.has(Number(callback.port))).toBe(true);
      }
      expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).not.toContain('https://auth.openai.com/oauth/token');
    } finally {
      await cancel(firstUrl).catch(() => {});
      await first.outcome;
    }
  });

  it.each(['localhost', '127.0.0.1'])('still ends login for a matching error state on %s', async (host) => {
    const first = start();
    const firstUrl = await first.url;
    const authorize = new URL(firstUrl);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    callback.hostname = host;
    callback.searchParams.set('state', authorize.searchParams.get('state')!);
    callback.searchParams.set('error', 'access_denied');
    // A provider redirect may carry browser headers: state authenticates it.
    const response = await request(callback, { origin: 'https://issuer.invalid', 'sec-fetch-site': 'cross-site' });
    expect(response.status).toBe(400);
    expect(await first.outcome).toEqual(expect.objectContaining({ message: 'OAuth provider error: access_denied' }));
    expect(transport.servers.size).toBe(0);
    expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).not.toContain('https://auth.openai.com/oauth/token');
  });

  it.each(['error', 'error_description'])('redacts and bounds callback %s in the error and HTML', async (parameter) => {
    const first = start();
    const authorize = new URL(await first.url);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    const fakeToken = 'synthetic_callback_' + '0'.repeat(24);
    callback.searchParams.set('state', authorize.searchParams.get('state')!);
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set(parameter, `denied ${fakeToken}\n\t<script>alert('x')</script> ${'detail '.repeat(60)}`);
    const response = await request(callback);
    const error = await first.outcome;
    const html = await response.text();
    expect(response.status).toBe(400);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('denied [redacted]');
    expect(message).not.toContain(fakeToken);
    expect(message).not.toMatch(/[\n\r\t]/);
    expect(message.length).toBeLessThanOrEqual('OAuth provider error: '.length + 200);
    expect(html).not.toContain(fakeToken);
    expect(html).toContain('[redacted]');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('detail '.repeat(30));
    expect(transport.servers.size).toBe(0);
    expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).not.toContain('https://auth.openai.com/oauth/token');
  });

  it('redacts a failed token exchange in both the rejected error and browser HTML', async () => {
    const fakeToken = 'synthetic_oauth_secret_0123456789';
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      if (String(input) === 'https://auth.openai.com/oauth/token') {
        return Promise.resolve(new Response(`issuer refused ${fakeToken} ${'detail '.repeat(60)}`, { status: 400 }));
      }
      return request(input);
    }));
    const first = start();
    const authorize = new URL(await first.url);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', authorize.searchParams.get('state')!);
    const response = await request(callback);
    const error = await first.outcome;
    const html = await response.text();
    expect(response.status).toBe(500);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(fakeToken);
    expect(String(error)).toContain('Token exchange failed (400): issuer refused [redacted]');
    expect(String(error).length).toBeLessThan(240);
    expect(html).not.toContain(fakeToken);
    expect(html).toContain('[redacted]');
    expect(transport.servers.size).toBe(0);
  });

  it('refuses browser-origin and foreign-host cancellation without ending the active login', async () => {
    const first = start();
    const firstUrl = await first.url;
    const callback = new URL(new URL(firstUrl).searchParams.get('redirect_uri')!);
    try {
      for (const headers of [
        { origin: 'https://attacker.invalid' },
        { origin: 'null' },
        { origin: `http://localhost:${callback.port}` },
        { 'sec-fetch-site': 'cross-site' },
        { host: `attacker.invalid:${callback.port}` },
        { host: 'localhost:1' },
        { host: undefined },
      ]) {
        const response = await request(new URL('/cancel', callback), headers);
        expect(response.status, JSON.stringify(headers)).toBe(403);
        expect(transport.servers.has(Number(callback.port))).toBe(true);
      }
      const idle = await request(new URL('/cancel?if_idle=1', callback));
      expect(idle.status).toBe(409);
      const unauthenticated = await request(new URL('/cancel', callback));
      expect(unauthenticated.status).toBe(403);
      await cancel(firstUrl);
      expect(await first.outcome).toEqual(expect.objectContaining({ message: 'Login cancelled by another instance' }));
    } finally {
      await cancel(firstUrl).catch(() => {});
      await first.outcome;
    }
    expect(transport.servers.size).toBe(0);
  });

  it('also filters unexpected exchange exceptions before rendering browser HTML', async () => {
    const fakeToken = 'synthetic_exception_' + '0'.repeat(24);
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      if (String(input) === 'https://auth.openai.com/oauth/token') {
        return Promise.reject(new Error(`transport failed ${fakeToken}`));
      }
      return request(input);
    }));
    const first = start();
    const authorize = new URL(await first.url);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', authorize.searchParams.get('state')!);
    const response = await request(callback);
    const html = await response.text();
    expect(response.status).toBe(500);
    expect(html).not.toContain(fakeToken);
    expect(html).toContain('transport failed [redacted]');
    expect(await first.outcome).toBeInstanceOf(Error);
    expect(transport.servers.size).toBe(0);
  });

  it('keeps the first attempt active and opens the second on the fallback port', async () => {
    const first = start();
    const firstUrl = await first.url;
    const second = start();
    const secondUrl = await second.url;
    try {
      expect(new URL(firstUrl).searchParams.get('redirect_uri')).toContain(':1455/');
      expect(new URL(secondUrl).searchParams.get('redirect_uri')).toContain(':1457/');
      expect(transport.servers.has(1455)).toBe(true);
      // The original attempt can still receive its OAuth callback.
      const callback = new URL(new URL(firstUrl).searchParams.get('redirect_uri')!);
      callback.searchParams.set('error', 'access_denied');
      callback.searchParams.set('state', new URL(firstUrl).searchParams.get('state')!);
      const response = await request(callback);
      expect(response.status).toBe(400);
      expect(await first.outcome).toEqual(expect.objectContaining({ message: 'OAuth provider error: access_denied' }));
    } finally {
      await cancel(firstUrl).catch(() => {});
      await cancel(secondUrl).catch(() => {});
      await Promise.all([first.outcome, second.outcome]);
    }
    expect(transport.servers.size).toBe(0);
  });

  it('fails a third attempt without cancelling either active login', async () => {
    const first = start();
    const firstUrl = await first.url;
    const second = start();
    const secondUrl = await second.url;
    const third = start();
    let thirdUrl: string | undefined;
    const result = await Promise.race([third.outcome, third.url.then((url) => { thirdUrl = url; return 'unexpectedly opened'; })]);
    try {
      expect(result).toEqual(expect.objectContaining({ message: expect.stringContaining('all unavailable') }));
      expect([...transport.servers.keys()]).toEqual([1455, 1457]);
    } finally {
      await cancel(firstUrl).catch(() => {});
      await cancel(secondUrl).catch(() => {});
      if (thirdUrl) await cancel(thirdUrl).catch(() => {});
      await Promise.all([first.outcome, second.outcome, third.outcome]);
    }
  });

  it('also refuses conditional cancellation during token exchange', async () => {
    let releaseTokens!: (response: Response) => void;
    let markExchangeStarted!: () => void;
    const tokens = new Promise<Response>((resolve) => { releaseTokens = resolve; });
    const exchangeStarted = new Promise<void>((resolve) => { markExchangeStarted = resolve; });
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      if (String(input) === 'https://auth.openai.com/oauth/token') {
        markExchangeStarted();
        return tokens;
      }
      return request(input);
    }));
    const first = start();
    const firstUrl = await first.url;
    const authorize = new URL(firstUrl);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', 'test-code');
    callback.searchParams.set('state', authorize.searchParams.get('state')!);
    const response = request(callback);
    await exchangeStarted;
    try {
      const cancelled = await request(new URL('/cancel?if_idle=1', callback));
      expect(cancelled.status).toBe(409);
      expect(transport.servers.has(1455)).toBe(true);
    } finally {
      // Reject the simulated exchange, avoiding any credential write.
      releaseTokens(new Response('test issuer refused', { status: 400 }));
      await response;
      await first.outcome;
    }
    expect(transport.servers.size).toBe(0);
  });

  it('still reclaims an abandoned server that accepts cancellation', async () => {
    transport.servers.set(1455, {
      handler: (_req, res) => {
        res.writeHead(200);
        res.end('cancelled');
        transport.servers.delete(1455);
      },
      close: () => { transport.servers.delete(1455); },
    });
    const result = await __test.bindCallbackServer([1455, 1457], (_req, res) => res.end());
    try {
      expect(result.port).toBe(1455);
    } finally {
      result.close();
    }
  });
});


// The integrated callback contract uses 400 for invalid state, 403 for foreign Host.
describe('Grok OAuth callback errors', () => {
  it('requires the attempt state before an error can end the login and sanitizes its detail', async () => {
    const first = start();
    const authorize = new URL(await first.url);
    const callback = new URL(authorize.searchParams.get('redirect_uri')!);
    try {
      callback.searchParams.set('error', 'access_denied');
      callback.searchParams.set('error_description', 'untrusted callback');
      expect((await request(callback)).status).toBe(400);
      expect(transport.servers.has(Number(callback.port))).toBe(true);
      callback.searchParams.set('state', 'wrong-state');
      expect((await request(callback)).status).toBe(400);
      callback.searchParams.delete('error');
      callback.searchParams.set('code', 'untrusted-code');
      expect((await request(callback)).status).toBe(400);
      expect(transport.servers.has(Number(callback.port))).toBe(true);
      callback.searchParams.set('error', 'access_denied');
      callback.searchParams.set('state', authorize.searchParams.get('state')!);
      expect((await request(callback, { host: `foreign.invalid:${callback.port}` })).status).toBe(403);
      expect(transport.servers.has(Number(callback.port))).toBe(true);
      const synthetic = 'synthetic_callback_' + 'x'.repeat(30);
      callback.searchParams.set('error_description', `refused \u001b[31m ${synthetic} ${'x '.repeat(200)}`);
      const response = await request(callback);
      expect(response.status).toBe(400);
      const error = await first.outcome;
      expect(String(error)).not.toContain(synthetic);
      expect(String(error)).not.toContain('\u001b');
      expect(String(error).length).toBeLessThan(240);
      expect(await response.text()).not.toContain(synthetic);
    } finally { await cancel(authorize.toString()).catch(() => {}); await first.outcome; }
  });
});
