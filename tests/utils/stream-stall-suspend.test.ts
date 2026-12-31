import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmStallError, withStallGuard } from '../../src/utils/stream-stall-guard.js';

afterEach(() => vi.useRealTimers());

describe('local stall budgets count awake time', () => {
  it('ignores a five-minute clock jump while waiting, then accepts the token', async () => {
    vi.useFakeTimers();
    let clock = 0;
    let deliver!: (value: IteratorResult<string>) => void;
    const source = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(resolve => { deliver = resolve; }), return: async () => ({ done: true as const, value: undefined }) }) };
    const guarded = withStallGuard(source, 100, { suspendAware: true, now: () => clock });
    let state = 'pending';
    const waiting = guarded.next().then(value => { state = 'token'; return value; }, () => { state = 'stalled'; return undefined; });
    clock = 300000;
    await vi.advanceTimersByTimeAsync(100);
    expect(state).toBe('pending');
    deliver({ done: false, value: 'awake' });
    expect(await waiting).toEqual({ done: false, value: 'awake' });
    await guarded.return();
  });

  it('still rejects a genuinely silent local stream within its active-time budget', async () => {
    vi.useFakeTimers();
    const source = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => {}), return: async () => ({ done: true as const, value: undefined }) }) };
    const guarded = withStallGuard(source, 100, { suspendAware: true });
    const waiting = expect(guarded.next()).rejects.toBeInstanceOf(LlmStallError);
    await vi.advanceTimersByTimeAsync(100); await waiting;
  });

  it('a hung iterator.return cannot keep a timed-out turn stuck', async () => {
    const source = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<string>>(() => {}), return: () => new Promise<IteratorResult<string>>(() => {}) }) };
    const outcome = await Promise.race([
      withStallGuard(source, 20).next().catch(error => error),
      new Promise(resolve => setTimeout(() => resolve('still stuck'), 200)),
    ]);
    expect(outcome).toBeInstanceOf(LlmStallError);
  });
});
