/**
 * Browser guard for servers WITHOUT authentication (`buddy daemon`,
 * `buddy server --no-auth`) — audit of 2026-10-21, finding 6.
 *
 * In that mode every loopback request is an anonymous admin. A web page open
 * in the operator's browser is a loopback client too: a cross-site form POST
 * ran tools, and after DNS rebinding (a foreign `Host` resolving to 127.0.0.1)
 * the page could read the response. The WebSocket upgrade already refused
 * foreign origins; HTTP now applies the same rules:
 *
 * - on a loopback listener, `Host` must name the loopback (any port) —
 *   the DNS-rebinding defence; a network listener relies on its credential;
 * - an `Origin` must be the server itself or an allowed CORS origin
 *   (`null` is refused); a page on another local port counts only when the
 *   operator named that port;
 * - without `Origin`, a browser's `Sec-Fetch-Site` must be `same-origin` or
 *   `none` (typed URL).
 *
 * Non-browser clients (curl, scripts, Cowork's main process) send none of
 * these headers and are unaffected. This replaces the CSRF token for the
 * no-auth mode: the anonymous identity is ambient, so the check is on where
 * the request comes from, not on a secret.
 */
import type { IncomingHttpHeaders } from 'http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { NAME_LOCAL_PAGE_HINT, isLoopbackHost, isOriginAllowed, originEntries, withoutLocalWildcards } from '../origin-check.js';

function hostnameOf(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return null;
  }
}

export interface AnonymousBrowserGuardOptions {
  /** Bind host of the server (`127.0.0.1`, `0.0.0.0`, a LAN name…). */
  bindHost?: string;
  corsOrigins?: string | string[];
}

/**
 * Why a request looks like a browser request from another site, or null.
 * Shared by the HTTP server without authentication and the WebChat channel.
 */
export function browserRequestRefusal(
  headers: IncomingHttpHeaders,
  options: AnonymousBrowserGuardOptions = {},
): string | null {
  const allowedOrigins = originEntries(options.corsOrigins);
  const bindHost = options.bindHost?.trim().toLowerCase().replace(/^\[|\]$/g, '');
  // DNS rebinding only matters for a loopback listener: a network listener
  // (0.0.0.0, a LAN address or name) is reached under any Host its clients
  // use, and its boundary is the credential, not the Host header.
  const enforceHost = !bindHost || isLoopbackHost(bindHost);

  const hostHeader = headers.host;
  if (enforceHost && hostHeader !== undefined) {
    const hostname = hostnameOf(hostHeader)?.replace(/^\[|\]$/g, '').toLowerCase();
    const hostAllowed = !!hostname && isLoopbackHost(hostname);
    if (!hostAllowed) return `Host "${hostHeader}" is not this server.`;
  }

  const origin = headers.origin;
  if (origin !== undefined) {
    const sameOrigin = hostHeader !== undefined
      && (origin === `http://${hostHeader}` || origin === `https://${hostHeader}`);
    if (!sameOrigin && (origin === 'null' || !isOriginAllowed(origin, allowedOrigins))) {
      return `Origin "${origin}" is not allowed.`;
    }
    return null;
  }

  const fetchSite = headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return `Cross-site browser request (Sec-Fetch-Site: ${fetchSite}).`;
  }
  return null;
}

export function createAnonymousBrowserGuard(options: AnonymousBrowserGuardOptions = {}): RequestHandler {
  const named = { ...options, corsOrigins: withoutLocalWildcards(options.corsOrigins) };
  return (req: Request, res: Response, next: NextFunction) => {
    const reason = browserRequestRefusal(req.headers, named);
    if (!reason) return next();
    return res.status(403).json({
      error: 'Forbidden',
      code: 'BROWSER_REQUEST_REFUSED',
      message: `${reason} This server runs without authentication: only local, non-browser clients and its own pages may call it. ${NAME_LOCAL_PAGE_HINT}`,
    });
  };
}
