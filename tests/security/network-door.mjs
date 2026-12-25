// Run in a fresh Node process. Tripwires installed BEFORE the production entry
// make even a regression offline. Keep the actual built-in fetch and SDKs.
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import tls from 'node:tls';
import { once } from 'node:events';
const require = createRequire(import.meta.url);
const attempts = [];
const nativeConnect = net.Socket.prototype.connect;
let forwarded;
let realSocket;
let loopbackProbe = false;
let datagram;
let udpProbe;
let udpMock;

net.Socket.prototype.connect = function (...args) {
  if (loopbackProbe || this === realSocket) return Reflect.apply(nativeConnect, this, args);
  forwarded = args[0];
  attempts.push('connect');
  process.nextTick(() => this.destroy(new Error('tripwire')));
  return this;
};
for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (const name of ['lookup', 'resolve4', 'reverse']) {
    if (typeof target[name] === 'function') target[name] = () => { attempts.push(name); throw new Error('tripwire'); };
  }
}
for (const name of ['send', 'connect']) {
  const native = dgram.Socket.prototype[name];
  dgram.Socket.prototype[name] = function (...args) {
    if (this === udpProbe) return Reflect.apply(native, this, args);
    attempts.push(name);
    if (this !== udpMock) throw new Error('tripwire');
    datagram = args;
  };
}
syncBuiltinESMExports();
await import('../../src/security/operator-env-capture.ts');
// Exercise the installed guard independently from per-client checks. Even if
// a later environment load changes the flag, the process must stay closed.
delete process.env.CODEBUDDY_LOCAL_ONLY;
delete process.env.CODEBUDDY_LLM_LOCAL_ONLY;
const { default: axios } = await import('axios');
const { default: WebSocket } = await import('ws');
const { default: OpenAI } = await import('openai');
const { default: Anthropic } = await import('@anthropic-ai/sdk');
const { request } = await import('undici');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { WeixinAdapter } = await import('../../src/channels/weixin/index.ts');
const { OtelTracer } = await import('../../src/telemetry/otel-tracer.ts');
const { UserHooksManager } = await import('../../src/hooks/user-hooks.ts');
const realFetch = globalThis.fetch;
let observed;
const destroy = net.Socket.prototype.destroy;
net.Socket.prototype.destroy = function (error) {
  if (error?.name === 'EndpointRefusedError') observed = error;
  return destroy.call(this, error);
};
globalThis.fetch = async (...args) => {
  try { return await realFetch(...args); }
  catch (error) { observed = error; throw error; }
};
const failures = [];
function refused(error) {
  for (let e = error; e; e = e.cause) if (e.name === 'EndpointRefusedError') return true;
  return false;
}
for (const host of ['outside.invalid', '192.0.2.1']) {
  const url = 'https://' + host;
  const sdk = { apiKey: 'fixture', baseURL: url, maxRetries: 0 };
  const clients = {
    fetch: () => realFetch(url),
    undici: () => request(url),
    axios: () => axios.get(url),
    http: () => once(require('http').get('http://' + host), 'response'),
    https: () => once(require('https').get(url), 'response'),
    ws: () => once(new WebSocket('ws://' + host), 'open'),
    tcp: () => once(net.connect(80, host), 'connect'),
    tls: () => once(tls.connect(443, host), 'secureConnect'),
    udp: () => dgram.createSocket('udp4').send('sample', 123, host),
    udpConnect: () => dgram.createSocket('udp4').connect(123, host),
    dns: () => dns.promises.lookup(host),
    resolver: () => new dns.promises.Resolver().resolve4(host),
    callback: () => new Promise((resolve, reject) => dns.lookup(host, err => err ? reject(err) : resolve())),
    openai: () => new OpenAI(sdk).models.list(),
    anthropic: () => new Anthropic(sdk).messages.create({ model: 'future', messages: [], max_tokens: 1 }),
    mcp: async () => {
      const transport = new StreamableHTTPClientTransport(new URL(url));
      await transport.start();
      try { await transport.send({ jsonrpc: '2.0', method: 'ping', id: 1 }); }
      finally { await transport.close(); }
    },
    channel: async () => {
      const adapter = new WeixinAdapter({ webhookUrl: url });
      await adapter.start();
      await adapter.sendText('sample', 'hello');
    },
    telemetry: async () => {
      const tracer = new OtelTracer({ enabled: true, endpoint: url });
      tracer.endSpan(tracer.startSpan('sample'));
      await tracer.dispose();
    },
    hook: async () => {
      const manager = new UserHooksManager(process.cwd());
      await manager.executeHttp({ type: 'http', url, failClosed: true }, {}, 'SessionStart');
    },
  };
  for (const [family, run] of Object.entries(clients)) {
    attempts.length = 0;
    observed = undefined;
    let error;
    try { await run(); } catch (caught) { error = caught; }
    if (attempts.length || !(refused(error) || refused(observed))) {
      failures.push([family, host, attempts.slice(), String(error), String(observed)]);
    }
  }
}

// Exercise the real HTTP stack on hosts that permit local listeners.
const server = require('node:http').createServer((_request, response) => response.end('ok'));
try {
  server.listen(0, '::1');
  await once(server, 'listening');
  loopbackProbe = true;
  const implicit = net.connect({ port: server.address().port });
  try {
    await once(implicit, 'connect');
    if (implicit.remoteAddress !== '::1') failures.push(['implicit IPv6', implicit.remoteAddress]);
  } catch (error) { failures.push(['implicit IPv6', error.message]); }
  finally { implicit.destroy(); }
  const response = await realFetch('http://localhost:' + server.address().port);
  if (response.status !== 200 || await response.text() !== 'ok') failures.push(['IPv6 HTTP']);
} catch (error) {
  if (server.listening || !['EPERM', 'EACCES', 'EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
  console.error('IPv6 listen unavailable:', error.code);
} finally {
  loopbackProbe = false;
  server.close();
}

// Without binding, verify the address reaches Node's listen path without DNS.
const listening = [];
net.Server.prototype._listen2 = function (address) { listening.push(address); };
for (const host of ['0.0.0.0', '::', '127.0.0.2', '::1', 'localhost']) {
  net.createServer().on('error', error => failures.push(['listen', host, error.message])).listen(3456, host);
}
await new Promise(resolve => setImmediate(resolve));
if (listening.length !== 5) failures.push(['listen', listening]);
for (const target of [
  { host: 'localhost', port: 11434 }, { host: '127.255.0.2', port: 1234 },
  { host: '::1', port: 8000 }, { path: 'sample.sock' }, { path: '\\\\.\\pipe\\sample' },
]) {
  attempts.length = 0;
  await once(net.connect(target), 'error');
  if (attempts.join() !== 'connect') failures.push(['local', target]);
}
for (const host of ['localhost', '127.0.0.2', '::1']) {
  attempts.length = 0;
  const [error] = await once(net.connect(20128, host), 'error');
  if (!refused(error) || attempts.length) failures.push(['relay', host]);
}

const both = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
for (const family of [0, 4, 6]) {
  const resolved = await dns.promises.lookup('localhost', { all: true, family });
  if (JSON.stringify(resolved) !== JSON.stringify(both.filter(row => !family || row.family === family))) {
    failures.push(['addresses', family, resolved]);
  }
}
for (const family of ['IPv4', 'IPv6']) {
  const expected = family === 'IPv6' ? '::1' : '127.0.0.1';
  const record = await dns.promises.lookup('localhost', { family });
  const result = await new Promise((resolve, reject) =>
    dns.lookup('localhost', { family }, (error, ip) => error ? reject(error) : resolve(ip)));
  if (record.address !== expected || result !== expected) failures.push(['family', family, record, result]);
}
for (const host of [undefined, '']) {
  await once(net.connect({ host, port: 1234 }), 'error');
  if (forwarded.host !== 'localhost') failures.push(['implicit host', forwarded.host]);
}
let lookups = 0;
const lookup = () => { lookups++; throw new Error('unexpected lookup'); };
for (const host of ['localhost', '127.0.0.1', '::1']) {
  await once(net.connect({ host, port: 1234, lookup }), 'error');
  if (forwarded.host !== host || forwarded.lookup === lookup) failures.push(['options', host, forwarded.host]);
  // Use the real Node resolver even on runners without permission to listen.
  realSocket = new net.Socket();
  const candidates = [];
  realSocket.on('lookup', (_, address) => candidates.push(address));
  const closed = once(realSocket, 'close').catch(() => {});
  realSocket.connect({ host, port: 0, lookup, autoSelectFamily: true });
  await closed;
  if (host === 'localhost' && !candidates.includes('::1')) failures.push(['native lookup', candidates]);
}
if (lookups) failures.push(['custom lookup', lookups]);
for (const type of ['udp4', 'udp6']) {
  const socket = dgram.createSocket(type);
  udpMock = socket;
  try {
    socket.connect(1234, 'localhost');
    const address = type === 'udp6' ? '::1' : '127.0.0.1';
    if (datagram[1] !== address) failures.push(['udp connect', type, datagram]);
    socket.send('ok', 0, 2, 1234, 'localhost');
    if (datagram[4] !== address) failures.push(['udp send', type, datagram]);
    socket.remoteAddress = () => ({ address, port: 1234 });
    for (const tail of [[], [() => {}]]) {
      socket.send(Buffer.from('ok'), 0, 2, ...tail);
      if (datagram[1] !== 0 || datagram[2] !== 2) failures.push(['udp slice', type]);
    }
  } catch (error) { failures.push(['udp', type, error.message]); }
  finally { socket.close(); }

  // Before the connect event, Node treats offset as port and length as
  // address. Preserve its validation error, never invent a remote endpoint.
  udpProbe = dgram.createSocket(type);
  udpProbe.on('error', () => {});
  try {
    udpProbe.connect(1234, 'localhost');
    for (const [offset, code] of [[0, 'ERR_SOCKET_BAD_PORT'], [1, 'ERR_INVALID_ARG_TYPE']]) {
      try {
        udpProbe.send(Buffer.from('xokx'), offset, 2);
        failures.push(['premature send accepted', type, offset]);
      } catch (error) {
        if (error.code !== code) failures.push(['early slice', type, offset, error.name]);
      }
    }
  } finally { udpProbe.close(); }

  // Node consults a custom dgram lookup even for numeric addresses.
  for (const make of [options => dgram.createSocket(options), options => new dgram.Socket(options)]) {
    const probe = make({ type, lookup });
    try {
      probe.bind(0, type === 'udp6' ? '::1' : '127.0.0.1');
      await once(probe, 'listening');
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) {
        failures.push(['udp custom lookup', type, error.message]);
      }
    } finally { probe.close(); }
  }
  if (lookups) failures.push(['unexpected lookups', type, lookups]);

  const receiver = dgram.createSocket(type);
  udpProbe = dgram.createSocket(type);
  let bound = false;
  try {
    receiver.bind(0, type === 'udp6' ? '::1' : '127.0.0.1');
    await once(receiver, 'listening');
    bound = true;
    udpProbe.connect(receiver.address().port, 'localhost');
    await once(udpProbe, 'connect');
    udpProbe.send(Buffer.from('xokx'), 1, 2);
    const [message] = await once(receiver, 'message', { signal: AbortSignal.timeout(2000) });
    if (message.toString() !== 'ok') failures.push(['udp message', type]);
  } catch (error) {
    if (bound || !['EPERM', 'EACCES', 'EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) throw error;
    console.error(type, 'bind unavailable:', error.code);
  } finally {
    receiver.close();
    udpProbe.close();
    udpProbe = undefined;
  }
}
console.log(JSON.stringify(failures));
process.exitCode = failures.length ? 1 : 0;
