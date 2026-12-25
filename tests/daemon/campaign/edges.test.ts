import fs from 'node:fs';
import path from 'node:path';
import { repoScratchRoot } from '../../helpers/tmp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignStore } from '../../../src/daemon/campaign/store.js';
import { assertTransition, StateSchema, type CampaignState } from '../../../src/daemon/campaign/schema.js';
import { fixture, proof } from './fixtures.js';

let root: string;
let now: number;
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  root = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'campaign-edges-'));
  now = 1000;
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function prepare(state: CampaignState) {
  const store = new CampaignStore(root, { now: () => now, actor: 'author-sol' });
  store.admit(fixture(), 'admit');
  if (state === 'queued') return { store, version: 0, holder: '', token: 0 };
  const lease = store.acquire('lot', 0, 1000, 'claim');
  const credentials = { lotId: 'lot', holder: lease.holder!, token: lease.token! };
  let version = 1;
  if (state === 'running' || state === 'awaiting_review') {
    store.transition({ ...credentials, expectedVersion: version++, operationId: 'run', to: 'running', attempt: proof('author', credentials.holder, credentials.token) });
  }
  if (state === 'awaiting_review') {
    store.transition({ ...credentials, expectedVersion: version++, operationId: 'review', to: state, attempt: proof('reviewer', credentials.holder, credentials.token) });
  } else if (!['leased', 'running'].includes(state)) {
    store.transition({ ...credentials, expectedVersion: version++, operationId: 'stop', to: state });
  }
  return { store, version, holder: credentials.holder, token: credentials.token };
}

const edges: Array<[CampaignState, CampaignState]> = [];
for (const from of StateSchema.options) {
  for (const to of StateSchema.options) {
    try { assertTransition(from, to); } catch { continue; }
    edges.push([from, to]);
  }
}

// CampaignStore uses the Linux flock kernel lock; Windows/macOS are refused by design.
describe.skipIf(process.platform !== 'linux')('C-02 every declared schema edge is executable', () => {
  it.each(edges)('%s -> %s', (from, to) => {
    const { store, version, holder, token } = prepare(from);
    let result;
    if (to === 'leased' || to === 'interrupted') {
      if (to === 'interrupted') now += 1000;
      result = store.acquire('lot', version, 1000, 'edge');
    } else if (['leased', 'running'].includes(from)) {
      result = store.transition({ lotId: 'lot', expectedVersion: version, holder, token, operationId: 'edge', to });
    } else {
      now += 1000;
      const coordinator = new CampaignStore(root, { now: () => now, actor: 'coordinator' });
      const invoke = () => coordinator.recover('lot', version, to as Parameters<CampaignStore['recover']>[2], 1000, 'edge');
      result = invoke();
      expect(invoke()).toEqual(result);
    }
    expect(result.lot).toMatchObject({ state: to, version: version + 1 });
    expect(new CampaignStore(root, { now: () => now }).get()?.lots[0]).toEqual(result.lot);
    const events = fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(events.filter(e => e.operationId === 'edge')).toHaveLength(1);
    expect(events.at(-1).lot.state).toBe(to);
  });
  it('still requires complete evidence for expired review acceptance', () => {
    const { store, version } = prepare('running');
    const lease = JSON.parse(fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8').trim().split('\n')[1]!);
    store.transition({ lotId: 'lot', expectedVersion: version, holder: lease.holder, token: lease.token, operationId: 'review-empty', to: 'awaiting_review' });
    now += 1000;
    expect(() => store.recover('lot', version + 1, 'accepted' as Parameters<CampaignStore['recover']>[2], 1000, 'accept')).toThrow('CAMPAIGN_REVIEW_REQUIRED');
    expect(store.get()?.lots[0]?.state).toBe('awaiting_review');
  });
});
