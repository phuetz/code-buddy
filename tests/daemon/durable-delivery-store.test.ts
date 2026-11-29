import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DurableDeliveryStore, durableDeliveryId } from '../../src/daemon/durable-delivery-store.js';

const stores: DurableDeliveryStore[] = [];
function open(dir: string): DurableDeliveryStore {
  const store = new DurableDeliveryStore(dir);
  stores.push(store);
  return store;
}
function directory(): string { return mkdtempSync(join(process.env.HOME!, 'durable-')); }
const item = { runId: 'run-1', target: 'webhook:fixture', messageIndex: 0, payload: 'hello', authorization: 'cron-config' };
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

describe('durable delivery storage primitive', () => {
  it.runIf(process.platform === 'win32')('journals obligations and locks a long Windows path', () => {
    const component = 'nested-directory-'.repeat(6);
    const store = open(join(directory(), component, component, component));
    const [id] = store.accept([item]);
    store.acquireWorker();
    expect(store.get(id!)).toMatchObject({ payload: item.payload });
  });
  it('persists distinct targets and deduplicates identical obligations', () => {
    const dir = directory();
    const store = open(dir);
    const [id, other] = store.accept([item, { ...item, target: 'channel:fixture' }]);
    expect(id).toBe(durableDeliveryId(item.runId, item.target, 0));
    expect(other).not.toBe(id);
    expect(store.accept([item])).toEqual([id]);
    expect(open(dir).get(id!)).toMatchObject({ payload: 'hello', state: 'pending', attempts: 0 });
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'obligations.sqlite')).mode & 0o777).toBe(0o600);
    }
  });
  it('rolls back a fan-out when an existing identity has different content', () => {
    const store = open(directory());
    store.accept([item]);
    const other = { ...item, target: 'another' };
    expect(() => store.accept([other, { ...item, payload: 'changed' }])).toThrow('Conflicting');
    expect(store.get(durableDeliveryId(other.runId, other.target, 0))).toBeUndefined();
  });
  it('refuses capacity overflow without losing or partly accepting obligations', () => {
    const store = new DurableDeliveryStore(directory(), { maxItems: 1 });
    stores.push(store);
    const [id] = store.accept([item]);
    const other = { ...item, target: 'another' };
    expect(() => store.accept([other])).toThrow('capacity exceeded');
    expect(store.get(id!)).toMatchObject({ state: 'pending', payload: 'hello' });
    expect(store.get(durableDeliveryId(other.runId, other.target, 0))).toBeUndefined();
  });
  it('retires terminal records under capacity pressure and keeps blocked records', () => {
    const store = new DurableDeliveryStore(directory(), { maxItems: 2 });
    stores.push(store);
    const [first, second] = store.accept([item, { ...item, target: 'other' }]);
    store.acquireWorker();
    const one = store.claim(0)!;
    store.finish(one.id, 'blocked', 0, 'HTTP 403');
    const two = store.claim(0)!;
    store.finish(two.id, 'dead', 0, 'HTTP 404');
    store.accept([{ ...item, target: 'third' }]);
    expect(store.get(one.id)).toMatchObject({ state: 'blocked', reason: 'HTTP 403' });
    expect(store.get(two.id)).toBeUndefined();
    expect(first).not.toBe(second);
  });
  it('does not retire an existing identity that belongs to the accepted fan-out', () => {
    const store = new DurableDeliveryStore(directory(), { maxItems: 1 });
    stores.push(store);
    const [id] = store.accept([item]);
    store.acquireWorker();
    store.claim(0);
    store.finish(id!, 'sent');
    expect(() => store.accept([item, { ...item, target: 'second' }])).toThrow('capacity exceeded');
    expect(store.get(id!)).toMatchObject({ state: 'sent', payload: 'hello' });
  });
  it('continues accepting after the default ten-thousand-item limit when an item is terminal', () => {
    const store = open(directory());
    const batch = Array.from({ length: 10_000 }, (_, index) => ({ ...item, target: `fixture:${index}` }));
    store.accept(batch);
    store.acquireWorker();
    const terminal = store.claim(0)!;
    store.finish(terminal.id, 'sent');
    const [next] = store.accept([{ ...item, target: 'fixture:10000' }]);
    expect(store.get(terminal.id)).toBeUndefined();
    expect(store.get(next!)).toMatchObject({ state: 'pending' });
  }, 20_000);
  it('requires an exclusive worker and recovers interrupted claims', () => {
    const dir = directory();
    const first = open(dir);
    const second = open(dir);
    const [id] = first.accept([item]);
    expect(() => second.claim(0)).toThrow('lock required');
    first.acquireWorker();
    expect(() => second.acquireWorker()).toThrow();
    expect(first.claim(0)).toMatchObject({ id, state: 'sending', attempts: 1 });
    first.close();
    stores.splice(stores.indexOf(first), 1);
    second.acquireWorker();
    expect(second.recoverSending()).toBe(1);
    expect(second.claim(0)).toMatchObject({ id, state: 'sending', attempts: 2 });
    second.finish(id!, 'retry', 500);
    expect(second.claim(499)).toBeUndefined();
    expect(second.claim(500)).toMatchObject({ id, attempts: 3 });
    second.finish(id!, 'sent');
    expect(second.get(id!)?.state).toBe('sent');
    expect(second.claim(1000)).toBeUndefined();
  });
  it('restricts a claim to a target prefix without touching other obligations', () => {
    const store = open(directory());
    const [channel, webhook] = store.accept([
      { ...item, target: 'channel:webchat:broadcast' },
      { ...item, target: 'webhook:http://127.0.0.1/hook' },
    ]);
    store.acquireWorker();
    expect(store.claim(0, 'webhook:')).toMatchObject({ id: webhook, state: 'sending', attempts: 1 });
    expect(store.claim(0, 'webhook:')).toBeUndefined();
    expect(store.get(channel!)).toMatchObject({ state: 'pending', attempts: 0 });
    expect(store.claim(0)).toMatchObject({ id: channel, state: 'sending', attempts: 1 });
  });
  it('refuses corrupt storage without replacing its bytes', () => {
    const dir = directory();
    const path = join(dir, 'obligations.sqlite');
    const original = new DurableDeliveryStore(dir);
    original.accept([item]);
    original.close();
    const complete = readFileSync(path);
    expect(complete.length).toBeGreaterThan(100);
    writeFileSync(path, complete.subarray(0, 100));
    const before = readFileSync(path);
    expect(() => new DurableDeliveryStore(dir)).toThrow();
    expect(readFileSync(path)).toEqual(before);
  });
});
