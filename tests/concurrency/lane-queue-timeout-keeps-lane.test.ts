/**
 * A lane serializes the messages of one conversation (one WebSocket, one
 * Telegram chat). Its timeout rejected the caller AND freed the lane while
 * the timed-out task kept running, so the next queued turn started on the
 * same agent concurrently (WS `chat` > 120 s; a channel turn between the
 * 120 s lane default and its 180 s turn timeout). Separately, a failing
 * non-idempotent task with `retries` was re-run anyway (no `break`).
 */
import { describe, expect, it } from 'vitest';
import { LaneQueue } from '../../src/concurrency/lane-queue.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('lane queue timeouts keep the lane serialized', () => {
  it('does not start the next serial task before the timed-out one has finished', async () => {
    const queue = new LaneQueue({ defaultTimeout: 50 });
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const task = (name: string, ms: number) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      events.push(`${name}:start`);
      await sleep(ms);
      events.push(`${name}:end`);
      active--;
      return name;
    };

    const first = queue.enqueue('ws:conn1', task('chat1', 200));
    const second = queue.enqueue('ws:conn1', task('chat2', 10));
    await expect(first).rejects.toThrow(/timed out/);
    await expect(second).resolves.toBe('chat2');

    expect(maxActive).toBe(1);
    expect(events).toEqual(['chat1:start', 'chat1:end', 'chat2:start', 'chat2:end']);
  });

  it('runs a failing non-idempotent task once even with retries', async () => {
    const queue = new LaneQueue({ defaultTimeout: 1000 });
    let calls = 0;
    await expect(queue.enqueue('lane', async () => {
      calls++;
      throw new Error('boom');
    }, { retries: 2, idempotent: false })).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });

  it('still retries an idempotent task (witness)', async () => {
    const queue = new LaneQueue({ defaultTimeout: 1000 });
    let calls = 0;
    await expect(queue.enqueue('lane', async () => {
      calls++;
      if (calls < 3) throw new Error('flaky');
      return 'ok';
    }, { retries: 2, idempotent: true, retryDelay: 1 })).resolves.toBe('ok');
    expect(calls).toBe(3);
  });
});
