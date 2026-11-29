import { existsSync, mkdtempSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import { DurableDeliveryStore, durableDeliveryId } from '../../src/daemon/durable-delivery-store.js';
import { AWAITING_CHANNEL_BOOT, startDurableCronWorker } from '../../src/daemon/durable-cron-delivery.js';
import { beginChannelBoot, resetChannelBootStateForTests } from '../../src/channels/channel-boot-state.js';
import { ChannelManager } from '../../src/channels/core.js';
import { getSSRFGuard, resetSSRFGuard } from '../../src/security/ssrf-guard.js';
import { logger } from '../../src/utils/logger.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../src/channels/index.js', () => ({ getChannelManager: () => ({ send }) }));
vi.mock('../../src/hooks/hermes-lifecycle-hooks.js', () => ({ executeHermesLifecycleHook: vi.fn(async () => ({ allowed: true })) }));
const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 1000 });
const job: CronJob = { id: 'job', name: 'Job', type: 'every', schedule: { every: 60000 },
  task: { type: 'message', message: 'work' }, status: 'active', createdAt: new Date(0), runCount: 0, errorCount: 0, enabled: true };
let home: string;
let directory: string;
beforeEach(() => {
  home = mkdtempSync(join(process.env.HOME!, 'durable-cron-'));
  directory = join(home, '.codebuddy/durable-delivery');
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.stubEnv('CODEBUDDY_DURABLE_DELIVERY', 'true');
  send.mockReset();
  resetSSRFGuard();
  getSSRFGuard({ allowedHosts: ['127.0.0.1'], resolveDns: false });
  // Most cases model a daemon whose channel boot has finished.
  resetChannelBootStateForTests();
  beginChannelBoot()();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); resetSSRFGuard(); resetChannelBootStateForTests(); });
function records(ids: string[]) {
  const store = new DurableDeliveryStore(directory);
  try { return ids.map(id => store.get(id)!); } finally { store.close(); }
}

describe('durable cron bridge', () => {
  it('does not create a registry or send when delivery is explicitly disabled', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await bridge.deliverResult({ ...job, delivery: { mode: 'none', webhookUrl: 'http://127.0.0.1/hook' } }, 'hello');
    expect(result).toMatchObject({ accepted: false, delivered: false, deliveryIds: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(false);
  });
  it('rejects attachments before accepting or transporting an obligation', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const delivery = { webhookUrl: 'http://127.0.0.1/hook', attachments: [{ filePath: '/fixture' }] } as CronJob['delivery'];
    await expect(bridge.deliverResult({ ...job, delivery }, 'hello')).rejects.toThrow('supports text only');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(directory)).toBe(false);
  });
  it('persists all targets before transport and tracks their outcomes independently', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      expect(existsSync(join(directory, 'obligations.sqlite'))).toBe(true);
      const all = records([
        durableDeliveryId('fixed-run', 'webhook:http://127.0.0.1/hook', 0),
        durableDeliveryId('fixed-run', 'channel:telegram:1', 0),
      ]);
      expect(all).toHaveLength(2);
      expect(all.every(Boolean)).toBe(true);
      return new Response('', { status: 503 });
    }));
    send.mockResolvedValue({ success: true });
    const result = await bridge.deliverResult({ ...job, delivery: { webhookUrl: 'http://127.0.0.1/hook', channel: 'telegram:1' } }, 'hello', 'completed', 'fixed-run');
    expect(result).toMatchObject({ accepted: true, delivered: true, channels: ['telegram:1'] });
    expect(result.deliveryIds).toHaveLength(2);
    const byTarget = Object.fromEntries(records(result.deliveryIds!).map(item => [item.target.split(':')[0], item]));
    expect(byTarget.webhook).toMatchObject({ state: 'retry', reason: 'HTTP 503', attempts: 1 });
    expect(byTarget.channel).toMatchObject({ state: 'sent', attempts: 1 });
  });
  it.each([[302, 'retry'], [429, 'retry'], [401, 'blocked'], [403, 'blocked'], [404, 'dead']] as const)(
    'records HTTP %i as %s with reason', async (status, state) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status, headers: { 'Retry-After': '2' } })));
      const before = Date.now();
      const result = await bridge.deliverResult({ ...job, delivery: { webhookUrl: 'http://127.0.0.1/hook' } }, 'hello', 'completed', 'fixed-run');
      expect(result).toMatchObject({ accepted: true, delivered: false });
      const [record] = records(result.deliveryIds!);
      expect(record).toMatchObject({ state, reason: `HTTP ${status}`, attempts: 1 });
      if (status === 429) expect(record!.nextAttempt).toBeGreaterThanOrEqual(before + 2000);
    },
  );
  it.each([
    ['telegram', 'Telegram API error: Unauthorized (401)', 'blocked'],
    ['telegram', 'Telegram API error: Forbidden (403)', 'blocked'],
    ['telegram', 'Telegram API error: Not Found (404)', 'dead'],
    ['telegram', 'Telegram API error: Too Many Requests (429)', 'retry'],
    ['discord', 'Discord API error: 403 forbidden', 'blocked'],
  ] as const)('classifies known %s channel errors without storing their raw text', async (type, error, state) => {
    send.mockResolvedValue({ success: false, error });
    const result = await bridge.deliverResult({ ...job, delivery: { channel: `${type}:1` } }, 'hello');
    const [record] = records(result.deliveryIds!);
    expect(record?.state).toBe(state);
    expect(record?.reason).not.toBe(error);
  });
  it('does not acknowledge a channel that only queued the message', async () => {
    send.mockResolvedValue({ success: true, queued: true });
    const result = await bridge.deliverResult({ ...job, delivery: { channel: 'telegram:1' } }, 'hello');
    expect(result.delivered).toBe(false);
    expect(records(result.deliveryIds!)[0]?.state).toBe('retry');
  });
  it('fails acceptance before sending when the registry is corrupt', async () => {
    const store = new DurableDeliveryStore(directory);
    store.close();
    truncateSync(join(directory, 'obligations.sqlite'), 100);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(bridge.deliverResult({ ...job, delivery: { webhookUrl: 'http://127.0.0.1/hook' } }, 'hello')).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('reports storage failure separately after a successful task without sending', async () => {
    const store = new DurableDeliveryStore(directory);
    store.close();
    truncateSync(join(directory, 'obligations.sqlite'), 100);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const result = await bridge.executeJob({ ...job,
      task: { type: 'script', command: { executable: 'node', args: ['-e', 'process.stdout.write("done")'] } },
      delivery: { webhookUrl: 'http://127.0.0.1/hook' },
    });
    expect(result).toMatchObject({ success: true, output: 'done', delivered: false, deliveryAccepted: false });
    expect(result.deliveryError).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('reports ENOSPC at acceptance and does not send or discard another obligation', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const store = new DurableDeliveryStore(directory);
    const [existing] = store.accept([{ runId: 'older', target: 'keep', messageIndex: 0, payload: 'keep', authorization: 'cron' }]);
    store.close();
    const failure = Object.assign(new Error('ENOSPC fixture'), { code: 'ENOSPC' });
    const spy = vi.spyOn(DurableDeliveryStore.prototype, 'accept').mockImplementationOnce(() => { throw failure; });
    try {
      const result = await bridge.executeJob({ ...job,
        task: { type: 'script', command: { executable: 'node', args: ['-e', 'process.stdout.write("done")'] } },
        delivery: { webhookUrl: 'http://127.0.0.1/hook' },
      });
      expect(result).toMatchObject({ success: true, deliveryAccepted: false, delivered: false });
      expect(result.deliveryError).toContain('ENOSPC');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(records([existing!])[0]).toMatchObject({ state: 'pending', payload: 'keep' });
    } finally { spy.mockRestore(); }
  });
  it('accepts without a second sender while the daemon worker owns the lock', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const worker = startDurableCronWorker();
    try {
      const result = await bridge.deliverResult({ ...job, delivery: { webhookUrl: 'http://127.0.0.1/hook' } }, 'hello');
      expect(result).toMatchObject({ accepted: true, delivered: false });
      await vi.waitFor(() => expect(records(result.deliveryIds!)[0]?.state).toBe('sent'), { timeout: 5000 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { await worker.stop(); }
  });
  it('recovers sending at worker start and stops cleanly', async () => {
    const store = new DurableDeliveryStore(directory);
    const auth = JSON.stringify({ workspace: process.cwd(), jobId: job.id, jobName: job.name, delivery: {}, output: 'hello' });
    const payload = JSON.stringify({ kind: 'webhook', url: 'http://127.0.0.1/hook', body: 'hello' });
    const [id] = store.accept([{ runId: 'interrupted', target: 'webhook:test', messageIndex: 0, payload, authorization: auth }]);
    store.acquireWorker();
    expect(store.claim(0)?.state).toBe('sending');
    store.close();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })));
    const worker = startDurableCronWorker();
    try { await vi.waitFor(() => expect(records([id!])[0]?.state).toBe('sent'), { timeout: 5000 }); }
    finally { await worker.stop(); }
    expect(records([id!])[0]).toMatchObject({ state: 'sent', attempts: 2 });
    const second = new DurableDeliveryStore(directory);
    try { expect(() => second.acquireWorker()).not.toThrow(); } finally { second.close(); }
  });
  it('aborts an in-flight webhook on shutdown and retains it for retry', async () => {
    const store = new DurableDeliveryStore(directory);
    const auth = JSON.stringify({ workspace: process.cwd(), jobId: job.id, jobName: job.name, delivery: {}, output: 'hello' });
    const payload = JSON.stringify({ kind: 'webhook', url: 'http://127.0.0.1/hook', body: 'hello' });
    const [id] = store.accept([{ runId: 'stopping', target: 'webhook:test', messageIndex: 0, payload, authorization: auth }]);
    store.close();
    const fetchMock = vi.fn((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const worker = startDurableCronWorker();
    try {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 5000 });
      await worker.stop();
      expect(records([id!])[0]).toMatchObject({ state: 'retry', reason: 'Transport error' });
    } finally { await worker.stop(); }
  });
});

describe('channel obligations wait for the channel boot', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  beforeEach(() => { resetChannelBootStateForTests(); });

  it('leaves a channel to the daemon when this process has no channel boot (cron run)', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    send.mockResolvedValue({ success: true });
    const result = await bridge.deliverResult({ ...job, delivery: { webhookUrl: 'http://127.0.0.1/hook', channel: 'webchat:broadcast' } },
      'hello', 'completed', 'cli-run');
    expect(result).toMatchObject({ accepted: true, delivered: true, channels: ['webhook'] });
    expect(send).not.toHaveBeenCalled();
    const channelId = durableDeliveryId('cli-run', 'channel:webchat:broadcast', 0);
    expect(records([channelId])[0]).toMatchObject({ state: 'pending', attempts: 0, reason: null });
    expect(result.deliveryOutcomes?.find(outcome => outcome.id === channelId))
      .toMatchObject({ state: 'pending', reason: AWAITING_CHANNEL_BOOT });
  });

  it('delivers a resumed channel obligation only once the daemon channel boot has finished', async () => {
    send.mockResolvedValue({ success: true });
    const accepted = await bridge.deliverResult({ ...job, delivery: { channel: 'webchat:broadcast' } }, 'hello', 'completed', 'resume');
    const [id] = accepted.deliveryIds;
    const done = beginChannelBoot();
    const worker = startDurableCronWorker();
    try {
      await sleep(1500);
      expect(send).not.toHaveBeenCalled();
      expect(records([id!])[0]).toMatchObject({ state: 'pending', attempts: 0 });
      done();
      await vi.waitFor(() => expect(records([id!])[0]).toMatchObject({ state: 'sent', attempts: 1 }), { timeout: 5000 });
      expect(send).toHaveBeenCalledWith('webchat', { channelId: 'broadcast', content: expect.stringContaining('hello') });
    } finally { await worker.stop(); }
  });

  it('still records a channel absent after the boot as dead', async () => {
    beginChannelBoot()();
    const manager = new ChannelManager();
    send.mockImplementation((type, message) => manager.send(type, message));
    const result = await bridge.deliverResult({ ...job, delivery: { channel: 'telegram:1' } }, 'hello');
    expect(result.delivered).toBe(false);
    expect(records(result.deliveryIds)[0]).toMatchObject({ state: 'dead', reason: 'Channel not found', attempts: 1 });
  });
});

describe('daemon worker start', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  it('does not throw while another process holds the lock and takes over once released', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const holder = new DurableDeliveryStore(directory);
    const payload = JSON.stringify({ kind: 'webhook', url: 'http://127.0.0.1/hook', body: 'hello' });
    const auth = JSON.stringify({ workspace: process.cwd(), jobId: job.id, jobName: job.name, delivery: {}, output: 'hello' });
    const [id] = holder.accept([{ runId: 'held', target: 'webhook:held', messageIndex: 0, payload, authorization: auth }]);
    holder.acquireWorker();
    let held = true;
    let worker: { stop(): Promise<void> } | undefined;
    try {
      expect(() => { worker = startDurableCronWorker(); }).not.toThrow();
      await sleep(1500);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(records([id!])[0]?.state).toBe('pending');
      holder.close();
      held = false;
      await vi.waitFor(() => expect(records([id!])[0]).toMatchObject({ state: 'sent', attempts: 1 }), { timeout: 5000 });
    } finally { if (held) holder.close(); await worker?.stop(); }
  });

  it('does not throw on an unreadable registry and leaves the file untouched', async () => {
    const store = new DurableDeliveryStore(directory);
    store.close();
    const file = join(directory, 'obligations.sqlite');
    truncateSync(file, 100);
    const before = readFileSync(file);
    const errors = vi.spyOn(logger, 'error');
    let worker: { stop(): Promise<void> } | undefined;
    expect(() => { worker = startDurableCronWorker(); }).not.toThrow();
    try {
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('registry unavailable'), expect.anything());
      expect(readFileSync(file).equals(before)).toBe(true);
    } finally { await worker?.stop(); }
  });
});
