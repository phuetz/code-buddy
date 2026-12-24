import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import { EndpointRefusedError, isLocalOnly, isLoopbackHostOrAddress, isRelayPort } from '../providers/model-egress.js';

const installed = Symbol.for('codebuddy.localNetwork');
const refusal = () => new EndpointRefusedError('Local-only mode requires a service on this computer');

function wantsIPv6(family: unknown): boolean {
  return family === 6 || family === 'IPv6';
}

// Never consult a search domain, hosts alias or custom lookup for localhost.
function numericHost(host: unknown, ipv6 = false): string {
  if (host == null || host === '' || (typeof host === 'string' && host.toLowerCase() === 'localhost')) {
    return ipv6 ? '::1' : '127.0.0.1';
  }
  if (typeof host !== 'string' || !net.isIP(host) || !isLoopbackHostOrAddress(host)) throw refusal();
  return host;
}

// Node also uses dns.lookup synchronously to normalize numeric listen hosts.
// Binding an interface must not grant an outbound connection to it.
let binding = false;
function preserveBind(target: object, method: 'listen' | 'bind'): void {
  const original = Reflect.get(target, method);
  Object.defineProperty(target, method, { configurable: true, writable: true,
    value(this: unknown, ...args: unknown[]) {
      const previous = binding;
      binding = true;
      try { return Reflect.apply(original, this, args); }
      finally { binding = previous; }
    },
  });
}

function guardSockets(): void {
  preserveBind(net.Server.prototype, 'listen');
  preserveBind(dgram.Socket.prototype, 'bind');
  const connect = net.Socket.prototype.connect;
  // net.connect and tls.connect ultimately call Socket.connect, including
  // Node's bundled fetch. Node may pass its already-normalized argument pair.
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const pair = Array.isArray(args[0]) ? args[0] : args;
    const [first, second] = pair;
    if (typeof first === 'string' && !(Number(first) >= 0)) return Reflect.apply(connect, this, args);
    const options = typeof first === 'object' && first !== null
      ? first as net.TcpNetConnectOpts & { path?: string }
      : { port: Number(first), host: typeof second === 'string' ? second : undefined };
    if ('path' in options && options.path && options.port == null) return Reflect.apply(connect, this, args);
    try {
      if (isRelayPort(Number(options.port))) throw refusal();
      const family = 'family' in options ? options.family : undefined;
      const host = !family && (!options.host || options.host.toLowerCase() === 'localhost')
        ? 'localhost' : numericHost(options.host, wantsIPv6(family));
      const callback = pair.find((arg: unknown) => typeof arg === 'function');
      return Reflect.apply(connect, this, [{ ...options, host, lookup: undefined }, callback]);
    } catch (error) {
      // Clients attach their error listeners after connect() returns.
      process.nextTick(() => this.destroy(error as Error));
      return this;
    }
  } as typeof connect;

  // Unlike TCP, dgram uses a supplied lookup even for numeric addresses.
  // Both entry points construct their own native handle with that resolver.
  function trustedOptions(args: unknown[]): unknown[] {
    const options = args[0];
    if (options && typeof options === 'object') args[0] = { ...options, lookup: undefined };
    return args;
  }
  dgram.createSocket = new Proxy(dgram.createSocket, {
    apply: (create, receiver, args) => Reflect.apply(create, receiver, trustedOptions(args)),
  });
  dgram.Socket = new Proxy(dgram.Socket, {
    construct: (Socket, args, target) => Reflect.construct(Socket, trustedOptions(args), target),
  });
  const proto = dgram.Socket.prototype;
  for (const method of ['connect', 'send'] as const) {
    const original = proto[method];
    Object.defineProperty(proto, method, { configurable: true, writable: true,
      value(this: dgram.Socket, ...args: unknown[]) {
        // send(buffer, [offset, length,] port, [address,] callback)
        if (method === 'send' && typeof args[2] === 'number' &&
            (args[3] == null || typeof args[3] === 'function')) {
          // A numeric length without a destination is a connected slice.
          // Before 'connect', Node rejects it as an invalid port/address.
          return Reflect.apply(original, this, args);
        }
        const hasOffset = typeof args[3] === 'number' || typeof args[3] === 'string';
        const index = method === 'connect' ? 0 : hasOffset ? 3 : 1;
        if (typeof args[index] !== 'function' && args[index] != null) {
          if (isRelayPort(Number(args[index]))) throw refusal();
          const address = args[index + 1];
          if (address != null && typeof address !== 'function') {
            args[index + 1] = numericHost(address, Reflect.get(this, 'type') === 'udp6');
          }
        }
        return Reflect.apply(original, this, args);
      },
    });
  }
}

function guardDns(target: object, promises: boolean): void {
  for (const name of Object.getOwnPropertyNames(target)) {
    if (!/^(?:lookup(?:Service)?|resolve\w*|reverse)$/.test(name)) continue;
    Object.defineProperty(target, name, { configurable: true, writable: true,
      value(host: string, ...args: unknown[]): Promise<unknown> | void {
        const callback = args.at(-1);
        try {
          // resolve*, reverse and lookupService are explicit DNS requests.
          if (name !== 'lookup') throw refusal();
          const opts = args[0] as { family?: number | string; all?: boolean } | undefined;
          const address = binding && net.isIP(host) ? host : numericHost(host, wantsIPv6(opts?.family ?? args[0]));
          const family = net.isIP(address);
          const addresses = [{ address, family }];
          if (opts?.all && !opts.family && host.toLowerCase() === 'localhost') {
            addresses.push({ address: '::1', family: 6 });
          }
          const result = opts?.all ? addresses : { address, family };
          if (promises) return Promise.resolve(result);
          if (typeof callback === 'function') process.nextTick(callback, null, opts?.all ? result : address, family);
        } catch (error) {
          if (promises) return Promise.reject(error);
          if (typeof callback !== 'function') throw error;
          process.nextTick(callback, error);
        }
      },
    });
  }
}

/** Install once per Node realm, before importing clients. Never loosen a running process. */
export function installLocalNetworkGuard(): void {
  if (!isLocalOnly() || Reflect.has(net.Socket.prototype, installed)) return;
  // axios and other clients may independently consult proxy-from-env.
  process.env.NO_PROXY = process.env.no_proxy = '*';
  // Node's --use-env-proxy captures its own HTTP agents before user code.
  // A local proxy is a valid socket address, so it must never be selected.
  http.globalAgent = new http.Agent({ keepAlive: true, timeout: 5000 });
  https.globalAgent = new https.Agent({ keepAlive: true, timeout: 5000 });
  guardSockets();
  guardDns(dns, false);
  guardDns(dns.Resolver.prototype, false);
  guardDns(dns.promises, true);
  guardDns(dns.promises.Resolver.prototype, true);
  syncBuiltinESMExports();
  Object.defineProperty(net.Socket.prototype, installed, { value: true });
  process.stderr.write('Local-only mode: Node network restricted to this computer. Agent and user commands, shell hooks, user MCP servers, browsers and other external programs can still use the network.\n');
}

installLocalNetworkGuard();
