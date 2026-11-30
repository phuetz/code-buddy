/**
 * SQLite-backed delivery obligations. The rollback journal and OS locks
 * protect crash recovery and competing processes.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, toNamespacedPath } from 'node:path';

// This repository currently carries Node 20 types although its runtime floor is
// Node 22.23.4. Keep the small experimental node:sqlite boundary explicit.
interface SqlStatement {
  run(...args: Array<string | number | null>): { changes: number | bigint };
  all(...args: Array<string | number | null>): unknown[];
  get(...args: Array<string | number | null>): unknown;
}
interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
}
type SqliteConstructor = new (path: string) => SqlDatabase;

export type DeliveryState = 'pending' | 'sending' | 'retry' | 'sent' | 'blocked' | 'dead';
export interface DeliveryObligation {
  id: string;
  runId: string;
  target: string;
  messageIndex: number;
  payload: string;
  authorization: string;
  state: DeliveryState;
  attempts: number;
  nextAttempt: number;
  reason?: string | null;
  updatedAt?: number;
}
export type NewDeliveryObligation = Pick<DeliveryObligation, 'runId' | 'target' | 'messageIndex' | 'payload' | 'authorization'>;
export interface DurableDeliveryStoreLimits {
  maxItems?: number;
  maxBytes?: number;
}

/** Stable identity for one message in one execution, independent of retries. */
export function durableDeliveryId(runId: string, target: string, messageIndex: number): string {
  return createHash('sha256').update(JSON.stringify([runId, target, messageIndex])).digest('hex');
}

function createPrivateFile(path: string): void {
  // POSIX record locks are process-wide: closing an unrelated descriptor for
  // an existing lock file can release SQLite's active worker lock. Only open
  // this file when creating it; SQLite manages existing-file descriptors.
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      closeSync(fd);
    } catch (createError) {
      if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') throw createError;
    }
  }
  const info = lstatSync(path);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error(`Durable delivery file is not private: ${path}`);
  }
}

/**
 * Single registry, with a separate SQLite file used only as an OS-backed worker
 * lock. No obligation is stored in the lock file. A killed process releases the
 * SQLite lock without stale PID heuristics. This is a storage primitive only:
 * it does not grant authorization or send anything.
 */
export class DurableDeliveryStore {
  private readonly db: SqlDatabase;
  private readonly workerLock: SqlDatabase;
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private locked = false;

  constructor(directory: string, limits: DurableDeliveryStoreLimits = {}) {
    this.maxItems = Math.max(1, Math.min(10_000, Math.trunc(limits.maxItems ?? 10_000)));
    this.maxBytes = Math.max(1, Math.min(100_000_000, Math.trunc(limits.maxBytes ?? 100_000_000)));
    if (!Number.isFinite(this.maxItems) || !Number.isFinite(this.maxBytes)) throw new Error('Invalid registry limits');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dirInfo = lstatSync(directory);
    if (!dirInfo.isDirectory() || (process.platform !== 'win32' && (dirInfo.mode & 0o077) !== 0)) {
      throw new Error(`Durable delivery directory is not private: ${directory}`);
    }
    const dbPath = join(directory, 'obligations.sqlite');
    const lockPath = join(directory, 'worker-lock.sqlite');
    createPrivateFile(dbPath);
    createPrivateFile(lockPath);
    // Node cannot fsync directories on Windows. SQLite's Windows VFS owns disk
    // synchronization there (synchronous=EXTRA below). Keep POSIX directory sync
    // failures visible rather than acknowledging an unpersisted delivery.
    if (process.platform !== 'win32') {
      for (const dir of [directory, dirname(directory), dirname(dirname(directory))]) {
        const dirFd = openSync(dir, 'r');
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      }
    }
    const requireModule = createRequire(import.meta.url);
    const { DatabaseSync } = requireModule('node:sqlite') as { DatabaseSync: SqliteConstructor };
    this.db = new DatabaseSync(toNamespacedPath(dbPath));
    try {
      this.db.exec('PRAGMA busy_timeout=2500; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA;');
      const check = this.db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
      if (check?.integrity_check !== 'ok') throw new Error('Durable delivery registry failed integrity_check');
      this.db.exec(`CREATE TABLE IF NOT EXISTS obligations (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, target TEXT NOT NULL,
        message_index INTEGER NOT NULL CHECK(message_index >= 0),
        payload TEXT NOT NULL, authorization TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','sending','retry','sent','blocked','dead')),
        attempts INTEGER NOT NULL CHECK(attempts >= 0), next_attempt INTEGER NOT NULL
      ) STRICT`);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const columns = this.db.prepare('PRAGMA table_info(obligations)').all() as Array<{ name: string }>;
        if (!columns.some(column => column.name === 'reason')) this.db.exec('ALTER TABLE obligations ADD COLUMN reason TEXT');
        if (!columns.some(column => column.name === 'updated_at')) {
          this.db.exec('ALTER TABLE obligations ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
        }
        this.db.exec('COMMIT');
      } catch (error) {
        // SQLite can already have rolled back on IO/full errors. Preserve the
        // original diagnostic rather than replacing it with a rollback error.
        try { this.db.exec('ROLLBACK'); } catch { /* transaction already ended */ }
        throw error;
      }
      const lock = new DatabaseSync(toNamespacedPath(lockPath));
      try {
        lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA;');
      } catch (error) {
        lock.close();
        throw error;
      }
      this.workerLock = lock;
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Insert the whole fan-out atomically. Conflicting existing content fails closed. */
  accept(items: NewDeliveryObligation[]): string[] {
    for (const item of items) {
      if (typeof item.runId !== 'string' || !item.runId || typeof item.target !== 'string' || !item.target ||
          typeof item.authorization !== 'string' || !item.authorization || typeof item.payload !== 'string' ||
          !Number.isSafeInteger(item.messageIndex) || item.messageIndex < 0) {
        throw new Error('Invalid durable delivery obligation');
      }
    }
    const ids: string[] = [];
    const protectedIds = new Set(items.map(item => durableDeliveryId(item.runId, item.target, item.messageIndex)));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const usage = this.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(
        length(CAST(run_id AS BLOB)) + length(CAST(target AS BLOB)) + length(CAST(payload AS BLOB)) +
        length(CAST(authorization AS BLOB))), 0) AS bytes FROM obligations`).get() as { count: number; bytes: number };
      let count = usage.count;
      let bytes = usage.bytes;
      let retired: Array<{ id: string; bytes: number }> | undefined;
      let retiredIndex = 0;
      for (const item of items) {
        const id = durableDeliveryId(item.runId, item.target, item.messageIndex);
        const existing = this.db.prepare('SELECT payload, authorization FROM obligations WHERE id = ?').get(id) as
          { payload: string; authorization: string } | undefined;
        if (existing && (existing.payload !== item.payload || existing.authorization !== item.authorization)) {
          throw new Error(`Conflicting durable delivery identity ${id}`);
        }
        if (!existing) {
          count += 1;
          bytes += Buffer.byteLength(item.runId) + Buffer.byteLength(item.target) +
            Buffer.byteLength(item.payload) + Buffer.byteLength(item.authorization);
          while (count > this.maxItems || bytes > this.maxBytes) {
            if (!retired) {
              retired = (this.db.prepare(`SELECT id,
                length(CAST(run_id AS BLOB)) + length(CAST(target AS BLOB)) + length(CAST(payload AS BLOB)) +
                length(CAST(authorization AS BLOB)) AS bytes FROM obligations
                WHERE state IN ('sent', 'dead') ORDER BY updated_at, id`).all() as Array<{ id: string; bytes: number }>)
                .filter(row => !protectedIds.has(row.id));
            }
            const candidate = retired[retiredIndex++];
            if (!candidate) throw new Error('Durable delivery registry capacity exceeded');
            this.db.prepare('DELETE FROM obligations WHERE id = ?').run(candidate.id);
            count -= 1;
            bytes -= candidate.bytes;
          }
          this.db.prepare(`INSERT INTO obligations
            (id, run_id, target, message_index, payload, authorization, state, attempts, next_attempt)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0)`)
            .run(id, item.runId, item.target, item.messageIndex, item.payload, item.authorization);
        }
        ids.push(id);
      }
      this.db.exec('COMMIT');
      return ids;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction already ended */ }
      throw error;
    }
  }

  acquireWorker(): void {
    if (this.locked) throw new Error('Durable delivery worker already acquired');
    this.workerLock.exec('BEGIN IMMEDIATE');
    this.locked = true;
  }

  /** Only the current worker may replay sends interrupted after their claim. */
  recoverSending(): number {
    this.requireWorker();
    return Number(this.db.prepare("UPDATE obligations SET state = 'retry', next_attempt = 0, reason = 'Interrupted before acknowledgement', updated_at = ? WHERE state = 'sending'").run(Date.now()).changes);
  }

  /** Claims the next due obligation; `targetPrefix` restricts the claim to matching targets. */
  claim(now: number, targetPrefix?: string): DeliveryObligation | undefined {
    this.requireWorker();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = (targetPrefix === undefined
        ? this.db.prepare(`SELECT id FROM obligations WHERE state IN ('pending','retry')
          AND next_attempt <= ? ORDER BY next_attempt, id LIMIT 1`).get(now)
        : this.db.prepare(`SELECT id FROM obligations WHERE state IN ('pending','retry')
          AND next_attempt <= ? AND substr(target, 1, ?) = ? ORDER BY next_attempt, id LIMIT 1`)
          .get(now, targetPrefix.length, targetPrefix)) as { id: string } | undefined;
      if (!row) { this.db.exec('COMMIT'); return undefined; }
      this.db.prepare("UPDATE obligations SET state = 'sending', attempts = attempts + 1 WHERE id = ?").run(row.id);
      const result = this.get(row.id);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* transaction already ended */ }
      throw error;
    }
  }

  finish(id: string, state: 'retry' | 'sent' | 'blocked' | 'dead', nextAttempt = 0, reason?: string): void {
    this.requireWorker();
    const detail = reason ?? (state === 'blocked' || state === 'dead' ? 'Delivery failed' : null);
    const result = this.db.prepare("UPDATE obligations SET state = ?, next_attempt = ?, reason = ?, updated_at = ? WHERE id = ? AND state = 'sending'")
      .run(state, nextAttempt, detail, Date.now(), id);
    if (Number(result.changes) !== 1) throw new Error(`Delivery is not sending: ${id}`);
  }

  /** Release a claim cancelled before transport without consuming an attempt. */
  unclaim(id: string, nextAttempt: number): void {
    this.requireWorker();
    const result = this.db.prepare(`UPDATE obligations SET state = 'retry', next_attempt = ?, attempts = attempts - 1,
      reason = 'Delivery paused before transport', updated_at = ?
      WHERE id = ? AND state = 'sending' AND attempts > 0`).run(nextAttempt, Date.now(), id);
    if (Number(result.changes) !== 1) throw new Error(`Delivery is not sending: ${id}`);
  }

  get(id: string): DeliveryObligation | undefined {
    const row = this.db.prepare(`SELECT id, run_id AS runId, target, message_index AS messageIndex,
      payload, authorization, state, attempts, next_attempt AS nextAttempt, reason, updated_at AS updatedAt FROM obligations WHERE id = ?`).get(id);
    return row as DeliveryObligation | undefined;
  }

  close(): void {
    try {
      if (this.locked) this.workerLock.exec('ROLLBACK');
    } finally {
      this.locked = false;
      try { this.workerLock.close(); } finally { this.db.close(); }
    }
  }

  private requireWorker(): void {
    if (!this.locked) throw new Error('Durable delivery worker lock required');
  }
}
