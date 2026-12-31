import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, toNamespacedPath } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { logger } from '../utils/logger.js';

interface LockDatabase {
  exec(sql: string): void;
  close(): void;
}

const requireModule = createRequire(import.meta.url);
const warnings = new Map<string, number>();
type DatabaseConstructor = new (path: string) => LockDatabase;
let database: DatabaseConstructor;

function loadDatabase(): DatabaseConstructor {
  if (process.versions.bun) return requireModule('bun:sqlite').Database;
  // Node 22 emits this synchronously during require, before Ink can handle it.
  const emit = process.emitWarning;
  process.emitWarning = function (...args: unknown[]) {
    if (args[0] === 'SQLite is an experimental feature and might change at any time' &&
        args[1] === 'ExperimentalWarning') return;
    Reflect.apply(emit, process, args);
  };
  try {
    return requireModule('node:sqlite').DatabaseSync;
  } catch (cause) {
    throw new Error('Cron requires Node.js >=22.23.4 with node:sqlite enabled', { cause });
  } finally { process.emitWarning = emit; }
}

function shouldWarn(file: string): boolean {
  const now = Date.now();
  if ((warnings.get(file) ?? -Infinity) > now) return false;
  for (const [key, until] of warnings) if (until <= now) warnings.delete(key);
  warnings.set(file, now + 60_000);
  return true;
}

function checkLegacy(directory: string): void {
  if (!existsSync(directory) || (warnings.get(directory) ?? -Infinity) > Date.now()) return;
  try {
    for (const entry of readdirSync(directory)) {
      const pid = Number(/^(\d+)-[\da-f-]{36}$/i.exec(entry)?.[1]);
      if (!pid || pid === process.pid) continue;
      try { process.kill(pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') continue; }
      // A recycled PID is possible, so a marker can only be advisory.
      if (shouldWarn(directory)) logger.warn('Legacy cron lock may be active. Stop old daemons before upgrading.', { directory, pid });
      break;
    }
  } catch { /* a missing or unreadable legacy marker cannot decide admission */ }
}

function failure(path: string, cause: unknown, advice = ''): Error {
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Cannot acquire cron lock ${path}: ${reason}${advice}`, { cause });
}

/** Never unlink a sidecar: all contenders must lock the same inode. Closing
 * the handle (including process death) rolls back the empty transaction. */
export function tryCronLock(file: string, onRetry?: (error: Error) => void): (() => void) | undefined {
  const path = toNamespacedPath(file + '.lock.sqlite');
  checkLegacy(file + '.lock');
  let db: LockDatabase | undefined;
  try {
    database ??= loadDatabase();
    db = new database(path);
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE;');
    const lock = db;
    return () => lock.close();
  } catch (error) {
    db?.close();
    const { code, errcode, errno } = error as { code?: string; errcode?: number; errno?: number };
    const primary = (errcode ?? errno ?? 0) & 255;
    if ([11, 26].includes(primary) || code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
      throw failure(path, error, '. Stop all cron processes, then remove only this damaged lock (docs/cron-fiable.md).');
    }
    const contention = [5, 6].includes(primary) || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
    if (!contention) {
      if (![10, 14].includes(primary) &&
          !['SQLITE_IOERR', 'SQLITE_CANTOPEN', 'EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw failure(path, error);
      // SQLite also maps temporary Windows sharing violations to open/I/O errors.
      // Diagnose storage only after a failed attempt, never as proof of ownership.
      try {
        accessSync(dirname(path), constants.W_OK | constants.X_OK);
        const info = statSync(path, { throwIfNoEntry: false });
        if (info && !info.isFile()) throw new Error('Not a regular file');
        if (info) accessSync(path, constants.R_OK | constants.W_OK);
      } catch (cause) { throw failure(path, cause); }
    }
    const diagnostic = failure(path, error);
    onRetry?.(diagnostic);
    if (shouldWarn(path)) logger.warn('Cron lock busy, will retry', { lock: basename(path), reason: diagnostic.message });
    return undefined;
  }
}

export async function withCronLock(file: string, update: () => Promise<void>): Promise<void> {
  const until = performance.now() + 10_000;
  let last: Error | undefined;
  for (let delay = 50; ; delay = Math.min(delay * 2, 500)) {
    const release = tryCronLock(file, error => { last = error; });
    if (release) {
      try { return await update(); }
      finally { release(); }
    }
    const left = until - performance.now();
    if (left <= 0) throw new Error(`Timed out waiting for cron registry lock. ${last?.message}`, { cause: last?.cause });
    await sleep(Math.min(delay, left));
  }
}
