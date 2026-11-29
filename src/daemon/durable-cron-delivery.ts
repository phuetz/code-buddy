/** Durable scheduled text delivery; no interaction with the historical outbox. */
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CronJob } from '../scheduler/cron-scheduler.js';
import { collectDeliveryTargets, resolveDeliveryBody } from '../scheduler/scheduled-delivery.js';
import { executeHermesLifecycleHook } from '../hooks/hermes-lifecycle-hooks.js';
import { channelBootSettled } from '../channels/channel-boot-state.js';
import { assertSafeUrl } from '../security/ssrf-guard.js';
import { logger } from '../utils/logger.js';
import { DurableDeliveryStore, type NewDeliveryObligation } from './durable-delivery-store.js';
import { DurableDeliveryWorker, type DeliveryAttemptResult } from './durable-delivery-worker.js';

export function durableDeliveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_DURABLE_DELIVERY === 'true';
}

function registryDirectory(): string {
  return join(process.env.CODEBUDDY_HOME?.trim() || process.env.HOME?.trim() || homedir(), '.codebuddy', 'durable-delivery');
}

type Payload = { kind: 'webhook'; url: string; body: string } |
  { kind: 'channel'; channelType: string; channelId: string; content: string };
type Authorization = { workspace: string; jobId: string; jobName: string; delivery: NonNullable<CronJob['delivery']>; output: string };

function parseAuthorization(raw: string): Authorization | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec.workspace !== 'string' ||
    typeof rec.jobId !== 'string' ||
    typeof rec.jobName !== 'string' ||
    typeof rec.output !== 'string' ||
    typeof rec.delivery !== 'object' ||
    rec.delivery === null ||
    Array.isArray(rec.delivery)
  ) {
    return null;
  }
  return {
    workspace: rec.workspace,
    jobId: rec.jobId,
    jobName: rec.jobName,
    delivery: rec.delivery as NonNullable<CronJob['delivery']>,
    output: rec.output,
  };
}

function parsePayload(raw: string): Payload | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.kind === 'webhook') {
    if (
      typeof rec.url !== 'string' ||
      rec.url.trim().length === 0 ||
      typeof rec.body !== 'string'
    ) {
      return null;
    }
    return { kind: 'webhook', url: rec.url, body: rec.body };
  }
  if (rec.kind === 'channel') {
    if (
      typeof rec.channelType !== 'string' ||
      typeof rec.channelId !== 'string' ||
      typeof rec.content !== 'string'
    ) {
      return null;
    }
    return {
      kind: 'channel',
      channelType: rec.channelType,
      channelId: rec.channelId,
      content: rec.content,
    };
  }
  return null;
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function channelErrorStatus(type: string, error: string | undefined): number | undefined {
  if (!error) return undefined;
  const match = type === 'telegram' ? /^Telegram API error: .* \((\d{3})\)$/.exec(error)
    : type === 'discord' ? /^Discord API error: (\d{3})(?:\s|$)/.exec(error) : null;
  return match ? Number(match[1]) : undefined;
}

/**
 * Channels exist only in a process whose server has finished its channel boot
 * (the daemon). Elsewhere, and before that boot ends, channel obligations stay
 * pending: "channel not registered" would otherwise be a false permanent 404.
 */
function claimableTargets(): string | undefined {
  return channelBootSettled() ? undefined : 'webhook:';
}

function createWorker(store: DurableDeliveryStore, stopSignal?: AbortSignal): DurableDeliveryWorker {
  return new DurableDeliveryWorker(store, {
    enabled: () => durableDeliveryEnabled() && !stopSignal?.aborted,
    claimPrefix: claimableTargets,
    authorize: async (item) => {
      const auth = parseAuthorization(item.authorization);
      if (!auth) {
        logger.warn('Durable cron delivery refused malformed authorization', {
          obligationId: item.id,
          runId: item.runId,
        });
        return false;
      }
      const result = await executeHermesLifecycleHook(auth.workspace, 'before_scheduled_delivery', {
        jobId: auth.jobId, jobName: auth.jobName,
        delivery: auth.delivery as Record<string, unknown>, deliveryOutput: auth.output,
      });
      return result.allowed;
    },
    send: async (item): Promise<DeliveryAttemptResult> => {
      const payload = parsePayload(item.payload);
      if (!payload) {
        logger.warn('Durable cron delivery refused malformed payload', {
          obligationId: item.id,
          runId: item.runId,
        });
        return { success: false, status: 400, reason: 'Invalid delivery payload schema' };
      }
      if (payload.kind === 'webhook') {
        const ssrfCheck = await assertSafeUrl(payload.url);
        if (!ssrfCheck.safe) {
          const reason = ssrfCheck.reason ?? 'Blocked URL';
          logger.warn('Durable cron webhook delivery blocked by SSRF guard', {
            obligationId: item.id,
            runId: item.runId,
            reason,
          });
          return { success: false, status: 403, reason: `SSRF blocked: ${reason}` };
        }
        const response = await fetch(payload.url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload.body,
          signal: stopSignal ? AbortSignal.any([stopSignal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
          redirect: 'manual',
        });
        return { success: response.ok, status: response.status,
          retryAfterMs: retryAfter(response.headers.get('retry-after')),
          ...(response.ok ? {} : { reason: `HTTP ${response.status}` }) };
      }
      if (payload.kind !== 'channel' || !payload.channelType || !payload.channelId || payload.channelId === 'default') {
        return { success: false, status: 404, reason: 'Channel destination missing' };
      }
      const { getChannelManager } = await import('../channels/index.js');
      const result = await getChannelManager().send(payload.channelType as import('../channels/index.js').ChannelType,
        { channelId: payload.channelId, content: payload.content });
      if (result?.success === true && result.queued !== true) return { success: true };
      const missing = typeof result?.error === 'string' && /^Channel \S+ not found$/.test(result.error);
      const status = missing ? 404 : channelErrorStatus(payload.channelType, result?.error);
      return { success: false, ...(status !== undefined ? { status } : {}),
        reason: missing ? 'Channel not found' : status ? `Channel HTTP ${status}` : 'Channel delivery failed' };
    },
  });
}

/** Reported (not stored) for a channel obligation left to the daemon's channel transport. */
export const AWAITING_CHANNEL_BOOT = 'Awaiting the daemon channel transport';

function busy(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'errcode' in error && (error as { errcode: unknown }).errcode === 5;
}

export interface DurableCronResult {
  delivered: boolean;
  accepted: boolean;
  deliveryIds: string[];
  deliveryOutcomes?: Array<{ id: string; state: string; reason: string | null; nextAttempt: number }>;
  channel?: string;
  channels?: string[];
}

/** Atomically records all targets before any transport and attempts due work. */
export async function enqueueDurableCron(job: CronJob, output: string, status: string, runId: string = randomUUID()): Promise<DurableCronResult> {
  if (!job.delivery) return { delivered: false, accepted: false, deliveryIds: [] };
  const delivery = job.delivery;
  if (delivery.mode === 'none') return { delivered: false, accepted: false, deliveryIds: [] };
  const attachments = (delivery as { attachments?: unknown }).attachments;
  if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 0)) {
    throw new Error('Durable cron delivery supports text only; attachments are not supported');
  }
  if (typeof output !== 'string' || typeof job.id !== 'string' || typeof job.name !== 'string') {
    logger.warn('Durable cron delivery refused malformed job payload', {
      jobId: typeof job?.id === 'string' ? job.id : 'unknown',
      runId,
    });
    return { delivered: false, accepted: false, deliveryIds: [] };
  }
  const auth: Authorization = { workspace: process.cwd(), jobId: job.id, jobName: job.name, delivery, output };
  const authorization = JSON.stringify(auth);
  const items: NewDeliveryObligation[] = [];
  if (delivery.webhookUrl !== undefined) {
    if (typeof delivery.webhookUrl !== 'string' || delivery.webhookUrl.trim().length === 0) {
      logger.warn('Durable cron delivery refused malformed webhook URL', { jobId: job.id, runId });
    } else {
      const payload: Payload = { kind: 'webhook', url: delivery.webhookUrl,
        body: JSON.stringify({ jobId: job.id, jobName: job.name, output, timestamp: new Date().toISOString() }) };
      items.push({ runId, target: `webhook:${delivery.webhookUrl}`, messageIndex: 0, payload: JSON.stringify(payload), authorization });
    }
  }
  const { content } = resolveDeliveryBody({ jobName: job.name, output, status, format: delivery.format });
  for (const target of collectDeliveryTargets(delivery)) {
    const payload: Payload = { kind: 'channel', channelType: target.channelType, channelId: target.channelId, content };
    items.push({ runId, target: `channel:${target.spec}`, messageIndex: 0, payload: JSON.stringify(payload), authorization });
  }
  if (items.length === 0) return { delivered: false, accepted: false, deliveryIds: [] };
  const store = new DurableDeliveryStore(registryDirectory());
  try {
    let ownsWorker = false;
    try { store.acquireWorker(); ownsWorker = true; } catch (error) { if (!busy(error)) throw error; }
    const ids = store.accept(items);
    if (ownsWorker) {
      try {
        store.recoverSending();
        const worker = createWorker(store);
        for (let i = 0; i < 100 && await worker.processOne(); i++) { /* bounded drain */ }
      } catch (error) {
        // The obligation has already been committed. Do not claim rejection:
        // an interrupted `sending` is recoverable by the next worker.
        logger.error('Durable delivery attempt failed after acceptance', { error: String(error) });
      }
    }
    const outcomes = ids.map(id => store.get(id));
    const sent = outcomes.map((record, i) => ({ record, item: items[i] })).filter(x => x.record?.state === 'sent');
    const channels = sent.map(x => x.item!.target.startsWith('webhook:') ? 'webhook' : x.item!.target.slice(8));
    return { delivered: channels.length > 0, accepted: true, deliveryIds: ids,
      deliveryOutcomes: outcomes.filter((record): record is NonNullable<typeof record> => Boolean(record))
        .map(record => ({ id: record.id, state: record.state, nextAttempt: record.nextAttempt,
          reason: record.reason ?? (record.state === 'pending' && record.target.startsWith('channel:') && !channelBootSettled()
            ? AWAITING_CHANNEL_BOOT : null) })),
      ...(channels.length ? { channel: channels[0], channels } : {}) };
  } finally { store.close(); }
}

/**
 * Daemon-owned exclusive worker; restart reclaims an interrupted send.
 *
 * Never throws: while another process (a `cron run`) holds the worker lock, the
 * lock is retried every tick; an unreadable registry is reopened with a bounded
 * backoff. The daemon keeps running either way and the worker catches up.
 */
export function startDurableCronWorker(): { stop(): Promise<void> } {
  if (!durableDeliveryEnabled()) return { stop: async () => {} };
  const controller = new AbortController();
  let store: DurableDeliveryStore | undefined;
  let worker: DurableDeliveryWorker | undefined;
  let openFailures = 0;
  let reopenAt = 0;
  let waitingReported = false;
  let stopped = false;
  let active: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  const release = (): void => {
    worker = undefined;
    const current = store;
    store = undefined;
    try { current?.close(); } catch (error) { logger.warn('Durable delivery registry close failed', { error: String(error) }); }
  };
  /** Closes the registry (releasing the lock) and waits 1 s, 2 s, … up to 60 s before reopening. */
  const backOff = (message: string, error: unknown): false => {
    release();
    openFailures++;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(openFailures - 1, 6));
    reopenAt = Date.now() + delay;
    logger.error(message, { error: String(error), retryInMs: delay });
    return false;
  };
  const acquire = (): boolean => {
    if (worker) return true;
    if (Date.now() < reopenAt) return false;
    try {
      store ??= new DurableDeliveryStore(registryDirectory());
      store.acquireWorker();
    } catch (error) {
      if (store && busy(error)) {
        if (!waitingReported) {
          waitingReported = true;
          logger.info('Durable delivery worker lock held by another process; retrying every second');
        }
        return false;
      }
      return backOff('Durable delivery registry unavailable; the daemon keeps running and retries', error);
    }
    try {
      const recovered = store.recoverSending();
      worker = createWorker(store, controller.signal);
      openFailures = 0;
      logger.info('Durable delivery worker started', { recoveredInterruptedSends: recovered });
      return true;
    } catch (error) {
      // close() releases the lock; the next acquisition replays the recovery.
      return backOff('Durable delivery recovery failed; the daemon keeps running and retries', error);
    }
  };
  const tick = () => {
    if (stopped) return;
    if (!durableDeliveryEnabled()) { void stop(); return; }
    if (active) return;
    if (!acquire() || !worker) return;
    const current = worker;
    active = (async () => { for (let i = 0; i < 100 && !stopped && await current.processOne(); i++) { /* bounded drain */ } })()
      .catch(error => { logger.error('Durable delivery worker failed', { error: String(error) }); })
      .finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, 1000);
  const stop = (): Promise<void> => {
    if (!closing) {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      closing = (async () => { await active; release(); })();
    }
    return closing;
  };
  timer.unref?.();
  tick();
  return { stop };
}
