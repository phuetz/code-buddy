/**
 * Access to resources kept in the server's memory (workflows, ACP sessions,
 * canvas): scope per kind of request, owner, and a bounded number of entries.
 */
import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { ApiScope } from '../types.js';
import { requireScope } from './auth.js';

/**
 * Reading and changing need different scopes; `admin` has both. `checks` lists
 * the POST paths that change nothing.
 */
export function requireReadOrWriteScope(read: ApiScope[], write: ApiScope[], checks: string[] = []) {
  const canRead = requireScope(...read);
  const canWrite = requireScope(...write);
  return (req: Request, res: Response, next: NextFunction) =>
    (req.method === 'GET' || req.method === 'HEAD'
      || (req.method === 'POST' && checks.includes(req.path)) ? canRead : canWrite)(req, res, next);
}

/** Identity to record on what the caller creates; undefined without authentication. */
export function resourceOwner(req: Request): string | undefined {
  if (req.auth?.userId) return `user:${req.auth.userId}`;
  return req.auth?.keyId ? `key:${req.auth.keyId}` : undefined;
}

/** The owner and an admin may use it. A router mounted without authentication has no owners. */
export function canUseResource(req: Request, owner: string | undefined): boolean {
  if (!req.auth || req.auth.scopes.includes('admin')) return true;
  return owner !== undefined && owner === resourceOwner(req);
}

/** The user who owns this host, when the operator named one. */
export function configuredOwner(): string | undefined {
  return process.env.CODEBUDDY_OWNER_USER_ID?.trim() || undefined;
}

/**
 * What the host learned (memories, lessons) belongs to its owner
 * (`CODEBUDDY_OWNER_USER_ID`) and to admins. Undefined for them; for any other
 * user, the name of a store of their own.
 */
export function privateStoreId(req: Request): string | undefined {
  const owner = configuredOwner();
  if (canUseResource(req, owner ? `user:${owner}` : undefined)) return undefined;
  const digest = createHash('sha256').update(resourceOwner(req) ?? 'unidentified').digest('hex');
  return `http-user-${digest.slice(0, 32)}`;
}

/**
 * Whether this signed-in user is the owner of the host. Without
 * `CODEBUDDY_OWNER_USER_ID`, every valid token is the owner's (single-user
 * installation, docs/mobile-pwa.md).
 */
export function isHostOwner(user: { userId?: string; scopes?: readonly string[]; identity?: string }): boolean {
  const owner = configuredOwner();
  return !owner || user.userId === owner || user.identity === 'owner' || Boolean(user.scopes?.includes('admin'));
}

/** Drop the oldest entries beyond `max`. */
export function boundEntries<K, V>(map: Map<K, V>, max: number): void {
  for (const key of map.keys()) {
    if (map.size <= max) return;
    map.delete(key);
  }
}
