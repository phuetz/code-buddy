import type { Request } from 'express';
import { verifyToken } from '../auth/jwt.js';
import { isDeviceAccessTokenActive } from '../auth/device-token.js';

/** Use the effective server secret; standalone routers may supply JWT_SECRET. */
export function readActiveMobileJwt(req: Request) {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const secret = req.app?.get('jwtSecret') ?? process.env.JWT_SECRET ?? '';
  if (!token || !secret) return null;
  const payload = verifyToken(token, secret);
  return payload && isDeviceAccessTokenActive(payload) ? payload : null;
}
