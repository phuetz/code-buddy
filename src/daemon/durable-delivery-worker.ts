/** Worker primitive; the caller supplies the transport and authorization check. */
import { DurableDeliveryStore, type DeliveryObligation } from './durable-delivery-store.js';

export interface DeliveryAttemptResult {
  success: boolean;
  /** HTTP status if known; channels may have no transport status. */
  status?: number;
  /** Requested delay in milliseconds, already parsed by the transport. */
  retryAfterMs?: number;
  reason?: string;
}
export interface DurableDeliveryWorkerOptions {
  enabled: () => boolean;
  authorize: (item: DeliveryObligation) => Promise<boolean>;
  send: (item: DeliveryObligation) => Promise<DeliveryAttemptResult>;
  now?: () => number;
  random?: () => number;
  maxAttempts?: number;
  /** Restricts each claim to targets with this prefix; `undefined` claims every target. */
  claimPrefix?: () => string | undefined;
}

/** The store's exclusive worker lock must be acquired before constructing this. */
export class DurableDeliveryWorker {
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly random: () => number;
  constructor(private readonly store: DurableDeliveryStore, private readonly options: DurableDeliveryWorkerOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    const attempts = options.maxAttempts ?? 5;
    if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 20) throw new Error('Invalid retry limit');
    this.maxAttempts = attempts;
  }

  /** Process at most one obligation. No LLM is invoked by this primitive. */
  async processOne(): Promise<boolean> {
    if (!this.options.enabled()) return false;
    const item = this.store.claim(this.now(), this.options.claimPrefix?.());
    if (!item) return false;
    if (item.attempts > this.maxAttempts) {
      this.store.finish(item.id, 'dead', 0, 'Retry limit reached after interruption');
      return true;
    }
    let authorized: boolean;
    try { authorized = await this.options.authorize(item); } catch { authorized = false; }
    if (!authorized) {
      this.store.finish(item.id, 'blocked', 0, 'Scheduled delivery authorization denied');
      return true;
    }
    // The option can change while authorization is in progress.
    if (!this.options.enabled()) {
      this.store.unclaim(item.id, this.now());
      return false;
    }
    let result: DeliveryAttemptResult;
    try { result = await this.options.send(item); } catch { result = { success: false, reason: 'Transport error' }; }
    if (result.success === true && (result.status === undefined || (result.status >= 200 && result.status < 300))) {
      this.store.finish(item.id, 'sent');
    } else if (result.status === 401 || result.status === 403) {
      this.store.finish(item.id, 'blocked', 0, result.reason ?? `HTTP ${result.status}`);
    } else if (result.status === 404 || (result.status !== undefined && result.status >= 400 && result.status < 500 && result.status !== 429)) {
      this.store.finish(item.id, 'dead', 0, result.reason ?? `HTTP ${result.status}`);
    } else if (item.attempts >= this.maxAttempts) {
      this.store.finish(item.id, 'dead', 0, result.reason ?? 'Retry limit reached');
    } else {
      const requested = Number.isFinite(result.retryAfterMs) ? Math.max(0, result.retryAfterMs!) : 0;
      const backoff = Math.min(3_600_000, 1_000 * 2 ** Math.min(item.attempts - 1, 12));
      const jitter = Math.floor(backoff * 0.25 * Math.max(0, Math.min(1, this.random())));
      const delay = Math.min(3_600_000, Math.max(backoff + jitter, requested));
      this.store.finish(item.id, 'retry', this.now() + delay, result.reason ?? (result.status ? `HTTP ${result.status}` : 'Transport error'));
    }
    return true;
  }
}
