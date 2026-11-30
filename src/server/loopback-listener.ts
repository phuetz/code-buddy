import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createHttpsServer, type ServerOptions } from 'node:https';
import { isIP } from 'node:net';
import { logger } from '../utils/logger.js';
import { isLoopbackHost } from './origin-check.js';

const additionalListeners = new WeakMap<Server, Server>();

/** Opt-in companion listener; never changes the primary bind or its authority. */
export async function startLoopbackListener(
  primary: Server,
  app: RequestListener,
  host: string,
  tls: ServerOptions | null,
): Promise<void> {
  if (process.env.CODEBUDDY_SERVER_LOOPBACK_ALSO !== 'true') return;
  const literal = host.split('%')[0] ?? host;
  const family = isIP(literal);
  // Canonicalize equivalent IPv6 spellings, including mapped IPv4 addresses.
  const ip = family === 6 ? new URL(`http://[${literal}]`).hostname.slice(1, -1) : literal;
  if (isLoopbackHost(host) || isLoopbackHost(ip) || /^::ffff:7f[0-9a-f]{2}:/i.test(ip)) return;
  if (!family || ip === '0.0.0.0' || ip === '::' || ip === '::ffff:0:0') {
    logger.warn('[server-loopback] Additional listener refused: a specific non-loopback IP is required (no wildcard or hostname)');
    return;
  }
  const address = primary.address();
  if (!address || typeof address === 'string') {
    logger.warn('[server-loopback] Additional listener refused: primary is not listening on an IP port');
    return;
  }

  // Same Express application, middleware and TLS policy. HTTP only: the WS
  // handlers own singleton state and must not be initialized a second time.
  await new Promise<void>((resolve) => {
    try {
      const secondary = tls
        ? createHttpsServer(tls, app) as unknown as Server
        : createServer(app);
      secondary.on('upgrade', (_request, socket) => socket.destroy());
      secondary.on('error', (error: NodeJS.ErrnoException) => {
        // This listener is optional. A local port conflict must not take the
        // established network API offline; report degraded operation explicitly.
        logger.warn('[server-loopback] Additional listener failed; primary remains available', {
          code: error.code,
          error: error.message,
        });
        resolve();
      });
      secondary.listen(address.port, '127.0.0.1', () => {
        additionalListeners.set(primary, secondary);
        logger.info(`[server-loopback] HTTP${tls ? 'S' : ''} enabled on 127.0.0.1:${address.port} (no WebSocket)`);
        resolve();
      });
    } catch (error) {
      logger.warn('[server-loopback] Additional listener failed; primary remains available', {
        error: error instanceof Error ? error.message : String(error),
      });
      resolve();
    }
  });
}

/** Initiate both closes together, and wait for both even if one close fails. */
export function closeServerListeners(primary: Server, done: (error?: Error) => void): void {
  const secondary = additionalListeners.get(primary);
  if (!secondary) {
    primary.close(done);
    return;
  }
  additionalListeners.delete(primary);
  let remaining = 2;
  let failure: Error | undefined;
  const closed = (error?: Error) => {
    failure ??= error;
    if (--remaining === 0) done(failure);
  };
  primary.close(closed);
  secondary.close(closed);
}
