import { generateKeyPairSync } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { publicKeyId } from '../../../src/skills/skill-signing.js';
import { RucheAuthority } from '../../../src/fleet/ruche/authority.js';
import { RucheJournal, rucheEnabled, type RucheIdentity, type RucheTrust } from '../../../src/fleet/ruche/journal.js';

function identity(): RucheIdentity {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { id: publicKeyId(publicKey), publicKey, privateKey: pair.privateKey };
}
afterEach(() => vi.unstubAllEnvs());
it('preserves the upstream signed fencing contract through renew, release, expiry and journal reconstruction', () => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  vi.stubEnv('CODEBUDDY_RUCHE', 'true');
  let now = 1000;
  const worker = identity(), arbiter = identity();
  const trust = new Map<string, RucheTrust>([[worker.id, { publicKey: worker.publicKey, role: 'agent' }], [arbiter.id, { publicKey: arbiter.publicKey, role: 'arbitre' }]]);
  const agent = new RucheJournal(worker, trust, () => now);
  const journal = new RucheJournal(arbiter, trust, () => now);
  const authority = new RucheAuthority(journal, arbiter.id, () => now);
  authority.requestLease(agent.append('lease.request', { work: 'lot', ttlMs: 100 }));
  authority.renew(agent.append('lease.renew.request', { work: 'lot', token: 1, ttlMs: 200 }));
  expect(authority.assertLease('lot', worker.id, 1).expiresAt).toBe(1200);
  now = 1200;
  expect(() => authority.renew(agent.append('lease.renew.request', { work: 'lot', token: 1, ttlMs: 100 }))).toThrow('RUCHE_LEASE_REQUIRED');
  authority.requestLease(agent.append('lease.request', { work: 'lot', ttlMs: 100 }));
  expect(() => authority.assertLease('lot', worker.id, 1)).toThrow('RUCHE_LEASE_REQUIRED');
  authority.release(agent.append('lease.release.request', { work: 'lot', token: 2 }));
  expect(authority.status('lot')).toBeNull();
  const replica = new RucheJournal(arbiter, trust, () => now);
  for (const event of journal.events()) replica.ingest(event);
  const restored = new RucheAuthority(replica, arbiter.id, () => now);
  restored.requestLease(agent.append('lease.request', { work: 'lot', ttlMs: 100 }));
  expect(restored.status('lot')?.token).toBe(3);
});
it('rejects tampered events, wrong-role grants and replayed signed events', () => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  vi.stubEnv('CODEBUDDY_RUCHE', 'true');
  const actor = identity();
  const trust = new Map<string, RucheTrust>([[actor.id, { publicKey: actor.publicKey, role: 'agent' }]]);
  const writer = new RucheJournal(actor, trust);
  const reader = new RucheJournal(actor, trust);
  const event = writer.append('lease.request', { work: 'lot', ttlMs: 100 });
  expect(() => reader.ingest({ ...event, payload: { work: 'other', ttlMs: 100 } })).toThrow('RUCHE_HASH_MISMATCH');
  reader.ingest(event);
  expect(() => reader.ingest(event)).toThrow('RUCHE_REPLAY_OR_FORK');
  expect(() => writer.append('lease.grant', { work: 'lot', holder: actor.id, token: 1, requestHash: event.hash, expiresAt: Date.now() + 100 })).toThrow('RUCHE_WRONG_ROLE');
});

it('does not enable the Ruche network surface through the campaign flag', () => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  vi.stubEnv('CODEBUDDY_RUCHE', '');
  expect(rucheEnabled()).toBe(false);
  const actor = identity();
  const trust = new Map<string, RucheTrust>([[actor.id, { publicKey: actor.publicKey, role: 'agent' }]]);
  expect(() => new RucheJournal(actor, trust).append('message', { text: 'off' })).toThrow('RUCHE_DISABLED');
});
