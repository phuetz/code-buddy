/**
 * Session Write Locks (Enterprise-grade)
 *
 * PID-based file locks with stale detection for session files.
 * Prevents concurrent writes to the same session from multiple processes.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger.js';

export interface LockInfo {
  pid: number;
  timestamp: number;
  hostname: string;
}

const LOCK_STALE_MS = 60_000; // 1 minute — consider lock stale after this
const EMPTY_LOCK_GRACE_MS = 1_000;
/** Sections are short reads and writes of one file: wait a little for another process. */
const LOCK_WAIT_MS = 3_000;
const LOCK_RETRY_MS = 25;

function lockContent(): string {
  const info: LockInfo = { pid: process.pid, timestamp: Date.now(), hostname: os.hostname() };
  return JSON.stringify(info);
}

function readLock(lockPath: string): string | null {
  try {
    return fs.readFileSync(lockPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function parseLock(raw: string): LockInfo | null {
  try {
    const info = JSON.parse(raw) as LockInfo | null;
    return Number.isSafeInteger(info?.pid) && info!.pid > 0 && Number.isFinite(info!.timestamp) ? info : null;
  } catch {
    return null;
  }
}

function lockAge(lockPath: string): number {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Create `target` with its whole content, or return false when it exists. A
 * hard link makes the finished file appear at once: another process never reads
 * a lock that is still empty.
 */
function publishExclusively(target: string, content: string): boolean {
  const draft = `${target}.${process.pid}.${randomBytes(6).toString('hex')}`;
  fs.writeFileSync(draft, content, { flag: 'wx' });
  try {
    fs.linkSync(draft, target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // File system without hard links.
    try {
      fs.writeFileSync(target, content, { flag: 'wx' });
      return true;
    } catch (fallbackError) {
      if ((fallbackError as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw fallbackError;
    }
  } finally {
    fs.unlinkSync(draft);
  }
}

/**
 * Remove a stale lock only if it is still the one that was examined. Two
 * processes can judge the same old lock stale: without this second lock, the
 * slower one would delete the new lock of the faster one.
 */
function removeUnchanged(lockPath: string, expected: string): boolean {
  const guard = `${lockPath}.takeover`;
  if (!publishExclusively(guard, lockContent())) {
    // Its owner died in the middle of a takeover: free it for the next attempt.
    if (lockAge(guard) > LOCK_STALE_MS) fs.rmSync(guard, { force: true });
    return false;
  }
  try {
    if (readLock(lockPath) !== expected) return false;
    fs.unlinkSync(lockPath);
    return true;
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

/**
 * Check if a process is still alive.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // Signal 0 = check existence
    return true;
  } catch (error) {
    // EPERM: it exists, under another account.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Session file lock manager.
 * Uses .lock files alongside session files with PID-based ownership.
 */
export class SessionLock {
  private lockPath: string;
  private acquired = false;
  private cleanupHandler: (() => void) | null = null;

  constructor(sessionFilePath: string) {
    this.lockPath = sessionFilePath + '.lock';
  }

  /**
   * Attempt to acquire the lock.
   * Returns true if acquired, false if another live process holds it.
   */
  acquire(): boolean {
    if (this.acquired) return true;

    try {
      fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
      // Second round: the stale lock seen in the first one was removed.
      for (let round = 0; round < 2; round++) {
        if (publishExclusively(this.lockPath, lockContent())) {
          this.hold();
          return true;
        }
        const raw = readLock(this.lockPath);
        if (raw === null) continue; // released meanwhile
        const info = parseLock(raw);
        // Same process already holds it
        if (info?.pid === process.pid) {
          this.acquired = true;
          return true;
        }
        if (!this.isStale(raw, info)) {
          logger.debug(`Session lock held by PID ${info?.pid ?? 'unknown'}`, { lockPath: this.lockPath });
          return false;
        }
        logger.debug(`Cleaning stale session lock from PID ${info?.pid ?? 'unknown'}`, { lockPath: this.lockPath });
        if (!removeUnchanged(this.lockPath, raw)) return false;
      }
    } catch (error) {
      logger.debug('Failed to acquire session lock', { error });
    }
    return false;
  }

  /** The holder is dead or too old, or the content is not a lock. */
  private isStale(raw: string, info: LockInfo | null): boolean {
    if (info) return !isProcessAlive(info.pid) || Date.now() - info.timestamp > LOCK_STALE_MS;
    // An empty file may be a lock being written where hard links do not exist.
    return raw !== '' || lockAge(this.lockPath) > EMPTY_LOCK_GRACE_MS;
  }

  private hold(): void {
    this.acquired = true;
    // Cleanup on process exit
    const cleanup = () => this.release();
    this.cleanupHandler = cleanup;
    process.once('exit', cleanup);
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  }

  /**
   * Release the lock.
   */
  release(): void {
    if (!this.acquired) return;

    try {
      if (fs.existsSync(this.lockPath)) {
        const raw = fs.readFileSync(this.lockPath, 'utf-8');
        const info: LockInfo = JSON.parse(raw);

        // Only delete if we own it
        if (info.pid === process.pid) {
          fs.unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Best effort
    }

    this.acquired = false;
    this.removeProcessCleanupHandlers();
  }

  private removeProcessCleanupHandlers(): void {
    if (!this.cleanupHandler) return;
    process.removeListener('exit', this.cleanupHandler);
    process.removeListener('SIGINT', this.cleanupHandler);
    process.removeListener('SIGTERM', this.cleanupHandler);
    this.cleanupHandler = null;
  }

  /**
   * Check if the lock is currently held (by any process).
   */
  isLocked(): boolean {
    if (!fs.existsSync(this.lockPath)) return false;

    try {
      const raw = fs.readFileSync(this.lockPath, 'utf-8');
      const info: LockInfo = JSON.parse(raw);
      return isProcessAlive(info.pid);
    } catch {
      return false;
    }
  }

  /**
   * Get info about the current lock holder.
   */
  getLockHolder(): LockInfo | null {
    if (!fs.existsSync(this.lockPath)) return null;

    try {
      const raw = fs.readFileSync(this.lockPath, 'utf-8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
}

/**
 * The file lock accepts a second holder with its own PID, so it does not
 * order sections of one process, and the first release unlinked the lock
 * file under the others. Each path gets one in-process queue here; the file
 * lock still guards against other processes. A section entered from inside a
 * running section on the same path (same async chain) re-enters it without
 * waiting; a continuation that outlives its section waits like any caller.
 */
interface HeldSection { key: string; active: boolean }
const heldSections = new AsyncLocalStorage<readonly HeldSection[]>();
const inProcessTails = new Map<string, Promise<void>>();

/**
 * Execute a function with a session lock held.
 * Sections on one path run one at a time in this process; when another process
 * holds the lock, this waits a few seconds, then throws.
 */
export async function withSessionLock<T>(
  sessionFilePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(sessionFilePath);
  const held = heldSections.getStore() ?? [];
  if (held.some((section) => section.key === key && section.active)) return fn();

  const previous = inProcessTails.get(key) ?? Promise.resolve();
  let endTurn!: () => void;
  const turn = new Promise<void>((resolve) => { endTurn = resolve; });
  const tail = previous.then(() => turn);
  inProcessTails.set(key, tail);
  await previous;
  const section: HeldSection = { key, active: true };
  try {
    const lock = new SessionLock(sessionFilePath);
    const deadline = Date.now() + LOCK_WAIT_MS;
    let acquired = lock.acquire();
    while (!acquired && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      acquired = lock.acquire();
    }
    if (!acquired) {
      const holder = lock.getLockHolder();
      throw new Error(
        `Session file is locked by PID ${holder?.pid ?? 'unknown'}. ` +
        `If this is stale, delete ${sessionFilePath}.lock`
      );
    }
    try {
      return await heldSections.run([...held, section], fn);
    } finally {
      lock.release();
    }
  } finally {
    section.active = false;
    endTurn();
    if (inProcessTails.get(key) === tail) inProcessTails.delete(key);
  }
}
