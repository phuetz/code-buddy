import type { Request, Response, NextFunction } from 'express';
import { isLocalOperatorRequest } from './auth.js';

/** Monitoring mutations are only available to the direct local operator. */
export function requireDirectLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isLocalOperatorRequest(req)) {
    res.status(403).json({ error: 'Forbidden', message: 'Direct loopback access required' });
    return;
  }
  next();
}
