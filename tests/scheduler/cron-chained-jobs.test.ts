import fs from 'fs';
import os from 'os';
import path from 'path';
import { CronScheduler, type CronJob } from '../../src/scheduler/cron-scheduler.js';

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cron-chain-test-'));
}

describe('CronScheduler chained jobs', () => {
  let tmpDir: string;
  let scheduler: CronScheduler;

  beforeEach(async () => {
    tmpDir = makeTmpDir();
    scheduler = new CronScheduler({
      persistPath: path.join(tmpDir, 'jobs.json'),
      historyPath: path.join(tmpDir, 'runs'),
    });
    await scheduler.loadFromDisk();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('runs the chained `then` job after the parent succeeds', async () => {
    const order: string[] = [];
    scheduler.setTaskExecutor(async (job: CronJob) => {
      order.push(job.name);
      return { ok: true };
    });

    const second = await scheduler.addJob({
      name: 'second',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'b' },
    });
    const first = await scheduler.addJob({
      name: 'first',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'a' },
      then: second.id,
    });

    await scheduler.runJobNow(first.id);

    expect(order).toEqual(['first', 'second']);
    const secondHistory = await scheduler.getRunHistory(second.id);
    expect(secondHistory).toHaveLength(1);
    expect(secondHistory[0]?.status).toBe('success');
  });

  it.each([false, true])('propagates scheduled accounting=%s through a manual chain', async (countAsScheduled) => {
    const order: string[] = [];
    scheduler.setTaskExecutor(async (job, input) => {
      order.push(`${job.name}:${input ?? '-'}`);
      return { output: job.name };
    });
    const makeJob = (name: string, then?: string) => scheduler.addJob({
      name, type: 'every', schedule: { every: 3_600_000 },
      task: { type: 'message', message: name }, maxRuns: 1, then,
    });
    const leaf = await makeJob('leaf');
    const child = await makeJob('child', leaf.id);
    const parent = await makeJob('parent', child.id);
    const jobs = [parent, child, leaf];
    const deadlines = jobs.map((job) => job.nextRunAt?.getTime());

    await scheduler.runJobNow(parent.id, undefined, { countAsScheduled });
    expect(order).toEqual(['parent:-', 'child:parent', 'leaf:child']);
    for (const [index, job] of jobs.entries()) {
      expect(job.runCount).toBe(countAsScheduled ? 1 : 0);
      expect(job.enabled).toBe(!countAsScheduled);
      expect(job.status).toBe(countAsScheduled ? 'completed' : 'active');
      if (!countAsScheduled) expect(job.nextRunAt?.getTime()).toBe(deadlines[index]);
      expect(await scheduler.getRunHistory(job.id)).toHaveLength(1);
    }
    const reloaded = new CronScheduler({ persistPath: path.join(tmpDir, 'jobs.json'), historyPath: path.join(tmpDir, 'runs') });
    await reloaded.loadFromDisk();
    for (const [index, job] of jobs.entries()) {
      const persisted = reloaded.getJob(job.id)!;
      expect(persisted.runCount).toBe(countAsScheduled ? 1 : 0);
      expect(persisted.enabled).toBe(!countAsScheduled);
      if (!countAsScheduled) expect(persisted.nextRunAt?.getTime()).toBe(deadlines[index]);
    }
  });

  it('counts the target of a scheduled chain', async () => {
    const executed: string[] = [];
    scheduler.setTaskExecutor(async (job) => { executed.push(job.name); return 'ok'; });
    const child = await scheduler.addJob({ name: 'child', type: 'every', schedule: { every: 3_600_000 }, task: { type: 'message', message: 'c' }, maxRuns: 1 });
    const parent = await scheduler.addJob({ name: 'parent', type: 'cron', schedule: { cron: '0 * * * *', timezone: 'UTC' }, task: { type: 'message', message: 'p' }, then: child.id, maxRuns: 1 });
    parent.nextRunAt = new Date(Date.now() - 1_000);
    await (scheduler as unknown as { tick(): Promise<void> }).tick();
    expect(executed).toEqual(['parent', 'child']);
    expect(parent.runCount).toBe(1);
    expect(child.runCount).toBe(1);
    expect(child.enabled).toBe(false);
  });

  it('does not chain when the parent job fails', async () => {
    const order: string[] = [];
    scheduler.setTaskExecutor(async (job: CronJob) => {
      order.push(job.name);
      if (job.name === 'parent') {
        throw new Error('parent failed');
      }
      return { ok: true };
    });

    const child = await scheduler.addJob({
      name: 'child',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'c' },
    });
    const parent = await scheduler.addJob({
      name: 'parent',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'p' },
      then: child.id,
    });

    const run = await scheduler.runJobNow(parent.id);
    expect(run?.status).toBe('error');
    expect(order).toEqual(['parent']);
    expect(await scheduler.getRunHistory(child.id)).toHaveLength(0);
  });

  it('resolves a chain target by id prefix', async () => {
    const order: string[] = [];
    scheduler.setTaskExecutor(async (job: CronJob) => {
      order.push(job.name);
      return { ok: true };
    });

    const next = await scheduler.addJob({
      name: 'next',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'n' },
    });
    const head = await scheduler.addJob({
      name: 'head',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'h' },
      then: next.id.slice(0, 8),
    });

    await scheduler.runJobNow(head.id);
    expect(order).toEqual(['head', 'next']);
  });

  it('stops cleanly when the chain target is missing (logs, no throw)', async () => {
    const order: string[] = [];
    scheduler.setTaskExecutor(async (job: CronJob) => {
      order.push(job.name);
      return { ok: true };
    });

    const orphan = await scheduler.addJob({
      name: 'orphan',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'o' },
      then: 'does-not-exist',
    });

    const run = await scheduler.runJobNow(orphan.id);
    expect(run?.status).toBe('success');
    expect(order).toEqual(['orphan']);
  });

  it('caps cyclic chains at the depth limit', async () => {
    let runs = 0;
    scheduler.setTaskExecutor(async () => {
      runs += 1;
      return { ok: true };
    });

    // a → b → a forms a cycle; the depth cap (10) must terminate it.
    const a = await scheduler.addJob({
      name: 'a',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'a' },
    });
    const b = await scheduler.addJob({
      name: 'b',
      type: 'at',
      schedule: { at: '2099-01-01T00:00:00.000Z' },
      task: { type: 'message', message: 'b' },
      then: a.id,
    });
    await scheduler.updateJob(a.id, {});
    // updateJob can't set `then` (not in its Pick), so set it directly on the
    // in-memory job to form the cycle, mirroring a persisted cyclic config.
    (scheduler.getJob(a.id) as CronJob).then = b.id;

    await scheduler.runJobNow(a.id);

    // Bounded: the cycle terminates rather than running forever.
    expect(runs).toBeGreaterThan(0);
    expect(runs).toBeLessThanOrEqual(11); // initial run + at most MAX_CHAIN_DEPTH
  });
});
