import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { ChannelManager } from '../../src/channels/core.js';
import { beginChannelBoot, resetChannelBootStateForTests } from '../../src/channels/channel-boot-state.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../src/channels/index.js', () => ({ getChannelManager: () => ({ send }) }));
vi.mock('../../src/hooks/hermes-lifecycle-hooks.js', () => ({
  executeHermesLifecycleHook: vi.fn(async () => ({ allowed: true })),
}));

function job(delivery: CronJob['delivery']): CronJob {
  return {
    id: 'probe', name: 'Probe', type: 'every', schedule: { every: 60000 },
    task: { type: 'message', message: 'work' }, delivery, status: 'active',
    createdAt: new Date(0), runCount: 0, errorCount: 0, enabled: true,
  };
}

describe('durable delivery acknowledgements', () => {
  const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 1000 });
  // Probes exercise the transport acknowledgement, as in a daemon whose channel boot ended.
  beforeEach(() => { vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'true'); send.mockReset(); resetChannelBootStateForTests(); beginChannelBoot()(); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); resetChannelBootStateForTests(); });
  it('does not acknowledge HTTP 503', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    expect((await bridge.deliverResult(job({ webhookUrl: 'http://127.0.0.1/' }), 'test')).delivered).toBe(false);
  });
  it('does not acknowledge a missing channel', async () => {
    const manager = new ChannelManager();
    send.mockImplementation((type, message) => manager.send(type, message));
    expect((await bridge.deliverResult(job({ channel: 'telegram:1' }), 'test')).delivered).toBe(false);
  });
  it('does not acknowledge an unsuccessful channel without exception', async () => {
    send.mockResolvedValue({ success: false, error: 'unavailable', timestamp: new Date(0) });
    expect((await bridge.deliverResult(job({ channel: 'telegram:1' }), 'test')).delivered).toBe(false);
  });
});
