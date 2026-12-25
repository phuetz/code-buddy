/**
 * Chasse aux bogues 2026-11-09 — zone canaux-compagnon.
 *
 * Chemin par défaut (CODEBUDDY_DURABLE_DELIVERY absent) de
 * CronAgentBridge.deliverResult : une cible qui n'a rien livré ne doit pas
 * être annoncée livrée.
 *  - canal : ChannelManager.send renvoie { success: false } sans lever
 *    (canal non enregistré) ;
 *  - webhook : fetch se résout avec un statut HTTP 503.
 * Le ChannelManager est le vrai (aucun canal enregistré) ; fetch est simulé,
 * aucun accès réseau.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { getChannelManager, resetChannelManager } from '../../src/channels/core.js';
import { getSSRFGuard, resetSSRFGuard } from '../../src/security/ssrf-guard.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';

vi.mock('../../src/hooks/hermes-lifecycle-hooks.js', () => ({
  executeHermesLifecycleHook: vi.fn(async () => ({ allowed: true })),
}));

function makeJob(delivery: CronJob['delivery']): CronJob {
  return {
    id: 'chasse-job',
    name: 'Chasse',
    type: 'every',
    schedule: { every: 60_000 },
    task: { type: 'message', message: 'work' },
    delivery,
    status: 'active',
    createdAt: new Date(0),
    runCount: 0,
    errorCount: 0,
    enabled: true,
  };
}

describe('livraison cron par défaut : pas d’acquittement sur échec', () => {
  beforeEach(() => {
    vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', undefined);
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', undefined);
    resetChannelManager();
    resetSSRFGuard();
    getSSRFGuard({ allowedHosts: ['127.0.0.1'], resolveDns: false });
  });

  afterEach(() => {
    resetChannelManager();
    resetSSRFGuard();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('canal non enregistré : ChannelManager.send renvoie success:false, la livraison doit être false', async () => {
    // Donnée décisive : le vrai ChannelManager ne lève pas, il renvoie un échec.
    const direct = await getChannelManager().send('telegram', { channelId: '1', content: 'x' });
    expect(direct.success).toBe(false);

    const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 1000 });
    const result = await bridge.deliverResult(makeJob({ channel: 'telegram:1' }), 'out');

    expect(result.delivered).toBe(false);
  });

  it('webhook qui répond 503 : la livraison doit être false', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 1000 });
    const result = await bridge.deliverResult(makeJob({ webhookUrl: 'http://127.0.0.1/hook' }), 'out');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.delivered).toBe(false);
  });
});
