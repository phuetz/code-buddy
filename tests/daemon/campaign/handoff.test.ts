import fs from 'node:fs';
import path from 'node:path';
import { repoScratchRoot } from '../../helpers/tmp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignStore } from '../../../src/daemon/campaign/store.js';
import { fixture, proof } from './fixtures.js';

let root: string;
let now: number;
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  root = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'campaign-handoff-'));
  now = 1000;
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function start() {
  const store = new CampaignStore(root, { now: () => now, actor: 'author-sol' });
  store.admit(fixture(), 'admit');
  const lease = store.acquire('lot', 0, 3_600_000, 'claim');
  return { store, credentials: { lotId: 'lot', holder: lease.holder!, token: lease.token! } };
}
function nextActor(version: number, oldToken: number) {
  const reviewer = new CampaignStore(root, { now: () => now, actor: 'reviewer-grok' });
  const lease = reviewer.acquire('lot', version, 1000, 'next');
  expect(lease.lot).toMatchObject({ state: 'leased', version: version + 1 });
  expect(lease.token).toBe(oldToken + 1);
  expect(new CampaignStore(root, { now: () => now }).get()?.lots[0]).toEqual(lease.lot);
}

// CampaignStore uses the Linux flock kernel lock; Windows/macOS are refused by design.
describe.skipIf(process.platform !== 'linux')('C-01 Ruche handoff between distinct actors', () => {
  it('replays a handoff even when the clock reaches expiry during release signing', () => {
    let advancing = false;
    let calls = 0;
    const clock = () => advancing && ++calls >= 6 ? 2000 : 1000;
    const store = new CampaignStore(root, { now: clock });
    store.admit(fixture(), 'admit');
    const claim = store.acquire('lot', 0, 1000, 'claim');
    advancing = true;
    const receipt = store.transition({ lotId: 'lot', expectedVersion: 1, holder: claim.holder!, token: claim.token!, operationId: 'retry', to: 'retry_wait' });
    expect(new CampaignStore(root, { now: () => 2000 }).get()?.lots[0]).toEqual(receipt.lot);
  });
  it('accepts complete author/reviewer evidence across two handoffs and a coordinator restart', () => {
    const { store, credentials } = start();
    store.transition({ ...credentials, expectedVersion: 1, operationId: 'author-run', to: 'running', attempt: proof('author', credentials.holder, credentials.token) });
    store.transition({ ...credentials, expectedVersion: 2, operationId: 'author-done', to: 'awaiting_review' });
    const reviewer = new CampaignStore(root, { now: () => now, actor: 'reviewer-grok' });
    const lease = reviewer.acquire('lot', 3, 1000, 'reviewer-claim');
    const review = { lotId: 'lot', holder: lease.holder!, token: lease.token! };
    expect(review.holder).not.toBe(credentials.holder);
    reviewer.transition({ ...review, expectedVersion: 4, operationId: 'reviewer-run', to: 'running' });
    reviewer.transition({ ...review, expectedVersion: 5, operationId: 'reviewer-done', to: 'awaiting_review', attempt: proof('reviewer', review.holder, review.token) });
    now += 1000;
    const coordinator = new CampaignStore(root, { now: () => now, actor: 'pilot' });
    const accepted = coordinator.recover('lot', 6, 'accepted', 1000, 'accept');
    expect(accepted.lot).toMatchObject({ state: 'accepted', version: 7, verdict: 'pass' });
    expect(accepted.token).toBe(3);
    expect(new CampaignStore(root, { now: () => now }).get()?.lots[0]).toEqual(accepted.lot);
  });
  it.each(['awaiting_review', 'retry_wait'] as const)('releases running -> %s before reviewer-grok acquires', to => {
    const { store, credentials } = start();
    store.transition({ ...credentials, expectedVersion: 1, operationId: 'run', to: 'running', attempt: proof('author', credentials.holder, credentials.token) });
    const input = { ...credentials, expectedVersion: 2, operationId: 'handoff', to };
    const receipt = store.transition(input);
    expect(new CampaignStore(root, { now: () => now, actor: 'author-sol' }).transition(input)).toEqual(receipt);
    nextActor(3, credentials.token);
    expect(() => store.transition({ ...credentials, expectedVersion: 4, operationId: 'late', to: 'running' })).toThrow('RUCHE_LEASE_REQUIRED');
    const events = fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const handoff = events.find(e => e.operationId === 'handoff');
    expect(handoff.ruche.filter((e: { type: string }) => e.type === 'lease.release')).toHaveLength(1);
    expect(events.filter(e => e.operationId === 'handoff')).toHaveLength(1);
  });
  it('releases leased -> retry_wait', () => {
    const { store, credentials } = start();
    store.transition({ ...credentials, expectedVersion: 1, operationId: 'retry', to: 'retry_wait' });
    nextActor(2, credentials.token);
  });
  it.each(['failed', 'blocked', 'interrupted'] as const)('releases recover(%s) before a different worker acquires', state => {
    const { store, credentials } = start();
    store.transition({ ...credentials, expectedVersion: 1, operationId: 'stop', to: state });
    now += 3_600_000;
    const recovery = new CampaignStore(root, { now: () => now, actor: 'recovery-coord' });
    const target = state === 'blocked' ? 'queued' : 'retry_wait';
    const receipt = recovery.recover('lot', 2, target, 3_600_000, 'recover');
    expect(recovery.recover('lot', 2, target, 3_600_000, 'recover')).toEqual(receipt);
    nextActor(3, receipt.token!);
  });
});
