import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';

const ASSET_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lisa-3d');
const PUBLIC_FILES = new Set(['bootstrap.js', 'viewer.bundle.js', 'styles.css', 'lisa-mobile.glb', 'LICENSES.txt', 'lisa-mobile.json']);

export function isMobileLisa3dEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_MOBILE_LISA_3D === 'true';
}

export function withMobileLisa3d(html: string): string {
  return html.replace('</head>', '<link rel="stylesheet" href="/__codebuddy__/mobile/lisa-3d/styles.css">\n</head>')
    .replace('</body>', '<script src="/__codebuddy__/mobile/lisa-3d/bootstrap.js" defer></script>\n</body>');
}

/** Keep opt-in shells and models out of the legacy cache-only service worker.
 * Changing the server flag must never replay a cached enabled shell offline.
 */
export function withMobileLisa3dWorker(worker: string): string {
  return worker.replace("'codebuddy-mobile-v14'", "'codebuddy-mobile-v14-lisa-3d-1'")
    .replace("'/__codebuddy__/mobile/',", '')
    .replace("'/__codebuddy__/mobile/assets/index.html',", '')
    .replace("self.addEventListener('fetch', (event) => {", `self.addEventListener('fetch', (event) => {
  const mobilePath = new URL(event.request.url).pathname;
  if (event.request.mode === 'navigate' || mobilePath.includes('/lisa-3d/') ||
      mobilePath === '/__codebuddy__/mobile/assets/index.html') {
    event.respondWith(fetch(event.request).catch(() => new Response('Hors ligne', { status: 503 })));
    return;
  }`);
}

export const mobileLisa3dRouter = Router();
mobileLisa3dRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isMobileLisa3dEnabled()) { res.sendStatus(404); return; }
  next();
});
mobileLisa3dRouter.get('/:file', (req, res) => {
  if (!PUBLIC_FILES.has(req.params.file)) { res.sendStatus(404); return; }
  if (req.params.file.endsWith('.glb')) res.type('model/gltf-binary');
  if (req.params.file === 'viewer.bundle.js') {
    const encoding = req.acceptsEncodings('br', 'gzip', 'identity');
    res.vary('Accept-Encoding');
    if (encoding === 'br' || encoding === 'gzip') {
      res.type('application/javascript');
      res.setHeader('Content-Encoding', encoding);
      res.sendFile(req.params.file + (encoding === 'br' ? '.br' : '.gz'), { root: ASSET_ROOT, dotfiles: 'deny' });
      return;
    }
  }
  res.sendFile(req.params.file, { root: ASSET_ROOT, dotfiles: 'deny' });
});

export function readMobileLisa3dShell(root: string, fileName: string): string {
  return withMobileLisa3d(readFileSync(path.join(root, fileName), 'utf8'));
}
