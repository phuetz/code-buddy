/**
 * Peer chat-session disk-backed store (Fleet V1.2-saga / Phase d.22).
 *
 * Persists `peer.chat-session.*` state across restarts. Mirror of the
 * lockfile + atomic-rename pattern used by `saga-store.ts`, but with a
 * schema dedicated to multi-turn conversations (no DispatchPlan, no
 * lanes — just systemPrompt + alternating user/assistant messages).
 *
 * Storage layout:
 *
 *   ~/.codebuddy/peer-sessions/
 *     <sessionId>.json    — one file per session
 *     <sessionId>.lock    — PID-based lock (reuses session-lock.ts)
 *
 * Cross-restart contract:
 *   - On boot, `peer-session-bridge` calls `loadAll()` and replays
 *     sessions younger than the configured idle TTL into its in-memory
 *     map. Older sessions are purged via `purgeExpired()`.
 *   - During the lifetime, `save()` is called after every successful
 *     `peer.chat-session.continue` (so the disk reflects the model's
 *     view of the conversation). `delete()` is called on
 *     `peer.chat-session.end`.
 *
 * Single-process by design: two `buddy server` processes sharing the
 * same `~/.codebuddy/peer-sessions/` is not supported (matches
 * `peer.chat-session.*` in-memory semantics — one peer = one process).
 *
 * @module fleet/peer-session-store
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { ALL_TOOL_GROUPS } from '../security/tool-policy/types.js';
import { FLEET_DISPATCH_PROFILES } from './dispatch-profile.js';
import { withSessionLock } from '../persistence/session-lock.js';
import { logger } from '../utils/logger.js';
import { readJsonAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import { getCodeBuddyHome } from '../utils/codebuddy-home.js';
import { normalizeGoalState, type GoalState } from '../goals/goal-state.js';
import type {
  FleetDispatchProfile,
  FleetHermesToolsetDescriptor,
  FleetDispatchToolDecision,
  FleetDispatchToolPolicy,
} from './dispatch-profile.js';

export interface PersistedChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface PersistedChatSession {
  sessionId: string;
  /** Authenticated owner. Absent on records written before ownership existed. */
  ownerKey?: string;
  /** Public correlation id. Not accepted as a resume key. */
  activityId?: string;
  systemPrompt: string;
  /** Exact backend pinned for this session. Absent in legacy records. */
  provider?: string;
  model?: string;
  dispatchProfile?: FleetDispatchProfile;
  toolPolicy?: FleetDispatchToolPolicy;
  toolDecisions?: FleetDispatchToolDecision[];
  toolset?: FleetHermesToolsetDescriptor;
  /** User/assistant turns (system prompt is held separately). */
  messages: PersistedChatMessage[];
  /** Standing goal attached via `peer.chat-session.goal` (Hermes gateway parity). */
  goal?: GoalState;
  createdAt: number;
  lastUsedAt: number;
}

const profile = z.enum(FLEET_DISPATCH_PROFILES);
const toolGroups = new Set<string>(ALL_TOOL_GROUPS);
const group = z.string().refine(value => toolGroups.has(value));
const action = z.enum(['allow', 'deny', 'confirm']);
const policy = z.object({
  profile, policyProfile: z.enum(['minimal', 'coding', 'messaging', 'full']),
  defaultAction: action, allowGroups: group.array(), confirmGroups: group.array(),
  denyGroups: group.array(), summary: z.string(),
});
const decision = z.object({
  tool: z.string(), groups: group.array(), action, reason: z.string(),
  source: z.enum(['profile', 'global', 'agent', 'provider', 'session', 'override', 'default']),
  matchedGroup: group.optional(),
});
const sessionSchema = z.object({
  sessionId: z.string().min(1), systemPrompt: z.string(),
  createdAt: z.number().finite(), lastUsedAt: z.number().finite(),
  messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string() })),
  ownerKey: z.string().optional(), activityId: z.string().optional(),
  model: z.string().optional(), provider: z.string().optional(),
  dispatchProfile: profile.optional(), toolPolicy: policy.optional(),
  toolDecisions: decision.array().optional(),
  toolset: policy.extend({
    toolsetId: z.string(), label: z.string(), intent: z.string(), systemPrompt: z.string(),
    allowedTools: z.string().array(), confirmTools: z.string().array(), deniedTools: z.string().array(),
    decisions: decision.array(),
  }).optional(),
  // Older goal records are upgraded by the same normalizer during hydration.
  goal: z.unknown().refine(value => normalizeGoalState(value) !== null).optional(),
});

function sessionIdForEntry(name: string): string | undefined {
  return /^(.+)\.json(?:\.bak|\.tmp(?:\..*)?)?$/.exec(name)?.[1];
}

export interface PeerSessionStoreConfig {
  /** Override the default `~/.codebuddy/peer-sessions/` directory. */
  storeDir?: string;
}

/**
 * Disk-backed registry for `peer.chat-session.*` state. Pattern copied
 * from `SagaStore` — the storage discipline is identical, only the
 * record schema differs.
 */
export class PeerSessionStore {
  private readonly dir: string;

  constructor(config: PeerSessionStoreConfig = {}) {
    this.dir = config.storeDir ?? this.defaultDir();
    this.ensureDir();
  }

  /** Persist a session record atomically. Replaces any existing file. */
  async save(session: PersistedChatSession, isLive: () => boolean = () => true): Promise<void> {
    const file = this.fileFor(session.sessionId);
    await withSessionLock(file, async () => {
      if (isLive()) await this.writeUnlocked(session);
    });
  }

  /** Read a session by id. Returns null if absent or unreadable. */
  async load(sessionId: string): Promise<PersistedChatSession | null> {
    const file = this.fileFor(sessionId);
    try {
      return await readJsonAtomic<PersistedChatSession | null>(file, null, {
        withRecoveryLock: recover => withSessionLock(file, recover),
        mode: 0o600,
        isValid: (value): value is PersistedChatSession => {
          const result = sessionSchema.safeParse(value);
          return result.success && result.data.sessionId === sessionId;
        },
      });
    } catch (err) {
      logger.warn?.('[peer-session-store] failed to read session', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Read every session on disk. Skips files that fail to parse so a
   * single corrupt entry doesn't break boot. Returned in arbitrary
   * order — callers that care should sort by `lastUsedAt`.
   */
  async loadAll(): Promise<PersistedChatSession[]> {
    let files: string[];
    try {
      files = await fs.promises.readdir(this.dir);
    } catch (err) {
      logger.warn?.('[peer-session-store] failed to read store directory', {
        dir: this.dir,
        err: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
    const records: PersistedChatSession[] = [];
    for (const id of new Set(files.map(sessionIdForEntry))) {
      if (!id) continue;
      const r = await this.load(id);
      if (r) records.push(r);
    }
    return records;
  }

  /**
   * Remove a session file (and its lockfile). Returns false when the
   * primary and all recovery files were absent.
   */
  async delete(sessionId: string): Promise<boolean> {
    const file = this.fileFor(sessionId);
    try {
      return await withSessionLock(file, async () => {
        // Remove recovery sources first. A completed end or TTL purge must
        // never resurrect an older snapshot on the next boot.
        let removed = false;
        for (const name of await fs.promises.readdir(this.dir)) {
          if (name !== path.basename(file) && sessionIdForEntry(name) === sessionId) {
            await fs.promises.unlink(path.join(this.dir, name));
            removed = true;
          }
        }
        if (!fs.existsSync(file)) return removed;
        await fs.promises.unlink(file);
        return true;
      });
    } catch (err) {
      logger.warn?.('[peer-session-store] failed to unlink session', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * Drop sessions whose `lastUsedAt` is older than `now - idleMs`.
   * Returns the ids that were removed. Boot handles expiry during its single
   * hydration pass.
   */
  async purgeExpired(now: number, idleMs: number): Promise<string[]> {
    const all = await this.loadAll();
    const dropped: string[] = [];
    for (const s of all) {
      if (now - s.lastUsedAt > idleMs) {
        const ok = await this.delete(s.sessionId);
        if (ok) dropped.push(s.sessionId);
      }
    }
    return dropped;
  }

  // ─────────── Internals ───────────

  private defaultDir(): string {
    const fallbackHome = process.env.HOME || process.env.USERPROFILE;
    return path.join(getCodeBuddyHome(process.env, { fallbackHome, legacyAlias: false }), 'peer-sessions');
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true });
    }
  }

  private fileFor(sessionId: string): string {
    return path.join(this.dir, `${sessionId}.json`);
  }

  private async writeUnlocked(record: PersistedChatSession): Promise<void> {
    const file = this.fileFor(record.sessionId);
    await writeJsonAtomic(file, record, { mode: 0o600 });
  }
}

let cachedStore: PeerSessionStore | null = null;

/** Process-wide store. Created on first access. */
export function getPeerSessionStore(): PeerSessionStore {
  if (!cachedStore) cachedStore = new PeerSessionStore();
  return cachedStore;
}

/**
 * Test-only — drop the singleton + replace it with a store rooted at
 * the given directory. Lets unit tests isolate disk effects to a tmpdir
 * without touching the real `~/.codebuddy/`.
 */
export function _setPeerSessionStoreForTests(store: PeerSessionStore | null): void {
  cachedStore = store;
}

/** Test-only — drop the singleton entirely. */
export function resetPeerSessionStore(): void {
  cachedStore = null;
}
