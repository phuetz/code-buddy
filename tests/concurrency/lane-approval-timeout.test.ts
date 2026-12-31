import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LaneQueue } from '../../src/concurrency/lane-queue.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetPermissionModeManager } from '../../src/security/permission-modes.js';

describe('human approval is outside the lane execution budget', () => {
  let service: ConfirmationService;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    resetPermissionModeManager();
    service = new ConfirmationService();
  });

  afterEach(() => {
    service.dispose();
    resetPermissionModeManager();
    vi.useRealTimers();
  });

  it('keeps a confirmation pending beyond 300 seconds without pausing another lane', async () => {
    const queue = new LaneQueue({ defaultTimeout: 300_000 });
    let approve!: (value: { confirmed: boolean }) => void;
    service.setInteractiveBridge(() => new Promise(resolve => { approve = resolve; }));
    let state = 'pending';
    const waiting = queue.enqueue('human', () => service.requestConfirmation({
      operation: 'Edit file', filename: 'review.txt', forcePrompt: true,
    })).then(result => { state = 'completed'; return result; }, error => { state = 'failed'; throw error; });
    // Attach a rejection handler before advancing time: a regression must fail
    // an assertion rather than leave an unhandled rejection in the runner.
    const outcome = waiting.catch(error => error as Error);
    const unrelated = queue.enqueue('other', () => new Promise(resolve => setTimeout(resolve, 400_000)))
      .catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(600_000);
    try {
      expect(state).toBe('pending');
      expect(await unrelated).toBeInstanceOf(Error);
      expect((await unrelated as Error).message).toContain('timed out after 300000ms');
    } finally {
      approve({ confirmed: true });
    }
    expect(await outcome).toMatchObject({ confirmed: true });
    expect(state).toBe('completed');
  });

  it('resumes the remaining execution budget after review, rather than renewing it', async () => {
    const queue = new LaneQueue({ defaultTimeout: 100 });
    let approve!: (value: { confirmed: boolean }) => void;
    service.setInteractiveBridge(() => new Promise(resolve => { approve = resolve; }));
    const result = queue.enqueue('one', async () => {
      await new Promise(resolve => setTimeout(resolve, 40));
      await service.requestConfirmation({ operation: 'Edit file', filename: 'review.txt', forcePrompt: true });
      await new Promise(resolve => setTimeout(resolve, 80));
      return 'executed';
    }).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(600_000);
    approve({ confirmed: true });
    await vi.advanceTimersByTimeAsync(59);
    let settled = false;
    void result.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(21);
    expect(await result).toBeInstanceOf(Error);
    expect((await result as Error).message).toContain('timed out after 100ms');
  });
});
