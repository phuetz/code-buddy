/**
 * Extra token check for monitoring mutations that are mounted before
 * the global auth middleware. When auth is off, loopback remains enough.
 */
import type { NextFunction, Request, Response } from 'express';
import { hasScope, validateApiKey } from '../auth/api-keys.js';
import { verifyToken } from '../auth/jwt.js';
import { API_ERRORS, type ApiScope } from '../types.js';
import { extractToken } from './auth.js';

/** Scope required to reset metrics or run GC while authentication is on. */
export const MONITORING_MUTATION_SCOPE = 'admin' as const satisfies ApiScope;

export function requireMonitoringMutationAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.app?.get('authEnabled') !== true) {
    next();
    return;
  }

  const token = extractToken(req);
  if (!token) {
    res.status(401).json(API_ERRORS.UNAUTHORIZED);
    return;
  }

  const scope = MONITORING_MUTATION_SCOPE;
  if (token.startsWith('cb_sk_')) {
    const apiKey = validateApiKey(token);
    if (!apiKey) {
      res.status(401).json({
        ...API_ERRORS.UNAUTHORIZED,
        message: 'Invalid or expired API key',
      });
      return;
    }
    if (!hasScope(apiKey, scope)) {
      res.status(403).json({
        ...API_ERRORS.FORBIDDEN,
        message: `Required scope(s): ${scope}`,
      });
      return;
    }
    next();
    return;
  }

  const secret = req.app.get('jwtSecret');
  const payload = verifyToken(token, typeof secret === 'string' ? secret : '');
  if (!payload) {
    res.status(401).json({
      ...API_ERRORS.UNAUTHORIZED,
      message: 'Invalid or expired token',
    });
    return;
  }
  const scopes = payload.scopes && payload.scopes.length > 0 ? payload.scopes : ['chat'];
  if (!scopes.includes(scope)) {
    res.status(403).json({
      ...API_ERRORS.FORBIDDEN,
      message: `Required scope(s): ${scope}`,
    });
    return;
  }
  next();
}
