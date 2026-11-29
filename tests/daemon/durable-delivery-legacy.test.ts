import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { executeSendMessage } from '../../src/channels/send-message.js';
import { getSSRFGuard, resetSSRFGuard } from '../../src/security/ssrf-guard.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../src/channels/index.js', () => ({ getChannelManager: () => ({ send }) }));
vi.mock('../../src/hooks/hermes-lifecycle-hooks.js', () => ({
  executeHermesLifecycleHook: vi.fn(async () => ({ allowed: true })),
}));
afterEach(() => { resetSSRFGuard(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('records deterministic legacy output and outbox bytes with the flag absent', async () => {
  resetSSRFGuard();
  getSSRFGuard({ allowedHosts: ['127.0.0.1'], resolveDns: false });
  vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', undefined);
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2020-01-01T00:00:00.000Z'));
  const calls: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    calls.push({ url, init });
    return new Response('', { status: 503 });
  }));
  send.mockReset().mockImplementation(async (type, message) => { calls.push({ type, message }); return { success: true, timestamp: new Date() }; });
  const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 1000 });
  const job: CronJob = { id: 'fixed-job', name: 'Fixed', type: 'every', schedule: { every: 60000 },
    task: { type: 'message', message: 'work' }, status: 'active', createdAt: new Date(0),
    runCount: 0, errorCount: 0, enabled: true };
  const webhook = await bridge.deliverResult({ ...job, delivery: { webhookUrl: 'http://127.0.0.1/fixed' } }, 'fixture');
  const channel = await bridge.deliverResult({ ...job, delivery: { channel: 'telegram:123' } }, 'fixture');
  const root = mkdtempSync(join(process.env.HOME!, 'legacy-'));
  let id = 0;
  const opts = { rootDir: root, now: () => new Date('2020-01-01T00:00:00.000Z'), createId: () => `id-${++id}` };
  const preview = await executeSendMessage({ channel: 'telegram', channelId: '123', content: 'fixture' }, opts);
  const blocked = await executeSendMessage({ channel: 'telegram', channelId: '123', content: 'fixture', dryRun: false }, opts);
  const artifact = JSON.stringify({ webhook, channel, calls, preview, blocked,
    outbox: readFileSync(join(root, '.codebuddy/messages/outbox.jsonl'), 'utf8'),
    registryExists: existsSync(join(process.env.HOME!, '.codebuddy/durable-delivery')),
  }).split(root).join('<ROOT>');
  // A 503 is no longer acknowledged as delivered (cron delivery false-ack fix).
  expect(webhook.delivered).toBe(false);
  expect(blocked.status).toBe('blocked');
  expect(existsSync(join(process.env.CODEBUDDY_HOME!, '.codebuddy/durable-delivery'))).toBe(false);
  if (process.env.DURABLE_LEGACY_TRACE) writeFileSync(process.env.DURABLE_LEGACY_TRACE, artifact);
});
