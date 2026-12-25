/**
 * Mobile PWA Router
 *
 * Serves the mobile PWA static assets under /__codebuddy__/mobile/
 * Same mount pattern as /__codebuddy__/canvas/ and /__codebuddy__/a2ui/.
 */

import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../../utils/logger.js';
import { isLocalOperatorRequest } from '../middleware/auth.js';
import { isHostOwner } from '../middleware/resource-access.js';
import { OPEN_MOBILE_ROUTES, ownerGate } from '../middleware/owner-gate.js';
import { readActiveMobileJwt } from './request-auth.js';
import { listAlbum, readAlbumEntry } from './album.js';
import { buildMobileStatus } from './status.js';
import { readConversationLog } from '../../companion/mobile-conversation-log.js';
import { fetchLinkPreview } from './link-preview.js';
import { forwardMobileTextToTelegram } from './telegram-forward.js';
import { isMobileLisa3dEnabled, mobileLisa3dRouter, readMobileLisa3dShell, withMobileLisa3dWorker } from './lisa-3d.js';
import {
  deletePushSubscription,
  isMobilePushEnabled,
  loadOrCreateVapidKeys,
  savePushSubscription,
} from './push.js';
import {
  handleContinueResumeSession,
  handleGetResumeSession,
  handleGetSharedPresence,
  handleGrantResumeAccess,
  handleListResumeSessions,
  requireResumeAccess,
} from './resume-sessions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveMobilePwaAssetsDir(here = __dirname): string {
  const candidates = [
    path.join(here, 'assets'),
    path.resolve(here, '../../../src/server/mobile/assets'),
  ];
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return candidates[0] ?? path.join(here, 'assets');
}

export const MOBILE_PWA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  // `blob:` is required by the photo features and is NOT a weakening: a blob
  // URL is minted by this page for bytes it already holds, it cannot be forged
  // by a third party, and it is strictly narrower than the `data:` already
  // allowed. Two paths need it — the composer resizes a picked photo through an
  // <img> fed by URL.createObjectURL, and an album thumbnail must be FETCHED
  // (the album route is authenticated, so a plain <img src> would carry no
  // token) and then displayed from the resulting blob.
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

const ASSETS_DIR = resolveMobilePwaAssetsDir();

const mobilePwaRouter = Router();

mobilePwaRouter.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

/** On a server without authentication, the machine itself needs no token. With it, everyone shows one. */
function isLocalWithoutToken(req: Request): boolean {
  return req.app?.get?.('authEnabled') !== true && !req.headers.authorization && isLocalOperatorRequest(req);
}

/** Who is asking: a token, or the machine itself, which is the owner's. */
function mobilePrincipal(req: Request): Parameters<typeof isHostOwner>[0] | undefined {
  const payload = readActiveMobileJwt(req);
  if (payload) return { ...payload, userId: payload.userId ?? payload.sub };
  return isLocalWithoutToken(req) ? { identity: 'owner' } : undefined;
}

// This router comes before the global authentication: it has the same gate, for its own tokens.
mobilePwaRouter.use(ownerGate(OPEN_MOBILE_ROUTES, mobilePrincipal));

// `res.sendFile(absolutePath)` makes `send` apply its dotfile policy to EVERY
// segment of the path, so any install under a hidden directory — the norm for a
// global npm install (`~/.nvm/versions/node/...`, `~/.npm-global`) — 404s on its
// own bundled assets. Serving them relative to `root` scopes that policy to the
// requested name, and keeps the directory confinement `send` gives us.
export function sendAsset(res: Response, fileName: string, root: string = ASSETS_DIR): void {
  res.sendFile(fileName, { root });
}

function sendHtml(res: Response, fileName: string): void {
  if (isMobileLisa3dEnabled()) {
    res.setHeader('Content-Security-Policy', MOBILE_PWA_CSP
      .replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")
      .replace("connect-src 'self'", "connect-src 'self' blob:"));
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(readMobileLisa3dShell(ASSETS_DIR, fileName));
    return;
  }
  res.setHeader('Content-Security-Policy', MOBILE_PWA_CSP);
  sendAsset(res, fileName);
}

mobilePwaRouter.get('/', (_req: Request, res: Response) => {
  sendHtml(res, 'index.html');
});

mobilePwaRouter.get('/manifest.webmanifest', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  sendAsset(res, 'manifest.webmanifest');
});

mobilePwaRouter.get('/sw.js', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Service-Worker-Allowed', '/__codebuddy__/mobile/');
  if (isMobileLisa3dEnabled()) {
    res.setHeader('Cache-Control', 'no-store');
    res.send(withMobileLisa3dWorker(readFileSync(path.join(ASSETS_DIR, 'sw.js'), 'utf8')));
    return;
  }
  sendAsset(res, 'sw.js');
});

mobilePwaRouter.use('/lisa-3d', mobileLisa3dRouter);
mobilePwaRouter.get('/assets/index.html', (_req, res, next) => {
  if (isMobileLisa3dEnabled()) sendHtml(res, 'index.html');
  else next(); // Preserve the historical express.static response and headers.
});

mobilePwaRouter.use(
  '/assets',
  express.static(ASSETS_DIR, {
    index: false,
    fallthrough: false,
    dotfiles: 'deny',
  }),
);

/**
 * The album carries the couple's photos, so unlike the PWA shell it is NOT
 * public. This router is mounted BEFORE the global auth middleware (the shell
 * has to be reachable without a token), so the guard is enforced here: a valid
 * JWT or, on a server without authentication, a DIRECT loopback request — the
 * same standard `requireLocalAnonymousAccess` applies.
 */
export function requireAlbumAccess(req: Request, res: Response, next: NextFunction): void {
  const payload = readActiveMobileJwt(req);
  if (payload) {
    // Photos and conversations belong to the people who chat: a token made for
    // monitoring or for the fleet does not open them. No scopes = legacy `chat`.
    if ((payload.scopes ?? ['chat']).some((scope) => scope === 'chat' || scope === 'admin')) {
      next();
      return;
    }
    res.status(403).json({ error: 'Forbidden', message: 'Album access requires chat scope' });
    return;
  }
  // A supplied but invalid/revoked credential must not fall back to local access.
  if (isLocalWithoutToken(req)) {
    next();
    return;
  }
  res.status(401).json({ error: 'Unauthorized', message: 'Album access requires a token' });
}

function readRequestUserId(req: Request): string | undefined {
  const payload = readActiveMobileJwt(req);
  const sub = payload && typeof (payload as { sub?: unknown }).sub === 'string'
    ? (payload as { sub: string }).sub
    : undefined;
  const id = sub?.trim();
  return id || undefined;
}

const ALBUM_ID = /^[0-9a-f]{64}$/;

mobilePwaRouter.get('/album', requireAlbumAccess, async (_req: Request, res: Response) => {
  try {
    // Never a path: the response carries opaque ids and metadata only.
    res.json({ entries: await listAlbum() });
  } catch (error) {
    logger.warn('Mobile album listing failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.json({ entries: [] });
  }
});

mobilePwaRouter.get('/album/:id', requireAlbumAccess, async (req: Request, res: Response) => {
  const id = String(req.params.id ?? '');
  if (!ALBUM_ID.test(id)) {
    res.status(400).json({ error: 'Bad request', message: 'Invalid album id' });
    return;
  }
  const entry = await readAlbumEntry(id);
  if (!entry) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.setHeader('Content-Type', entry.mimeType);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(entry.bytes);
});

mobilePwaRouter.post('/album/:id/favorite', requireAlbumAccess, async (req: Request, res: Response) => {
  const id = String(req.params.id ?? '');
  if (!ALBUM_ID.test(id)) {
    res.status(400).json({ error: 'Bad request', message: 'Invalid album id' });
    return;
  }
  const favorite = (req.body as { favorite?: unknown } | undefined)?.favorite !== false;
  const { setSharedPhotoFavorite } = await import('../../companion/shared-photos.js');
  const updated = await setSharedPhotoFavorite(id, favorite);
  if (!updated) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ id, favorite: updated.favorite === true });
});

mobilePwaRouter.delete('/album/:id', requireAlbumAccess, async (req: Request, res: Response) => {
  const id = String(req.params.id ?? '');
  if (!ALBUM_ID.test(id)) {
    res.status(400).json({ error: 'Bad request', message: 'Invalid album id' });
    return;
  }
  const { deleteSharedPhoto } = await import('../../companion/shared-photos.js');
  const removed = await deleteSharedPhoto(id);
  if (!removed) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.json({ id, deleted: true });
});

mobilePwaRouter.get('/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'mobile-pwa',
    timestamp: Date.now(),
    endpoints: [
      '/__codebuddy__/mobile/',
      '/__codebuddy__/mobile/manifest.webmanifest',
      '/__codebuddy__/mobile/sw.js',
      '/__codebuddy__/mobile/status',
      '/__codebuddy__/mobile/forward',
      '/__codebuddy__/mobile/album',
      '/__codebuddy__/mobile/album/{id}',
      '/__codebuddy__/mobile/sessions',
      '/__codebuddy__/mobile/sessions/{id}',
      '/__codebuddy__/mobile/assets/{*path}',
    ],
  });
});

// Provider, fleet peers and mood are the owner's. Another user only learns which buttons to show.
mobilePwaRouter.get('/status', requireAlbumAccess, async (req: Request, res: Response) => {
  res.json(isHostOwner(mobilePrincipal(req) ?? {})
    ? await buildMobileStatus()
    : { telegramForward: false, mobilePush: isMobilePushEnabled() });
});

mobilePwaRouter.get('/sessions', requireResumeAccess, (req: Request, res: Response) => {
  void handleListResumeSessions(req, res);
});

mobilePwaRouter.get('/sessions/:id/presence', requireResumeAccess, (req: Request, res: Response) => {
  void handleGetSharedPresence(req, res);
});

mobilePwaRouter.get('/sessions/:id', requireResumeAccess, (req: Request, res: Response) => {
  void handleGetResumeSession(req, res);
});

mobilePwaRouter.post(
  '/sessions/:id/continue',
  express.json({ limit: '32kb' }),
  requireResumeAccess,
  (req: Request, res: Response) => {
    void handleContinueResumeSession(req, res);
  },
);

mobilePwaRouter.post(
  '/sessions/:id/grant',
  express.json({ limit: '4kb' }),
  requireResumeAccess,
  (req: Request, res: Response) => {
    void handleGrantResumeAccess(req, res);
  },
);

mobilePwaRouter.get('/history', requireAlbumAccess, (req: Request, res: Response) => {
  const userId = readRequestUserId(req);
  const before = typeof req.query.before === 'string' ? req.query.before : undefined;
  const limitRaw = Number(req.query.limit);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 50;
  res.json({ messages: readConversationLog(userId, { before, limit }) });
});

mobilePwaRouter.get('/link-preview', requireAlbumAccess, async (req: Request, res: Response) => {
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  const result = await fetchLinkPreview(url);
  if ('error' in result) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json(result);
});

mobilePwaRouter.post(
  '/forward',
  express.json({ limit: '16kb' }),
  requireAlbumAccess,
  async (req: Request, res: Response) => {
    const text =
      typeof (req.body as { text?: unknown } | undefined)?.text === 'string'
        ? (req.body as { text: string }).text
        : '';
    const result = await forwardMobileTextToTelegram(text);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  },
);

mobilePwaRouter.get('/push/vapid', requireAlbumAccess, (_req: Request, res: Response) => {
  if (!isMobilePushEnabled()) {
    res.status(404).json({ error: 'Push disabled' });
    return;
  }
  const keys = loadOrCreateVapidKeys();
  if (!keys) {
    res.status(404).json({ error: 'Push disabled' });
    return;
  }
  res.json({ publicKey: keys.publicKey });
});

mobilePwaRouter.post(
  '/push/subscribe',
  express.json({ limit: '8kb' }),
  requireAlbumAccess,
  async (req: Request, res: Response) => {
    if (!isMobilePushEnabled()) {
      res.status(404).json({ error: 'Push disabled' });
      return;
    }
    const body = req.body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
    const ok = await savePushSubscription(
      {
        endpoint: typeof body.endpoint === 'string' ? body.endpoint : '',
        keys: {
          p256dh: typeof body.keys?.p256dh === 'string' ? body.keys.p256dh : '',
          auth: typeof body.keys?.auth === 'string' ? body.keys.auth : '',
        },
      },
      readRequestUserId(req),
    );
    if (!ok) {
      res.status(400).json({ error: 'Invalid subscription' });
      return;
    }
    res.json({ ok: true });
  },
);

mobilePwaRouter.delete(
  '/push/subscribe',
  express.json({ limit: '8kb' }),
  requireAlbumAccess,
  (req: Request, res: Response) => {
    if (!isMobilePushEnabled()) {
      res.status(404).json({ error: 'Push disabled' });
      return;
    }
    const body = req.body as { endpoint?: unknown };
    const ok = deletePushSubscription(
      readRequestUserId(req),
      typeof body.endpoint === 'string' ? body.endpoint : '',
    );
    if (!ok) {
      res.status(400).json({ error: 'Invalid subscription' });
      return;
    }
    res.json({ ok: true });
  },
);

mobilePwaRouter.get('/pairing-qr', (_req: Request, res: Response) => {
  logger.debug('Mobile PWA: pairing-qr is a placeholder; JWT is entered on the device');
  res.json({
    type: 'mobile-pairing',
    version: '1.0',
    timestamp: Date.now(),
    placeholder: true,
  });
});

export function isMobilePwaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_MOBILE_PWA === 'true';
}

export { mobilePwaRouter };
export default mobilePwaRouter;
