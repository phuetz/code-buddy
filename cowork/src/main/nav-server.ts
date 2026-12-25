import { isLoopbackHostOrAddress } from '../shared/network/loopback.js';
/**
 * @module main/nav-server
 *
 * CLI-driven UI navigation server (155 lines).
 *
 * Exposes HTTP endpoints on 127.0.0.1:19888–19897 for external tools (e.g. Native Engine)
 * to control app page navigation programmatically:
 *   GET /status (Bearer)  → current page state
 *   GET /navigate?page=X  → navigate to welcome, settings, or session pages
 *
 * Dependencies: electron (BrowserWindow)
 */
import * as http from 'http';
import { URL } from 'url';
import type { BrowserWindow } from 'electron';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PublicationError, publishNavCredentials } from './nav-credentials';
import { log, logError, logWarn } from './utils/logger';
import { listenOnFreePort, NAV_PORT } from './nav-server-bind';

const HOST = '127.0.0.1';
const EXEC_TIMEOUT_MS = 3000;
const VALID_TABS = new Set([
  'api',
  'sandbox',
  'connectors',
  'skills',
  'schedule',
  'remote',
  'logs',
  'general',
]);

let server: http.Server | null = null;

function isTrustedBrowserRequest(req: http.IncomingMessage): boolean {
  const host = req.headers.host;
  if (host) {
    try {
      const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!isLoopbackHostOrAddress(hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!isLoopbackHostOrAddress(hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  // Les clients natifs (curl, moteur local) n'envoient pas ces en-têtes.
  // Un navigateur cross-site sans Origin reste refusé via Sec-Fetch-Site.
  const fetchSite = req.headers['sec-fetch-site'];
  return fetchSite !== 'cross-site';
}

function json(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Run executeJavaScript with a timeout to avoid hanging if the renderer is stuck. */
function execJS(win: BrowserWindow, code: string): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    win.webContents.executeJavaScript(code).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('executeJavaScript timed out')), EXEC_TIMEOUT_MS);
    }),
  ]);
}

/**
 * Lightweight HTTP server for CLI-driven UI navigation.
 * Allows CC/Codex to navigate the app to different pages via curl.
 *
 * Routes:
 *   GET /navigate?page=welcome
 *   GET /navigate?page=settings&tab=api
 *   GET /navigate?page=session&id=xxx
 *   GET /status
 */
export function startNavServer(getMainWindow: () => BrowserWindow | null, profile: string): void {
  if (server) return;

  let published = false;
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const instance = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${HOST}:${NAV_PORT}`);
      const pathname = url.pathname;

      if (!isTrustedBrowserRequest(req)) {
        return json(res, 403, { ok: false, error: 'Untrusted browser origin' });
      }

      // Only GET is supported
      if (req.method !== 'GET') {
        return json(res, 405, { ok: false, error: 'Method Not Allowed. Use GET.' });
      }

      if (pathname === '/navigate') {
        const page = url.searchParams.get('page');
        const tab = url.searchParams.get('tab') || undefined;
        const sessionId = url.searchParams.get('id') || undefined;

        if (!page || !['welcome', 'settings', 'session'].includes(page)) {
          return json(res, 400, {
            ok: false,
            error: 'Invalid page. Use: welcome, settings, session',
          });
        }

        if (page === 'settings' && tab && !VALID_TABS.has(tab)) {
          return json(res, 400, {
            ok: false,
            error: `Invalid tab "${tab}". Use: ${[...VALID_TABS].join(', ')}`,
          });
        }

        if (page === 'session' && !sessionId) {
          return json(res, 400, { ok: false, error: 'session page requires id param' });
        }

        // Validate sessionId format to prevent injection: UUID or alphanumeric + hyphens only
        if (sessionId && !/^[0-9a-zA-Z_-]{1,128}$/.test(sessionId)) {
          return json(res, 400, { ok: false, error: 'Invalid session id format' });
        }

        const win = getMainWindow();
        if (!win || win.isDestroyed()) {
          return json(res, 503, { ok: false, error: 'No active window' });
        }

        // Use executeJavaScript to call store actions directly — more reliable
        // than IPC events which can get lost in the preload→React listener chain.
        // JSON.stringify the args to avoid string interpolation injection.
        const args = JSON.stringify([page, tab ?? null, sessionId ?? null]);
        try {
          const result = await execJS(win, `window.__navigate && window.__navigate(...${args})`);
          if (!result) {
            return json(res, 503, {
              ok: false,
              error: 'Renderer not ready (window.__navigate not available)',
            });
          }
        } catch (err) {
          logError('[NavServer] /navigate executeJavaScript error:', err);
          return json(res, 500, { ok: false, error: 'Failed to execute navigation' });
        }

        return json(res, 200, { ok: true, navigated: { page, tab, sessionId } });
      }

      if (pathname === '/status') {
        let authorizationCount = 0;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (req.rawHeaders[i]?.toLowerCase() === 'authorization') authorizationCount++;
        }
        const supplied = Buffer.from(req.headers.authorization ?? '');
        const ready = published && server === instance;
        if (!ready || authorizationCount !== 1 ||
            supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          // A local client can check a stale port before sending its bearer.
          const nonce = req.headers['x-nav-challenge'];
          if (ready && authorizationCount === 0 && typeof nonce === 'string' && /^[a-f0-9]{64}$/.test(nonce)) {
            res.setHeader('X-Nav-Proof', createHmac('sha256', token).update('cowork/status/v1:' + nonce).digest('hex'));
          }
          return json(res, 401, { ok: false, error: 'Cowork status requires a valid Bearer token' });
        }
        const win = getMainWindow();
        if (!win || win.isDestroyed()) {
          return json(res, 503, { ok: false, error: 'No active window' });
        }

        try {
          const state = (await execJS(
            win,
            `JSON.stringify(window.__getNavStatus ? window.__getNavStatus() : {})`
          )) as string;
          const parsed = JSON.parse(state);
          if (!Number.isSafeInteger(parsed?.sessionCount) || parsed.sessionCount < 0) {
            return json(res, 503, { ok: false, error: 'Renderer status bridge not ready' });
          }
          let currentPage = 'welcome';
          if (parsed.showSettings) currentPage = 'settings';
          else if (parsed.activeSessionId) currentPage = 'session';

          return json(res, 200, {
            ok: true,
            page: currentPage,
            activeSessionId: parsed.activeSessionId,
            sessionCount: parsed.sessionCount,
          });
        } catch (err) {
          logError('[NavServer] /status error:', err);
          return json(res, 500, { ok: false, error: 'Failed to read renderer state' });
        }
      }

      json(res, 404, { ok: false, error: 'Not found. Use /navigate or /status' });
    } catch (err) {
      logError('[NavServer] Unexpected error:', err);
      if (!res.headersSent) {
        json(res, 500, { ok: false, error: 'Internal server error' });
      }
    }
  });

  // Don't let the server prevent app exit
  server = instance;
  instance.unref();

  void listenOnFreePort(instance, HOST)
    .then(async (port) => {
      if (server !== instance) {
        instance.close();
        return;
      }
      try {
        await publishNavCredentials(profile, port, token, () => server === instance);
        if (server !== instance) return;
        published = true;
      } catch (error) {
        if (server !== instance) return;
        const reason = error instanceof PublicationError ? error.message : 'unexpected failure';
        logWarn(`[NavServer] Status unavailable during credential publication: ${reason}`);
      }
      if (port !== NAV_PORT) {
        logWarn(`[NavServer] Port ${NAV_PORT} already in use, listening on ${port}`);
      }
      log(`[NavServer] Listening on http://${HOST}:${port}`);
    })
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        logWarn(`[NavServer] Port ${NAV_PORT} already in use, skipping`);
      } else {
        logError('[NavServer] Failed to start:', err);
      }
      if (server === instance) server = null;
    });
}

export function stopNavServer(): void {
  if (server) {
    server.close();
    server = null;
  }
}
