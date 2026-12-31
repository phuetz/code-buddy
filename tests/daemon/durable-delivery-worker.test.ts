import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurableDeliveryStore } from '../../src/daemon/durable-delivery-store.js';
import { DurableDeliveryWorker, type DeliveryAttemptResult } from '../../src/daemon/durable-delivery-worker.js';

const stores: DurableDeliveryStore[] = [];
function setup(results: DeliveryAttemptResult[], maxAttempts = 5) {
  const store = new DurableDeliveryStore(mkdtempSync(join(process.env.HOME!, 'worker-')));
  stores.push(store);
  const [id] = store.accept([{ runId: 'run', target: 'fixture', messageIndex: 0, payload: 'body', authorization: 'cron' }]);
  store.acquireWorker();
  let time = 0;
  const send = vi.fn(async () => results.shift() ?? { success: false });
  const enabled = vi.fn(() => true);
  const authorize = vi.fn(async () => true);
  const worker = new DurableDeliveryWorker(store, { send, enabled, authorize, maxAttempts, now: () => time, random: () => 0 });
  return { store, id: id!, worker, send, enabled, authorize, setTime: (value: number) => { time = value; } };
}
afterEach(() => { for (const store of stores.splice(0)) store.close(); });
describe('durable delivery worker primitive', () => {
  it('retries 503 and marks sent only after a confirmed success', async () => {
    const t = setup([{ success: false, status: 503 }, { success: true, status: 200 }]);
    await t.worker.processOne();
    expect(t.store.get(t.id)).toMatchObject({ state: 'retry', attempts: 1, nextAttempt: 1000 });
    t.setTime(999); expect(await t.worker.processOne()).toBe(false);
    t.setTime(1000); await t.worker.processOne();
    expect(t.store.get(t.id)).toMatchObject({ state: 'sent', attempts: 2 });
    expect(t.send).toHaveBeenCalledTimes(2);
  });
  it('never trusts a success flag paired with HTTP 503', async () => {
    const t = setup([{ success: true, status: 503 }]);
    await t.worker.processOne();
    expect(t.store.get(t.id)?.state).toBe('retry');
  });
  it('honors bounded Retry-After and stops after the configured attempts', async () => {
    const t = setup([{ success: false, status: 429, retryAfterMs: 10_000_000 }], 2);
    await t.worker.processOne();
    expect(t.store.get(t.id)).toMatchObject({ state: 'retry', nextAttempt: 3_600_000 });
    t.setTime(3_600_000); await t.worker.processOne();
    expect(t.store.get(t.id)).toMatchObject({ state: 'dead', attempts: 2 });
  });
  it.each([[401, 'blocked'], [403, 'blocked'], [404, 'dead']] as const)('classifies %i as %s', async (status, state) => {
    const t = setup([{ success: false, status }]);
    await t.worker.processOne();
    expect(t.store.get(t.id)?.state).toBe(state);
  });
  it('blocks a denied authorization and does not send when disabled', async () => {
    const t = setup([{ success: true }]);
    t.enabled.mockReturnValueOnce(false);
    expect(await t.worker.processOne()).toBe(false);
    t.authorize.mockResolvedValueOnce(false);
    await t.worker.processOne();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.store.get(t.id)?.state).toBe('blocked');
  });
  it('does not spend an attempt if disabled during authorization', async () => {
    const t = setup([{ success: true }]);
    t.enabled.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await t.worker.processOne()).toBe(false);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.store.get(t.id)).toMatchObject({ state: 'retry', attempts: 0 });
  });
  it('bounds repeated interrupted sends instead of attempting indefinitely', async () => {
    const t = setup([{ success: true }], 1);
    expect(t.store.claim(0)).toMatchObject({ state: 'sending', attempts: 1 });
    expect(t.store.recoverSending()).toBe(1);
    await t.worker.processOne();
    expect(t.send).not.toHaveBeenCalled();
    expect(t.store.get(t.id)).toMatchObject({ state: 'dead', reason: 'Retry limit reached after interruption' });
  });
});
