import type { Request, Response, NextFunction } from 'express';
import { isDirectLoopbackRequest } from './auth.js';

/** Monitoring mutations are only available to the direct local operator. */
export function requireDirectLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isDirectLoopbackRequest(req.socket.remoteAddress, req.headers)) {
    res.status(403).json({ error: 'Forbidden', message: 'Direct loopback access required' });
    return;
  }
  next();
}
