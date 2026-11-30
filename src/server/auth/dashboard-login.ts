import { randomBytes, timingSafeEqual } from 'crypto';
import type { Application, Request } from 'express';
import { isDirectLoopbackRequest } from '../middleware/auth.js';

const COOKIE = 'cb_dashboard_session';
const LIFE_MS = 30 * 60 * 1000;

/** Local, process-local dashboard access, enabled only by the operator. */
export function createDashboardLogin(app: Application, port: () => number) {
  let ticket: string | undefined = randomBytes(32).toString('hex');
  const ticketExpiry = Date.now() + 5 * 60 * 1000;
  const sessions = new Map<string, number>();
  const local = (req: Request) => isDirectLoopbackRequest(req.socket.remoteAddress, req.headers)
    && req.headers.host === `127.0.0.1:${port()}`;
  const origin = (req: Request) => req.headers.origin === `${req.secure ? 'https' : 'http'}://127.0.0.1:${port()}`;
  const equal = (a: string, b: string) => {
    const x = Buffer.from(a); const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };

  app.get('/__codebuddy__/dashboard-login', (req, res) => {
    if (!local(req)) return res.sendStatus(403);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    return res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>Dashboard login</title></head><body><p id="status">Connecting…</p><script>
const token = new URLSearchParams(location.hash.slice(1)).get('token');
history.replaceState(null, '', location.pathname);
if (token) fetch(location.pathname, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({token})}).then(r => { if (!r.ok) throw Error(); location.replace('/__codebuddy__/dashboard/'); }).catch(() => { document.getElementById('status').textContent='Login failed or link expired.'; });
else document.getElementById('status').textContent='Login link missing.';
</script></body></html>`);
  });
  app.post('/__codebuddy__/dashboard-login', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!local(req) || !origin(req)) return res.sendStatus(403);
    const candidate = req.body?.token;
    if (typeof candidate !== 'string' || !ticket || Date.now() > ticketExpiry || !equal(ticket, candidate)) return res.sendStatus(401);
    ticket = undefined;
    const session = randomBytes(32).toString('hex');
    sessions.set(session, Date.now() + LIFE_MS);
    res.cookie(COOKIE, session, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: LIFE_MS });
    return res.sendStatus(204);
  });
  return {
    link: () => ticket,
    authenticate(req: Request): boolean {
      if (!local(req)) return false;
      const raw = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(`${COOKIE}=`));
      const value = raw?.slice(COOKIE.length + 1);
      if (!value) return false;
      const expiry = sessions.get(value);
      if (!expiry || expiry <= Date.now()) { sessions.delete(value); return false; }
      if ((req.headers.origin || !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) && !origin(req)) return false;
      return true;
    },
  };
}
