import { closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, toNamespacedPath } from 'node:path';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { getCodeBuddyProfilePath } from '../utils/codebuddy-home.js';
import type { NodeInfo, NodePairingRequest } from './index.js';

const STORE_VERSION = 1;
const LOCK_WAIT_MS = 5000;

export interface NodeState {
  nodes: Map<string, NodeInfo>;
  pendingPairings: Map<string, NodePairingRequest>;
}

interface StoredNode extends Omit<NodeInfo, 'pairedAt' | 'lastSeen'> {
  pairedAt: string;
  lastSeen: string;
}

interface StoredPairing extends Omit<NodePairingRequest, 'expiresAt'> {
  expiresAt: string;
}

interface StoredState {
  version: number;
  nodes: StoredNode[];
  pendingPairings: StoredPairing[];
}

// Match the small SQLite interface used here while TypeScript targets Node 20 types.
type StoreLock = { exec(sql: string): void; close(): void };

/** Stores pairing state between CLI processes. Transport presence is process-local. */
export class NodeStore {
  constructor(private readonly file = getCodeBuddyProfilePath('nodes.json')) {}

  read(): NodeState {
    const stored = readJsonAtomicSync<StoredState | undefined>(this.file, undefined);
    const nodes = new Map<string, NodeInfo>();
    const pendingPairings = new Map<string, NodePairingRequest>();
    if (stored?.version !== STORE_VERSION) return { nodes, pendingPairings };
    for (const entry of Array.isArray(stored.nodes) ? stored.nodes : []) {
      if (!entry || typeof entry.id !== 'string' || typeof entry.name !== 'string' || !Array.isArray(entry.capabilities)) continue;
      const pairedAt = new Date(entry.pairedAt);
      const lastSeen = new Date(entry.lastSeen);
      if (Number.isNaN(+pairedAt) || Number.isNaN(+lastSeen)) continue;
      nodes.set(entry.id, { ...entry, pairedAt, lastSeen, status: 'offline' });
    }
    for (const entry of Array.isArray(stored.pendingPairings) ? stored.pendingPairings : []) {
      if (!entry || typeof entry.code !== 'string' || typeof entry.name !== 'string' || !Array.isArray(entry.capabilities)) continue;
      const expiresAt = new Date(entry.expiresAt);
      if (Number.isNaN(+expiresAt)) continue;
      pendingPairings.set(entry.code, { ...entry, expiresAt });
    }
    return { nodes, pendingPairings };
  }

  update<T>(mutate: (state: NodeState) => T): { state: NodeState; result: T } {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const lockPath = `${this.file}.lock`;
    if (statSync(lockPath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Node store unavailable (legacy nodes.json.lock directory)');
    }
    try {
      closeSync(openSync(lockPath, 'ax', 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // SQLite releases its write lock when its owner exits, including a crash.
    // Older versions that use mkdir for this same pathname fail closed.
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (file: string) => StoreLock };
    const lock = new DatabaseSync(toNamespacedPath(lockPath));
    try {
      lock.exec(`PRAGMA busy_timeout=${LOCK_WAIT_MS}; BEGIN IMMEDIATE;`);
      const state = this.read();
      const result = mutate(state);
      writeJsonAtomicSync(this.file, {
        version: STORE_VERSION,
        nodes: [...state.nodes.values()],
        pendingPairings: [...state.pendingPairings.values()],
      }, { mode: 0o600 });
      return { state, result };
    } finally {
      lock.close();
    }
  }
}
