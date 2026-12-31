import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';

export interface RecordedFileState {
  path: string;
  exists: boolean;
  /** SHA-256 hex digest of raw bytes when exists === true, '' otherwise. */
  hash: string;
  size: number;
  /** POSIX permission bits (stat.mode & 0o7777), 0 when exists === false. */
  mode: number;
  updatedAt: string;
}

export type ConflictReason =
  | 'modified_externally'
  | 'mode_modified_externally'
  | 'deleted_externally'
  | 'created_externally';

export interface RestoreConflict {
  path: string;
  relativePath: string;
  reason: ConflictReason;
  expectedHash?: string;
  actualHash?: string;
  expectedMode?: number;
  actualMode?: number;
}

interface AgentWritesLedgerDocument {
  version: 1;
  entries: Record<string, RecordedFileState>;
}

type AgentWriteListener = (filePath: string, state: RecordedFileState) => void;

const listeners = new Set<AgentWriteListener>();

export function onAgentFileRecorded(listener: AgentWriteListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function describeConflictReason(reason: ConflictReason): string {
  switch (reason) {
    case 'modified_externally':
      return 'modified externally since agent action';
    case 'mode_modified_externally':
      return 'permissions modified externally since agent action';
    case 'deleted_externally':
      return 'deleted externally since agent action';
    case 'created_externally':
      return 'created externally since agent action';
  }
}

export function hashBytesSha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function getAgentWritesLedgerPath(): string {
  return getCodeBuddyProfilePath('checkpoints', 'agent-writes.json');
}

function isLedgerDocument(value: unknown): value is AgentWritesLedgerDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    (value as { version?: unknown }).version === 1 &&
    'entries' in value &&
    typeof (value as { entries?: unknown }).entries === 'object' &&
    (value as { entries?: unknown }).entries !== null
  );
}

export function canonicalFileKeys(filePath: string): string[] {
  const resolved = path.resolve(filePath);
  const keys = new Set<string>([resolved]);
  try {
    if (fs.existsSync(resolved)) {
      keys.add(fs.realpathSync(resolved));
    } else {
      const parent = path.dirname(resolved);
      if (fs.existsSync(parent)) {
        keys.add(path.join(fs.realpathSync(parent), path.basename(resolved)));
      }
    }
  } catch {
    // Keep resolved path when realpath is unavailable.
  }
  return [...keys];
}

export function captureFileStateSync(filePath: string): RecordedFileState {
  const resolved = path.resolve(filePath);
  const updatedAt = new Date().toISOString();
  try {
    if (fs.existsSync(resolved)) {
      const stat = fs.statSync(resolved);
      if (stat.isFile()) {
        const bytes = fs.readFileSync(resolved);
        return {
          path: resolved,
          exists: true,
          hash: hashBytesSha256(bytes),
          size: bytes.length,
          mode: stat.mode & 0o7777,
          updatedAt,
        };
      }
    }
  } catch {
    // Fall through to non-existent snapshot when file vanished or is unreadable.
  }
  return {
    path: resolved,
    exists: false,
    hash: '',
    size: 0,
    mode: 0,
    updatedAt,
  };
}

function readLedgerEntries(): Record<string, RecordedFileState> {
  const ledgerPath = getAgentWritesLedgerPath();
  if (!fs.existsSync(ledgerPath)) {
    return {};
  }
  const doc = readJsonAtomicSync<AgentWritesLedgerDocument>(
    ledgerPath,
    { version: 1, entries: {} },
    { isValid: isLedgerDocument },
  );
  return { ...doc.entries };
}

function writeLedgerEntries(entries: Record<string, RecordedFileState>): void {
  const ledgerPath = getAgentWritesLedgerPath();
  writeJsonAtomicSync<AgentWritesLedgerDocument>(ledgerPath, {
    version: 1,
    entries,
  });
}

/**
 * Record the post-action file state produced by an agent tool or restore operation.
 * Best-effort: never throws into tool execution when running under mocked filesystems.
 */
export function recordAgentFileModification(filePath: string): RecordedFileState | null {
  try {
    const resolved = path.resolve(filePath);
    // Skip synthetic virtual paths in mocked VFS tests whose parent directory does not exist.
    if (!fs.existsSync(path.dirname(resolved))) {
      return null;
    }
    const state = captureFileStateSync(resolved);
    for (const listener of listeners) {
      try {
        listener(resolved, state);
      } catch {
        // Ignore listener errors.
      }
    }
    const entries = readLedgerEntries();
    for (const key of canonicalFileKeys(resolved)) {
      entries[key] = { ...state, path: key };
    }
    writeLedgerEntries(entries);
    return state;
  } catch {
    return null;
  }
}

export function getRecordedAgentFileState(filePath: string): RecordedFileState | undefined {
  try {
    const entries = readLedgerEntries();
    for (const key of canonicalFileKeys(filePath)) {
      const found = entries[key];
      if (found) return found;
    }
  } catch {
    // Fallback to undefined on unreadable ledger.
  }
  return undefined;
}

type FileFingerprint = Pick<RecordedFileState, 'exists' | 'hash' | 'size'> & { mode?: number };

/** An identical target needs no write. In particular its bytes may belong to a third party. */
export function assessFileRestore(params: {
  fullPath: string;
  relativePath: string;
  expected?: RecordedFileState;
  actual: FileFingerprint;
  target: FileFingerprint;
}): 'unchanged' | 'restore' | RestoreConflict {
  const { fullPath, relativePath, expected, actual, target } = params;
  if (!actual.exists && !target.exists) return 'unchanged';
  if (
    actual.exists && target.exists &&
    actual.hash === target.hash && actual.size === target.size &&
    (process.platform === 'win32' || target.mode === undefined || actual.mode === target.mode)
  ) {
    return 'unchanged';
  }
  if (!expected) return 'restore';

  if (expected.exists && !actual.exists) {
    return {
      path: fullPath,
      relativePath,
      reason: 'deleted_externally',
      expectedHash: expected.hash,
      expectedMode: expected.mode & 0o7777,
    };
  }

  if (!expected.exists && actual.exists) {
    return {
      path: fullPath,
      relativePath,
      reason: 'created_externally',
      actualHash: actual.hash,
      actualMode: actual.mode,
    };
  }

  if (expected.exists && actual.exists) {
    if (actual.hash !== expected.hash || actual.size !== expected.size) {
      return {
        path: fullPath,
        relativePath,
        reason: 'modified_externally',
        expectedHash: expected.hash,
        actualHash: actual.hash,
        expectedMode: expected.mode & 0o7777,
        actualMode: actual.mode,
      };
    }

    if (
      process.platform !== 'win32' &&
      actual.mode !== undefined && actual.mode !== expected.mode
    ) {
      return {
        path: fullPath,
        relativePath,
        reason: 'mode_modified_externally',
        expectedHash: expected.hash,
        actualHash: actual.hash,
        expectedMode: expected.mode & 0o7777,
        actualMode: actual.mode,
      };
    }
  }

  return 'restore';
}
