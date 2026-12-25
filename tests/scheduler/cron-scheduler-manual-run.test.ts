import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cron-manual-run-test-'));
}

describe('CronScheduler manual runs', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('preserves the scheduled occurrence and quota after a manual run', async () => {
    const scheduler = new CronScheduler({
      persistPath: path.join(tmpDir, 'jobs.json'),
      historyPath: path.join(tmpDir, 'runs'),
    });
    const job = await scheduler.addJob({
      name: 'Hourly', type: 'every', schedule: { every: 3_600_000 },
      task: { type: 'message', message: 'test' }, maxRuns: 1,
    });
    const nextRun = job.nextRunAt?.getTime();
    const run = await scheduler.runJobNow(job.id);
    expect(run?.status).toBe('success');
    expect(job.runCount).toBe(0);
    expect(job.enabled).toBe(true);
    expect(job.nextRunAt?.getTime()).toBe(nextRun);
  });

  it('can explicitly count a manual run against the quota', async () => {
    const scheduler = new CronScheduler({ persistPath: path.join(tmpDir, 'jobs.json'), historyPath: path.join(tmpDir, 'runs') });
    const job = await scheduler.addJob({ name: 'Hourly', type: 'every', schedule: { every: 3_600_000 }, task: { type: 'message', message: 'test' }, maxRuns: 1 });
    await scheduler.runJobNow(job.id, undefined, { countAsScheduled: true });
    expect(job.runCount).toBe(1);
    expect(job.enabled).toBe(false);
    expect(job.status).toBe('completed');
  });

  it('keeps the deadline through restart and consumes the scheduled run once', async () => {
    vi.useFakeTimers();
    try {
      const config = { persistPath: path.join(tmpDir, 'jobs.json'), historyPath: path.join(tmpDir, 'runs') };
      const first = new CronScheduler(config);
      const job = await first.addJob({ name: 'Hourly', type: 'every', schedule: { every: 3_600_000 }, task: { type: 'message', message: 'test' }, maxRuns: 1 });
      const deadline = job.nextRunAt?.getTime();
      await first.runJobNow(job.id);
      const restarted = new CronScheduler(config);
      const execute = vi.fn(async () => 'ok');
      const execution = vi.spyOn(restarted as unknown as { executeJob: (...args: never[]) => Promise<unknown> }, 'executeJob');
      await restarted.start(execute);
      const loaded = restarted.getJob(job.id)!;
      expect(loaded.nextRunAt?.getTime()).toBe(deadline);
      await vi.advanceTimersByTimeAsync(3_600_000);
      await execution.mock.results[0]?.value;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(loaded.runCount).toBe(1);
      expect(loaded.enabled).toBe(false);
      await restarted.stop();
    } finally { vi.useRealTimers(); }
  });

  it('does not overwrite scheduled accounting when a manual run finishes later', async () => {
    const scheduler = new CronScheduler({ persistPath: path.join(tmpDir, 'jobs.json'), historyPath: path.join(tmpDir, 'runs') });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const execute = vi.fn().mockImplementationOnce(async () => { await blocked; return 'manual'; }).mockResolvedValue('scheduled');
    scheduler.setTaskExecutor(execute);
    const job = await scheduler.addJob({ name: 'Hourly', type: 'every', schedule: { every: 3_600_000 }, task: { type: 'message', message: 'test' }, maxRuns: 1 });
    const manual = scheduler.runJobNow(job.id);
    const internal = scheduler as unknown as { executeJob(job: typeof job): Promise<unknown> };
    await internal.executeJob(job);
    release();
    await manual;
    expect(job.runCount).toBe(1);
    expect(job.status).toBe('completed');
    expect(job.enabled).toBe(false);
  });

  it('preserves the deadline and retry state on manual failure', async () => {
    const scheduler = new CronScheduler({ persistPath: path.join(tmpDir, 'jobs.json'), historyPath: path.join(tmpDir, 'runs') });
    scheduler.setTaskExecutor(async () => { throw new Error('failure'); });
    const job = await scheduler.addJob({ name: 'Hourly', type: 'every', schedule: { every: 3_600_000 }, task: { type: 'message', message: 'test' }, maxRuns: 1 });
    const deadline = job.nextRunAt?.getTime();
    expect((await scheduler.runJobNow(job.id))?.status).toBe('error');
    expect(job.nextRunAt?.getTime()).toBe(deadline);
    expect(job.lastRunAt).toBeUndefined();
    expect(job.nextRetryAt).toBeUndefined();
    expect(job.runCount).toBe(0);
  });

  it('persists run history when runJobNow is used before start()', async () => {
    const scheduler = new CronScheduler({
      persistPath: path.join(tmpDir, 'jobs.json'),
      historyPath: path.join(tmpDir, 'runs'),
    });

    await scheduler.loadFromDisk();
    const job = await scheduler.addJob({
      name: 'Manual smoke',
      type: 'at',
      schedule: { at: '2030-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'hello from cron' },
    });

    const run = await scheduler.runJobNow(job.id);

    expect(run?.status).toBe('success');
    expect(run?.result).toEqual({ executed: true, task: job.task });
    const history = await scheduler.getRunHistory(job.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.id).toBe(run?.id);
  });
});

describe('répétition après échec de persistance', () => {
  it.each([false, true])('replanifie après rejet, échéance dépassée : %s', async (overdue) => {
    vi.useFakeTimers();
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
    const dir = makeTmpDir();
    const scheduler = new CronScheduler({ persistPath: path.join(dir, 'jobs.json'), historyPath: path.join(dir, 'runs') });
    try {
      const job = await scheduler.addJob({ name: 'repeat', type: 'every', schedule: { every: 1000 }, task: { type: 'message', message: 'test' } });
      const internal = scheduler as unknown as { executeJob: (job: typeof job) => Promise<unknown>; scheduleJob: (job: typeof job) => void };
      const execute = vi.spyOn(internal, 'executeJob').mockImplementation(async (current) => {
        current.lastRunAt = new Date();
        if (execute.mock.calls.length === 1) throw new Error('history refused');
        return null;
      });
      await scheduler.start();
      if (overdue) {
        const loaded = scheduler.getJob(job.id)!;
        loaded.createdAt = new Date(Date.now() - 1000);
        internal.scheduleJob(loaded);
      }
      await vi.advanceTimersByTimeAsync(overdue ? 1000 : 2000);
      expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await scheduler.stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
