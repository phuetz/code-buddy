import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { z } from 'zod';
import { writeJsonAtomicSync } from '../../utils/atomic-write.js';
import { publicKeyId } from '../../skills/skill-signing.js';
import { RucheAuthority } from '../../fleet/ruche/authority.js';
import { RucheJournal, type RucheEvent, type RucheIdentity, type RucheTrust } from '../../fleet/ruche/journal.js';
import { assertOutsideHistoricalTrees } from './historical-paths.js';
import {
  assertCampaignEnabled, assertTransition, assertAcceptable, digest, parseCampaign,
  AttemptSchema, ArtifactSchema, type Campaign, type Lot, type CampaignState, type Attempt, type Artifact,
} from './schema.js';

export type Boundary = 'before_append' | 'partial_append' | 'after_append' | 'after_sync' | 'after_snapshot' | 'before_ack';
interface Options { now?: () => number; actor?: string; boundary?: (point: Boundary) => void }
interface Receipt { operationId: string; requestHash: string; lot: Lot | null; holder: string | null; token: number | null }
interface Entry {
  v: 1; seq: number; prevHash: string; hash: string; at: number;
  operationId: string; requestHash: string; expectedVersion: number | null;
  holder: string | null; token: number | null;
  releaseHash?: string;
  campaign?: Campaign; lot?: Lot; ruche: RucheEvent[];
}
const keySchema = z.object({ publicKey: z.string(), privateKey: z.string() }).strict();
const keysSchema = z.object({ arbiter: keySchema, actors: z.record(keySchema) }).strict();
type Keys = z.infer<typeof keysSchema>;
interface Context {
  campaign: Campaign | null; entries: Entry[]; receipts: Map<string, Receipt>;
  journal: RucheJournal; agent: RucheJournal; authority: RucheAuthority;
}

function keys(): z.infer<typeof keySchema> {
  const p = generateKeyPairSync('ed25519');
  return { publicKey: p.publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey: p.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
}
function identity(pair: z.infer<typeof keySchema>): RucheIdentity {
  return { ...pair, id: publicKeyId(pair.publicKey) };
}
function regular(file: string): void {
  if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) throw new Error('CAMPAIGN_UNSAFE_FILE');
}
function syncDirectory(root: string): void {
  const fd = fs.openSync(root, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Single-host coordinator. flock belongs to the inherited open file description:
 * the kernel releases it even after SIGKILL, without a stale-PID/time heuristic.
 * An unavailable flock is an explicit failure (no unsafe locking fallback).
 */
export class CampaignStore {
  private readonly now: () => number;
  private readonly actor: string;
  constructor(readonly root: string, private readonly options: Options = {}) {
    assertCampaignEnabled();
    this.now = options.now ?? Date.now;
    this.actor = options.actor ?? 'coordinator';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(this.actor)) throw new Error('CAMPAIGN_INVALID_ACTOR');
  }

  /** Reject historical roots and descendants before mkdir, key generation or locks.
   * Canonical ancestors also cover a --dir reached through a symlink alias.
   */
  private assertStorePath(): void {
    assertOutsideHistoricalTrees(this.root, 'CAMPAIGN_STORE_OVER_SOURCE');
  }

  private locked<T>(fn: (c: Context) => T, readOnly = false): T {
    assertCampaignEnabled();
    if (process.platform !== 'linux') throw new Error('CAMPAIGN_FLOCK_REQUIRES_LINUX');
    this.assertStorePath();
    if (readOnly && !fs.existsSync(path.join(this.root, 'events.jsonl'))) throw new Error('CAMPAIGN_NOT_FOUND');
    if (!readOnly) fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.root).isSymbolicLink()) throw new Error('CAMPAIGN_UNSAFE_DIRECTORY');
    const lock = path.join(this.root, 'writer.lock');
    regular(lock);
    const fd = fs.openSync(lock, (readOnly ? fs.constants.O_RDONLY : fs.constants.O_CREAT | fs.constants.O_RDWR) | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const acquired = spawnSync('flock', [readOnly ? '--shared' : '--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
      if (acquired.error) throw new Error('CAMPAIGN_FLOCK_UNAVAILABLE', { cause: acquired.error });
      if (acquired.status !== 0) throw new Error('CAMPAIGN_LOCKED');
      return fn(this.load(readOnly));
    } finally { fs.closeSync(fd); }
  }

  private load(readOnly: boolean): Context {
    const file = path.join(this.root, 'identities.json');
    regular(file);
    if (readOnly && !fs.existsSync(file)) throw new Error('CAMPAIGN_IDENTITIES_MISSING');
    const pair: Keys = fs.existsSync(file) ? keysSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) : { arbiter: keys(), actors: {} };
    if (!Object.hasOwn(pair.actors, this.actor)) {
      pair.actors[this.actor] = keys();
      if (!readOnly) writeJsonAtomicSync(file, pair);
    }
    const arbiter = identity(pair.arbiter);
    const local = identity(pair.actors[this.actor]!);
    const trust = new Map<string, RucheTrust>([[arbiter.id, { publicKey: arbiter.publicKey, role: 'arbitre' }]]);
    for (const k of Object.values(pair.actors)) trust.set(publicKeyId(k.publicKey), { publicKey: k.publicKey, role: 'agent' });
    const journal = new RucheJournal(arbiter, trust, this.now, assertCampaignEnabled);
    const agent = new RucheJournal(local, trust, this.now, assertCampaignEnabled);
    const entries = this.readEntries(readOnly);
    let campaign: Campaign | null = null;
    const receipts = new Map<string, Receipt>();
    for (const e of entries) {
      for (const r of e.ruche) {
        // A handoff validates against the grant before its final release. Both
        // facts belong to this same durable record, including after lost ACK.
        if (r.hash === e.releaseHash) continue;
        journal.ingest(r);
        if (r.agentId === local.id) agent.ingest(r);
      }
      if (e.campaign) {
        if (campaign || e.expectedVersion !== null) throw new Error('CAMPAIGN_INVALID_ADMISSION');
        campaign = parseCampaign(e.campaign);
      } else {
        if (!campaign || !e.lot) throw new Error('CAMPAIGN_INVALID_EVENT');
        const index = campaign.lots.findIndex(l => l.manifest.lotId === e.lot!.manifest.lotId);
        const old = campaign.lots[index];
        if (!old || old.version !== e.expectedVersion || e.lot.version !== old.version + 1
          || digest(e.lot.manifest) !== old.manifestHash || e.lot.manifestHash !== old.manifestHash) throw new Error('CAMPAIGN_VERSION_CONFLICT');
        assertTransition(old.state, e.lot.state);
        // Validate the lease at the persisted transition's time, not at replay time.
        new RucheAuthority(journal, arbiter.id, () => e.at).assertLease(old.manifest.lotId, e.holder!, e.token!);
        if (e.lot.state === 'accepted') assertAcceptable(e.lot);
        campaign.lots[index] = e.lot;
        campaign = parseCampaign(campaign);
      }
      if (e.releaseHash) {
        const release = e.ruche.find(r => r.hash === e.releaseHash);
        if (!e.lot || !release || release.type !== 'lease.release'
          || release.payload.work !== e.lot.manifest.lotId
          || release.payload.holder !== e.holder || release.payload.token !== e.token) throw new Error('CAMPAIGN_INVALID_RELEASE');
        journal.ingest(release);
      }
      if (receipts.has(e.operationId)) throw new Error('CAMPAIGN_DUPLICATE_EVENT');
      receipts.set(e.operationId, { operationId: e.operationId, requestHash: e.requestHash, lot: e.lot ?? null, holder: e.holder, token: e.token });
    }
    // The cache has no authority. Always replay the log, including after a lost ACK.
    if (campaign && !readOnly) writeJsonAtomicSync(path.join(this.root, 'snapshot.json'), campaign);
    return { campaign, entries, receipts, journal, agent, authority: new RucheAuthority(journal, arbiter.id, this.now) };
  }

  private readEntries(readOnly: boolean): Entry[] {
    const file = path.join(this.root, 'events.jsonl');
    regular(file);
    if (!fs.existsSync(file)) return [];
    const raw = fs.readFileSync(file);
    const end = raw.lastIndexOf(10) + 1;
    // Only an unterminated final record can be torn. Corruption of a complete
    // record stops recovery; silently skipping it would invent a different past.
    if (end !== raw.length && !readOnly) {
      const fd = fs.openSync(file, 'r+');
      try { fs.ftruncateSync(fd, end); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    const entries: Entry[] = [];
    for (const line of raw.subarray(0, end).toString('utf8').split('\n').filter(Boolean)) {
      const event = JSON.parse(line) as Entry;
      const { hash, ...body } = event;
      if (event.v !== 1 || event.seq !== entries.length + 1 || event.prevHash !== (entries.at(-1)?.hash ?? '0'.repeat(64))
        || digest(body) !== hash || !Array.isArray(event.ruche)) throw new Error('CAMPAIGN_CORRUPT_JOURNAL');
      entries.push(event);
    }
    // A complete record may survive a kill before its original fsync. Make a
    // replayed receipt durable before allowing the retry to receive its ACK.
    if (!readOnly) {
      const fd = fs.openSync(file, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return entries;
  }

  private existing(c: Context, operationId: string, requestHash: string): Receipt | undefined {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(operationId)) throw new Error('CAMPAIGN_INVALID_OPERATION');
    const receipt = c.receipts.get(operationId);
    if (receipt && receipt.requestHash !== requestHash) throw new Error('CAMPAIGN_IDEMPOTENCY_CONFLICT');
    return receipt;
  }

  private commit(c: Context, input: Omit<Entry, 'v' | 'seq' | 'prevHash' | 'hash' | 'at' | 'ruche'>): Receipt {
    const seen = new Set(c.entries.flatMap(e => e.ruche.map(r => r.hash)));
    const at = this.now();
    if (input.lot) {
      c.authority.assertLease(input.lot.manifest.lotId, input.holder!, input.token!);
      if (['queued', 'awaiting_review', 'retry_wait'].includes(input.lot.state)) {
        const release = c.authority.release(c.agent.append('lease.release.request', { work: input.lot.manifest.lotId, token: input.token }));
        input = { ...input, releaseHash: release.hash };
      }
    }
    const body = { ...input, v: 1 as const, seq: c.entries.length + 1, prevHash: c.entries.at(-1)?.hash ?? '0'.repeat(64), at, ruche: c.journal.events().filter(r => !seen.has(r.hash)) };
    const event: Entry = { ...body, hash: digest(body) };
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
    this.options.boundary?.('before_append');
    const file = path.join(this.root, 'events.jsonl');
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const middle = Math.floor(bytes.length / 2);
      for (const [start, end] of [[0, middle], [middle, bytes.length]]) {
        let offset = start!;
        while (offset < end!) offset += fs.writeSync(fd, bytes, offset, end! - offset);
        if (start === 0) this.options.boundary?.('partial_append');
      }
      this.options.boundary?.('after_append');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    syncDirectory(this.root);
    this.options.boundary?.('after_sync');
    const next = input.campaign ?? c.campaign!;
    if (input.lot) next.lots[next.lots.findIndex(l => l.manifest.lotId === input.lot!.manifest.lotId)] = input.lot;
    writeJsonAtomicSync(path.join(this.root, 'snapshot.json'), next);
    this.options.boundary?.('after_snapshot');
    this.options.boundary?.('before_ack');
    return { operationId: input.operationId, requestHash: input.requestHash, lot: input.lot ?? null, holder: input.holder, token: input.token };
  }

  admit(value: unknown, operationId: string): void {
    const campaign = parseCampaign(value);
    if (campaign.legacy) {
      assertOutsideHistoricalTrees(this.root, 'CAMPAIGN_STORE_OVER_SOURCE', [campaign.legacy.sourceRoot]);
    }
    this.locked(c => {
      const requestHash = digest({ kind: 'admit', campaign });
      if (this.existing(c, operationId, requestHash)) return;
      if (c.campaign) throw new Error('CAMPAIGN_ALREADY_EXISTS');
      if (campaign.manifest.mode === 'native' && campaign.lots.some(l => l.version !== 0 || l.state !== 'queued' || l.attempts.length || l.artifacts.length || l.verdict !== 'unknown')) throw new Error('CAMPAIGN_INVALID_ADMISSION');
      if (campaign.manifest.mode === 'historical-observation' && campaign.lots.some(l => l.state === 'accepted')) throw new Error('CAMPAIGN_UNVERIFIED_HISTORY');
      this.commit(c, { operationId, requestHash, expectedVersion: null, holder: null, token: null, campaign });
    });
  }

  get(): Campaign | null { return this.locked(c => c.campaign, true); }

  /** No dispatch: this only creates a signed lease and persists a state transition. */
  acquire(lotId: string, expectedVersion: number, ttlMs: number, operationId: string): Receipt {
    return this.locked(c => {
      const requestHash = digest({ kind: 'acquire', actor: this.actor, lotId, expectedVersion, ttlMs });
      const old = this.existing(c, operationId, requestHash);
      if (old) return old;
      const lot = this.lot(c, lotId, expectedVersion);
      const nextState = ['running', 'leased'].includes(lot.state) ? 'interrupted' : 'leased';
      assertTransition(lot.state, nextState);
      const current = c.authority.status(lotId);
      if (current && current.holder === c.agent.signerId && nextState === 'leased') {
        // A new attempt/review gets a new fencing token even on the same actor.
        // Release and grant live in the same durable campaign journal record.
        c.authority.release(c.agent.append('lease.release.request', { work: lotId, token: current.token }));
      }
      const grant = c.authority.requestLease(c.agent.append('lease.request', { work: lotId, ttlMs }));
      if (grant.type !== 'lease.grant') throw new Error('CAMPAIGN_LEASE_HELD');
      const holder = c.agent.signerId;
      const token = grant.payload.token as number;
      c.authority.assertLease(lotId, holder, token);
      const next: Lot = { ...lot, state: nextState, version: lot.version + 1, verdict: 'unknown', reason: nextState === 'interrupted' ? 'lease_expired' : null };
      return this.commit(c, { operationId, requestHash, expectedVersion, holder, token, lot: next });
    });
  }

  /** Coordinator decisions on waiting/stopped states. A fresh Ruche grant and the legal
   * state change are one durable record; old credentials can never resume work.
   * Waiting lots need no worker lease and never pass through leased here.
   */
  recover(lotId: string, expectedVersion: number, to: 'queued' | 'retry_wait' | 'blocked' | 'failed' | 'cancelled' | 'accepted', ttlMs: number, operationId: string): Receipt {
    return this.locked(c => {
      const requestHash = digest({ kind: 'recover', actor: this.actor, lotId, expectedVersion, to, ttlMs });
      const previous = this.existing(c, operationId, requestHash);
      if (previous) return previous;
      const lot = this.lot(c, lotId, expectedVersion);
      if (!['queued', 'awaiting_review', 'retry_wait', 'failed', 'blocked', 'interrupted'].includes(lot.state)) throw new Error('CAMPAIGN_NOT_STOPPED');
      assertTransition(lot.state, to);
      const current = c.authority.status(lotId);
      if (current?.holder === c.agent.signerId) {
        c.authority.release(c.agent.append('lease.release.request', { work: lotId, token: current.token }));
      }
      const grant = c.authority.requestLease(c.agent.append('lease.request', { work: lotId, ttlMs }));
      if (grant.type !== 'lease.grant') throw new Error('CAMPAIGN_LEASE_HELD');
      const holder = c.agent.signerId;
      const token = grant.payload.token as number;
      const next: Lot = { ...lot, state: to, version: lot.version + 1, verdict: 'unknown', reason: 'coordinator_recovery' };
      if (to === 'accepted') { assertAcceptable(next); next.verdict = 'pass'; }
      return this.commit(c, { operationId, requestHash, expectedVersion, holder, token, lot: next });
    });
  }

  private lot(c: Context, lotId: string, expectedVersion: number): Lot {
    if (c.campaign?.manifest.mode !== 'native') throw new Error('CAMPAIGN_OBSERVATION_ONLY');
    const lot = c.campaign.lots.find(l => l.manifest.lotId === lotId);
    if (!lot) throw new Error('CAMPAIGN_LOT_NOT_FOUND');
    if (lot.version !== expectedVersion) throw new Error('CAMPAIGN_VERSION_CONFLICT');
    return lot;
  }

  transition(input: { lotId: string; expectedVersion: number; holder: string; token: number; operationId: string; to: CampaignState; reason?: string; attempt?: Attempt; artifacts?: Artifact[] }): Receipt {
    return this.locked(c => {
      const requestHash = digest({ kind: 'transition', ...input });
      const previous = this.existing(c, input.operationId, requestHash);
      if (previous) return previous;
      const lot = this.lot(c, input.lotId, input.expectedVersion);
      c.authority.assertLease(input.lotId, input.holder, input.token);
      assertTransition(lot.state, input.to);
      if (input.to === 'leased') throw new Error('CAMPAIGN_USE_ACQUIRE');
      const next: Lot = { ...lot, version: lot.version + 1, state: input.to, reason: input.reason ?? null, verdict: 'unknown', attempts: [...lot.attempts], artifacts: [...lot.artifacts] };
      if (input.attempt) {
        const attempt = AttemptSchema.parse(input.attempt);
        if (attempt.lease?.holder !== input.holder || attempt.lease.token !== input.token) throw new Error('CAMPAIGN_ATTEMPT_LEASE_MISMATCH');
        const index = next.attempts.findIndex(a => a.attemptId === attempt.attemptId);
        if (index >= 0) {
          const old = next.attempts[index]!;
          if (old.endedAt !== null || old.role !== attempt.role || digest(old.identity) !== digest(attempt.identity)
            || digest(old.sourceRevision) !== digest(attempt.sourceRevision) || old.deadlineAt !== attempt.deadlineAt
            || digest(old.lease) !== digest(attempt.lease) || old.parentAttemptId !== attempt.parentAttemptId
            || old.startedAt !== attempt.startedAt || old.sessionId !== attempt.sessionId) throw new Error('CAMPAIGN_IMMUTABLE_ATTEMPT');
          next.attempts[index] = attempt;
        } else {
          if (next.attempts.length >= lot.manifest.budgets.maxAttempts) throw new Error('CAMPAIGN_ATTEMPT_BUDGET');
          next.attempts.push(attempt);
        }
        if (attempt.verdict === 'reject') next.verdict = 'reject';
      }
      for (const value of input.artifacts ?? []) {
        const artifact = ArtifactSchema.parse(value);
        if (!input.attempt || artifact.attemptId !== input.attempt.attemptId) throw new Error('CAMPAIGN_ARTIFACT_ATTEMPT_REQUIRED');
        if (next.artifacts.some(a => a.id === artifact.id)) throw new Error('CAMPAIGN_DUPLICATE_ARTIFACT');
        next.artifacts.push(artifact);
      }
      if (input.to === 'accepted') { assertAcceptable(next); next.verdict = 'pass'; }
      return this.commit(c, { operationId: input.operationId, requestHash, expectedVersion: input.expectedVersion, holder: input.holder, token: input.token, lot: next });
    });
  }
}
