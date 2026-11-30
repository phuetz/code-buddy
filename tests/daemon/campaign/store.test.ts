import fs from 'node:fs';
import path from 'node:path';
import { repoScratchRoot } from '../../helpers/tmp.js';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignStore, type Boundary } from '../../../src/daemon/campaign/store.js';
import { assertTransition, assertAcceptable, parseCampaign, digest, AttemptSchema } from '../../../src/daemon/campaign/schema.js';
import { fixture, proof } from './fixtures.js';
import { compileCrashWorker } from './compile-worker.js';

let root: string;
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  root = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'campaign-store-'));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function leased(now: () => number = () => 1000, actor?: string) {
  const store = new CampaignStore(root, { now, actor });
  store.admit(fixture(), 'admit');
  const receipt = store.acquire('lot', 0, 1000, 'claim');
  return { store, holder: receipt.holder!, token: receipt.token! };
}

// Only storage operations require flock; pure schema and opt-in checks still run everywhere.
describe('campaign coordinator', () => {
  it('has no filesystem effects with the opt-in absent', () => {
    vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', '');
    const absent = path.join(root, 'absent');
    expect(() => new CampaignStore(absent)).toThrow('CAMPAIGN_DISABLED');
    expect(fs.existsSync(absent)).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('reads an existing store without changing bytes, mtimes, identities or a torn tail', () => {
    const { store } = leased();
    fs.appendFileSync(path.join(root, 'events.jsonl'), '{partial');
    const before = fs.readdirSync(root).sort().map(name => [name, fs.readFileSync(path.join(root, name)), fs.statSync(path.join(root, name)).mtimeMs]);
    expect(new CampaignStore(root, { actor: 'observer' }).get()).toEqual(store.get());
    const after = fs.readdirSync(root).sort().map(name => [name, fs.readFileSync(path.join(root, name)), fs.statSync(path.join(root, name)).mtimeMs]);
    expect(after).toEqual(before);
    const absent = path.join(root, 'absent');
    expect(() => new CampaignStore(absent).get()).toThrow('CAMPAIGN_NOT_FOUND');
    expect(fs.existsSync(absent)).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('refuses stopped-state recovery under a live foreign lease and follows only legal edges', () => {
    const { store, holder, token } = leased();
    store.transition({ lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'stop', to: 'failed' });
    const other = new CampaignStore(root, { actor: 'other', now: () => 1000 });
    expect(() => other.recover('lot', 2, 'retry_wait', 1000, 'compete')).toThrow('CAMPAIGN_LEASE_HELD');
    expect(() => store.recover('lot', 2, 'queued', 1000, 'invalid')).toThrow('CAMPAIGN_INVALID_TRANSITION');
    expect(store.get()?.lots[0]).toMatchObject({ state: 'failed', version: 2 });
  });
  it.skipIf(process.platform === 'linux')('refuses unsupported kernel locking before creating storage', () => {
    const absent = path.join(root, 'unsupported');
    const store = new CampaignStore(absent);
    expect(() => store.admit(fixture(), 'admit')).toThrow('CAMPAIGN_FLOCK_REQUIRES_LINUX');
    expect(() => store.get()).toThrow('CAMPAIGN_FLOCK_REQUIRES_LINUX');
    expect(fs.existsSync(absent)).toBe(false);
  });
  it('binds immutable manifests and validates schemas', () => {
    const c = fixture();
    c.lots[0]!.manifest.mission = 'changed';
    expect(() => parseCampaign(c)).toThrow('CAMPAIGN_MANIFEST_MISMATCH');
    expect(() => parseCampaign({ ...fixture(), extra: true })).toThrow();
    expect(() => assertTransition('accepted', 'running')).toThrow('CAMPAIGN_INVALID_TRANSITION');
  });
  it.skipIf(process.platform !== 'linux')('rejects stale versions and stale tokens after another actor reclaims an expired lease', () => {
    let now = 1000;
    const { store, holder, token } = leased(() => now);
    const input = { lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'run', to: 'running' as const };
    store.transition(input);
    expect(() => store.transition({ ...input, operationId: 'different' })).toThrow('CAMPAIGN_VERSION_CONFLICT');
    now += 1001;
    const other = new CampaignStore(root, { now: () => now, actor: 'other' });
    const recovered = other.acquire('lot', 2, 1000, 'reclaim');
    expect(recovered.token).toBe(2);
    expect(recovered.holder).not.toBe(holder);
    expect(recovered.lot?.state).toBe('interrupted');
    expect(() => store.transition({ ...input, expectedVersion: 3, to: 'retry_wait', operationId: 'late-result', artifacts: [] })).toThrow('RUCHE_LEASE_REQUIRED');
    expect(() => store.transition({ ...input, expectedVersion: 3, to: 'retry_wait', operationId: 'late-renew' })).toThrow('RUCHE_LEASE_REQUIRED');
    other.transition({ ...input, expectedVersion: 3, holder: recovered.holder!, token: recovered.token!, to: 'retry_wait', operationId: 'retry' });
    const retryLease = other.acquire('lot', 4, 1000, 'retry-claim');
    expect(retryLease.lot?.state).toBe('leased');
    expect(retryLease.token).toBe(3);
    expect(() => other.transition({ ...input, expectedVersion: 5, holder: recovered.holder!, token: recovered.token!, to: 'running', operationId: 'old-attempt' })).toThrow('RUCHE_LEASE_REQUIRED');
    expect(other.get()?.lots[0]?.verdict).toBe('unknown');
  });
  it.skipIf(process.platform !== 'linux')('rejects expired leases even before reclamation and live competing claims', () => {
    let now = 1000;
    const { store, holder, token } = leased(() => now);
    expect(() => new CampaignStore(root, { now: () => now, actor: 'other' }).acquire('lot', 1, 1000, 'compete')).toThrow('CAMPAIGN_LEASE_HELD');
    now += 1000;
    expect(() => store.transition({ lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'expired', to: 'running' })).toThrow('RUCHE_LEASE_REQUIRED');
  });
  it.skipIf(process.platform !== 'linux')('replays identical receipts after lost ACK and rejects operation-id reuse with changed content', () => {
    const { store, holder, token } = leased();
    const input = { lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'run', to: 'running' as const };
    const first = store.transition(input);
    expect(new CampaignStore(root).transition(input)).toEqual(first);
    expect(() => store.transition({ ...input, to: 'failed' })).toThrow('CAMPAIGN_IDEMPOTENCY_CONFLICT');
    expect(fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8').trim().split('\n')).toHaveLength(3);
  });
  it.skipIf(process.platform !== 'linux').each(['failed', 'blocked', 'interrupted'] as const)('recovers %s after expiry with a new fenced lease, including cancellation', (state) => {
    let now = 1000;
    const { store, holder, token } = leased(() => now);
    store.transition({ lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'stop', to: state });
    now += 1000;
    const target = state === 'blocked' ? 'queued' as const : 'retry_wait' as const;
    const other = new CampaignStore(root, { now: () => now, actor: 'recovery' });
    const receipt = other.recover('lot', 2, target, 1000, 'recover');
    expect(receipt.token).toBe(2);
    expect(receipt.holder).not.toBe(holder);
    expect(receipt.lot).toMatchObject({ state: target, version: 3, verdict: 'unknown' });
    expect(other.recover('lot', 2, target, 1000, 'recover')).toEqual(receipt);
    expect(() => store.transition({ lotId: 'lot', expectedVersion: 3, holder, token, operationId: 'late', to: 'cancelled' })).toThrow('RUCHE_LEASE_REQUIRED');
    const resumed = other.acquire('lot', 3, 1000, 'restart');
    expect(resumed.lot?.state).toBe('leased');
    // A second failure followed by expiry must remain cancellable too.
    other.transition({ lotId: 'lot', expectedVersion: 4, holder: resumed.holder!, token: resumed.token!, operationId: 'stop-again', to: state });
    now += 1000;
    const cancelled = other.recover('lot', 5, 'cancelled', 1000, 'cancel');
    expect(cancelled.lot).toMatchObject({ state: 'cancelled', version: 6 });
    expect(cancelled.token).toBeGreaterThan(resumed.token!);
    expect(new CampaignStore(root, { now: () => now }).get()).toEqual(other.get());
  });
  it.skipIf(process.platform !== 'linux')('distinguishes infrastructure failure and missing quality verdict', () => {
    const { store, holder, token } = leased();
    store.transition({ lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'fail', to: 'failed', reason: 'spawn_failed' });
    expect(store.get()?.lots[0]).toMatchObject({ state: 'failed', verdict: 'unknown', reason: 'spawn_failed' });
  });
  it.skipIf(process.platform !== 'linux')('records a quality rejection separately and rejects contradictory execution/verdict data', () => {
    const { store, holder, token } = leased();
    const attempt = { ...proof('author', holder, token), termination: 'quality_rejection' as const, verdict: 'reject' as const };
    store.transition({ lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'reject', to: 'retry_wait', attempt });
    expect(store.get()?.lots[0]).toMatchObject({ state: 'retry_wait', verdict: 'reject' });
    expect(() => AttemptSchema.parse({ ...attempt, termination: 'infra_failure', verdict: 'pass' })).toThrow();
  });
  it('does not let an old positive review hide a later rejection, unknown result or missing second review', () => {
    const lot = fixture().lots[0]!;
    lot.attempts = [proof('author', 'holder', 1), proof('reviewer', 'holder', 1)];
    expect(() => assertAcceptable(lot)).not.toThrow();
    lot.attempts.push({ ...proof('reviewer', 'holder', 1), attemptId: 'later-review', verdict: 'unknown' });
    expect(() => assertAcceptable(lot)).toThrow('CAMPAIGN_REVIEW_REQUIRED');
    lot.attempts.pop();
    lot.manifest.reviewPolicy.requiredRoles.push('second_reviewer');
    expect(() => assertAcceptable(lot)).toThrow('CAMPAIGN_REVIEW_REQUIRED');
    lot.manifest.reviewPolicy.requiredRoles.pop();
    lot.attempts[1]!.identity.modelFamily = 'gpt';
    expect(() => assertAcceptable(lot)).toThrow('CAMPAIGN_REVIEW_REQUIRED');
  });
  it.skipIf(process.platform !== 'linux')('refuses acceptance without evidence and refuses terminal state injection at admission', () => {
    const { store, holder, token } = leased();
    store.transition({ lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'run', to: 'running' });
    store.transition({ lotId: 'lot', expectedVersion: 2, holder, token, operationId: 'review', to: 'awaiting_review' });
    expect(() => store.recover('lot', 3, 'accepted', 1000, 'accept')).toThrow('CAMPAIGN_REVIEW_REQUIRED');
    const fake = fixture(); fake.lots[0]!.state = 'accepted';
    expect(() => new CampaignStore(path.join(root, 'injected')).admit(fake, 'fake')).toThrow('CAMPAIGN_INVALID_ADMISSION');
  });
  it.skipIf(process.platform !== 'linux')('checks leases when recording attempts and publishing artifact descriptors', () => {
    const { store, holder, token } = leased();
    const input = { lotId: 'lot', expectedVersion: 1, holder, token, operationId: 'run', to: 'running' as const };
    expect(() => store.transition({ ...input, attempt: proof('author', holder, token + 1) })).toThrow('CAMPAIGN_ATTEMPT_LEASE_MISMATCH');
    expect(() => store.transition({ ...input, artifacts: proof('author', holder, token).artifacts })).toThrow('CAMPAIGN_ARTIFACT_ATTEMPT_REQUIRED');
  });
  it.skipIf(process.platform !== 'linux')('reconstructs a missing/corrupt snapshot and refuses corruption of a complete journal record', () => {
    const { store } = leased();
    const expected = store.get();
    fs.writeFileSync(path.join(root, 'snapshot.json'), '{');
    expect(new CampaignStore(root).get()).toEqual(expected);
    fs.unlinkSync(path.join(root, 'snapshot.json'));
    expect(new CampaignStore(root).get()).toEqual(expected);
    const file = path.join(root, 'events.jsonl');
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('Prove durable transitions', 'Broken durable transitions'));
    expect(() => new CampaignStore(root).get()).toThrow('CAMPAIGN_CORRUPT_JOURNAL');
  });
  it.skipIf(process.platform !== 'linux')('the kernel lock excludes another process and releases when the owner dies', () => {
    leased();
    const fd = fs.openSync(path.join(root, 'writer.lock'), 'r+');
    try {
      expect(spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status).toBe(0);
      expect(() => new CampaignStore(root).get()).toThrow('CAMPAIGN_LOCKED');
    } finally { fs.closeSync(fd); }
    expect(new CampaignStore(root).get()).not.toBeNull();
  });
});

describe.skipIf(process.platform !== 'linux')('100 SIGKILL restarts at transition boundaries (Linux kernel lock)', () => {
  it.skipIf(process.platform !== 'linux')('loses no lot and commits every operation/acceptance at most once; replay is identical', () => {
    const boundaries: Boundary[] = ['before_append', 'partial_append', 'after_append', 'after_sync', 'after_snapshot', 'before_ack'];
    const worker = compileCrashWorker(path.join(root, 'compiled'));
    const counts: Record<string, number> = {};
    for (let n = 0; n < 100; n++) {
      const directory = path.join(root, String(n));
      let now = 1000;
      let store = new CampaignStore(directory, { now: () => now });
      const kind = ['admit', 'acquire', 'running', 'awaiting_review', 'accepted', 'retry_wait', 'blocked', 'failed', 'cancelled', 'interrupted', 'recover-failed', 'recover-blocked', 'recover-interrupted'][Math.floor(n / 6) % 13]!;
      const boundary = boundaries[n % boundaries.length]!;
      let action: Record<string, unknown>;
      if (kind === 'admit') action = { kind, campaign: fixture(), operationId: 'target' };
      else {
        store.admit(fixture(), 'admit');
        if (kind === 'acquire') action = { kind, version: 0, operationId: 'target' };
        else {
          const lease = store.acquire('lot', 0, 3_600_000, 'acquire');
          const credentials = { lotId: 'lot', holder: lease.holder!, token: lease.token! };
          let version = 1;
          if (kind === 'awaiting_review' || kind === 'accepted') {
            store.transition({ ...credentials, expectedVersion: version++, operationId: 'run-author', to: 'running', attempt: proof('author', credentials.holder, credentials.token) });
          }
          if (kind === 'accepted') store.transition({ ...credentials, expectedVersion: version++, operationId: 'review-proof', to: 'awaiting_review', attempt: proof('reviewer', credentials.holder, credentials.token) });
          if (kind.startsWith('recover-')) {
            const state = kind.slice(8) as 'failed' | 'blocked' | 'interrupted';
            store.transition({ ...credentials, expectedVersion: version++, operationId: 'stop', to: state });
            now += 3_600_001;
            action = { kind: 'recover', version, to: state === 'blocked' ? 'queued' : 'retry_wait', operationId: 'target' };
          } else if (kind === 'accepted') action = { kind: 'recover', version, to: 'accepted', operationId: 'target' };
          else action = { kind: 'transition', input: { ...credentials, expectedVersion: version, operationId: 'target', to: kind } };
        }
      }
      action.now = now;
      const killed = spawnSync(process.execPath, [worker, directory, boundary, JSON.stringify(action)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CODEBUDDY_AUTONOMY_CAMPAIGN: 'true' }, timeout: 60_000,
      });
      expect(killed.error, `restart ${n}: ${kind}/${boundary}: ${killed.stderr}`).toBeUndefined();
      expect(killed.signal, `restart ${n}: ${kind}/${boundary}`).toBe('SIGKILL');
      const retry = () => {
        store = new CampaignStore(directory, { now: () => now });
        if (action.kind === 'admit') return store.admit(action.campaign, 'target');
        if (action.kind === 'recover') return store.recover('lot', action.version as number, action.to as 'queued' | 'retry_wait' | 'accepted', 1000, 'target');
        if (action.kind === 'acquire') return store.acquire('lot', 0, 3_600_000, 'target');
        return store.transition(action.input as Parameters<CampaignStore['transition']>[0]);
      };
      const receipt = retry();
      expect(retry()).toEqual(receipt);
      const recovered = store.get()!;
      expect(recovered.lots).toHaveLength(1);
      expect(recovered.lots[0]!.state).toBe(kind === 'admit' ? 'queued' : kind === 'acquire' ? 'leased' : kind.startsWith('recover-') ? action.to : kind);
      expect(recovered.lots[0]!.version).toBe(kind === 'admit' ? 0 : kind === 'acquire' ? 1 : action.kind === 'recover' ? (action.version as number) + 1 : (action.input as { expectedVersion: number }).expectedVersion + 1);
      const log = fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8');
      const events = log.trim().split('\n').map(line => JSON.parse(line));
      expect(events.filter(e => e.operationId === 'target')).toHaveLength(1);
      expect(events.filter(e => e.lot?.state === 'accepted')).toHaveLength(kind === 'accepted' ? 1 : 0);
      expect(digest(new CampaignStore(directory, { now: () => now }).get())).toBe(digest(recovered));
      expect(fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8')).toBe(log);
      if (['queued', 'awaiting_review', 'retry_wait'].includes(recovered.lots[0]!.state)) {
        const worker = new CampaignStore(directory, { now: () => now, actor: 'next-worker' });
        const claim = worker.acquire('lot', recovered.lots[0]!.version, 1000, 'next-worker');
        expect(claim.lot?.state).toBe('leased');
        expect(worker.get()?.lots[0]).toEqual(claim.lot);
        expect(retry()).toEqual(receipt);
      }
      counts[boundary] = (counts[boundary] ?? 0) + 1;
    }
    fs.writeFileSync(path.join(root, 'restart-proof.json'), `${JSON.stringify({
      restarts: 100, method: 'child process SIGKILL; fresh coordinator and identical operation retry',
      lostLots: 0, duplicateTransitions: 0, duplicateAcceptances: 0, identicalReplay: true, handoffToDistinctActor: true,
      scenarios: ['admission', 'queued->leased', 'leased->running', 'running->awaiting_review', 'awaiting_review->accepted', 'leased->retry_wait', 'leased->blocked', 'leased->failed', 'leased->cancelled', 'leased->interrupted', 'expired:failed->retry_wait', 'expired:blocked->queued', 'expired:interrupted->retry_wait'],
      boundaries: counts,
    }, null, 2)}\n`);
  }, 600_000);
});
