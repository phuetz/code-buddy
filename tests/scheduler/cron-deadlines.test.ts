import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CronScheduler, type CronJob, type ScheduleType } from '../../src/scheduler/cron-scheduler.js';

const minute = 60000;
const start = Date.UTC(2030, 0, 1, 8, 59);
let dir: string;
let file: string;
let daemon: CronScheduler;
let peer: CronScheduler;
const tick = (cron: CronScheduler) => (cron as unknown as { tick(): Promise<void> }).tick();
const spec = (type: ScheduleType) => ({
  type, name: 'first', task: { type: 'message' as const },
  schedule: type === 'at' ? { at: new Date(start + minute).toISOString() }
    : type === 'cron' ? { cron: '* * * * *' } : { every: minute },
});
const fail = async () => { throw new Error('test failure'); };
const types = ['cron', 'every', 'at'] as const;
beforeEach(() => {
  vi.useFakeTimers({ now: start });
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
  dir = mkdtempSync(join(tmpdir(), 'cron-date-'));
  file = join(dir, 'jobs.json');
  const config = { persistPath: file, historyPath: join(dir, 'runs'), defaultTimezone: 'UTC', tickIntervalMs: 86400000 };
  daemon = new CronScheduler(config);
  peer = new CronScheduler(config);
});
afterEach(async () => {
  await Promise.all([daemon.stop(), peer.stop()]);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it.each(['rename', 'manual failure', 'missing date'])('keeps the live cron minute after restart and peer %s', async event => {
  const job = await peer.addJob({ ...spec('cron'), schedule: { cron: '0 9 * * *' } });
  if (event === 'missing date') {
    const rows = JSON.parse(readFileSync(file, 'utf8'));
    delete rows[0].nextRunAt;
    writeFileSync(file, JSON.stringify(rows));
  }
  vi.setSystemTime(start + 300 * minute);
  const execute = vi.fn(async () => 'ok');
  await daemon.start(execute);
  const tomorrow = start + 1441 * minute;
  expect(daemon.getJob(job.id)?.nextRunAt?.getTime()).toBe(tomorrow);
  if (event === 'manual failure') {
    peer.setTaskExecutor(fail);
    expect((await peer.runJobNow(job.id))?.status).toBe('error');
  } else await peer.updateJob(job.id, { name: 'second' });
  await tick(daemon);
  expect(execute).not.toHaveBeenCalled();
  expect(daemon.getJob(job.id)?.nextRunAt?.getTime()).toBe(tomorrow);
  vi.setSystemTime(tomorrow);
  await tick(daemon);
  expect(execute).toHaveBeenCalledOnce();
});

it.each(types)('shares, rearms and consumes a scheduled retry for %s', async type => {
  const { id } = await daemon.addJob(spec(type));
  const execute = vi.fn(fail);
  await daemon.start(execute);
  const runs = vi.spyOn(daemon as unknown as { executeJob(): Promise<unknown> }, 'executeJob');
  for (const delay of [minute, minute]) {
    await vi.advanceTimersByTimeAsync(delay);
    await tick(daemon);
    await runs.mock.results.at(-1)?.value;
  }
  expect(execute).toHaveBeenCalledTimes(2);
  const retry = start + 7 * minute;
  const job = daemon.getJob(id)!;
  expect(job.nextRetryAt?.getTime()).toBe(retry);
  expect(job.nextRunAt?.getTime()).toBe(retry);
  const other = vi.fn(async () => 'ok');
  await peer.start(other);
  expect(peer.getJob(id)?.nextRunAt?.getTime()).toBe(retry);
  await peer.updateJob(id, { name: 'changed' });
  await vi.advanceTimersByTimeAsync(4 * minute);
  await tick(peer);
  await tick(daemon);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(other).not.toHaveBeenCalled();
  await daemon.stop();
  await vi.advanceTimersByTimeAsync(minute);
  await tick(peer);
  expect(other).toHaveBeenCalledOnce();
  await peer.stop();
  expect(peer.getJob(id)?.nextRetryAt).toBeUndefined();
  expect(peer.getJob(id)?.runCount).toBe(1);
});

it.each(['at', 'backoff'])('keeps a peer change to %s between tick and admission', async event => {
  const { id } = await peer.addJob(spec('cron'));
  const execute = vi.fn(async () => 'ok');
  await daemon.start(execute);
  vi.setSystemTime(start + minute);
  const storage = daemon as unknown as { dispatchDue(job: CronJob): Promise<boolean> };
  const dispatch = storage.dispatchDue.bind(daemon);
  const next = new Date(Date.now() + 5 * minute);
  vi.spyOn(storage, 'dispatchDue').mockImplementationOnce(async job => {
    if (event === 'at') {
      await peer.updateJob(id, { type: 'at', schedule: { at: next.toISOString() } });
      vi.setSystemTime(next.getTime() + 1);
    }
    else {
      peer.setTaskExecutor(fail);
      for (let i = 0; i < 2; i++) await peer.runJobNow(id, undefined, { countAsScheduled: true });
    }
    return dispatch(job);
  });
  await tick(daemon);
  expect(execute).not.toHaveBeenCalled();
  expect(daemon.getJob(id)?.nextRunAt).toEqual(next);
});

it('discovers additions during a long cron run without repeating it', async () => {
  const job = await peer.addJob(spec('cron'));
  const gate = Promise.withResolvers<void>();
  const execute = vi.fn(async (row: CronJob) => { if (row.id === job.id) await gate.promise; });
  await daemon.start(execute);
  vi.setSystemTime(start + minute);
  const pending = tick(daemon);
  try {
    expect(execute).toHaveBeenCalledOnce();
    const added = await peer.addJob({ ...spec('every'), schedule: { every: 100 }, maxRuns: 1 });
    await tick(daemon);
    expect(daemon.getJob(added.id)).toBeDefined();
    await vi.advanceTimersByTimeAsync(101);
    expect(execute.mock.calls.map(([row]) => row.id)).toEqual([job.id, added.id]);
  } finally { gate.resolve(); await pending; }
});

it.each(types)('diagnoses an unschedulable active %s on disk', async type => {
  const job = await peer.addJob(spec(type));
  writeFileSync(file, JSON.stringify([{ ...job, schedule: {}, nextRunAt: undefined }]));
  await daemon.start();
  expect(daemon.getJob(job.id)).toMatchObject({ status: 'error', lastError: expect.any(String) });
});

it('shows a diagnostic if an admitted one-shot cannot save its result', async () => {
  const job = await daemon.addJob(spec('at'));
  daemon.on('error', () => {});
  await daemon.start(async () => 'ok');
  const storage = daemon as unknown as { persistJobs(): Promise<void> };
  vi.spyOn(storage, 'persistJobs').mockRejectedValueOnce(new Error('refused'));
  await vi.advanceTimersByTimeAsync(minute);
  await vi.waitFor(() => expect(job.lastError).toMatch(/save|refused/i));
  expect(job.nextRunAt).toBeUndefined();
});

it.each(types)('an overdue retry survives restart and metadata changes for %s', async type => {
  const { id } = await peer.addJob(spec(type));
  peer.setTaskExecutor(fail);
  vi.setSystemTime(start + minute);
  await peer.runJobNow(id, undefined, { countAsScheduled: true });
  vi.setSystemTime(start + 3 * minute + 1);
  await peer.updateJob(id, { name: 'changed' });
  const execute = vi.fn(async () => 'ok');
  await daemon.start(execute);
  await tick(daemon);
  await daemon.stop();
  expect(execute).toHaveBeenCalledOnce();
  expect(daemon.getJob(id)?.runCount).toBe(1);
  expect(daemon.getJob(id)?.nextRetryAt).toBeUndefined();
});

it.each([1, 3])('honours maxRuns changed to %i by a peer during execution', async limit => {
  const { id } = await peer.addJob({ ...spec('cron'), maxRuns: limit === 1 ? 3 : 1 });
  const execute = vi.fn(async () => { await peer.updateJob(id, { maxRuns: limit }); });
  await daemon.start(execute);
  vi.setSystemTime(start + minute);
  await tick(daemon);
  await peer.loadFromDisk();
  expect(peer.getJob(id)).toMatchObject({
    runCount: 1, maxRuns: limit, enabled: limit > 1, status: limit === 1 ? 'completed' : 'active',
  });
  vi.setSystemTime(start + 2 * minute);
  await tick(daemon);
  expect(execute).toHaveBeenCalledTimes(limit === 1 ? 1 : 2);
});

// A peer edits the job while its retry runs: the outcome of that retry still counts.
const reviseDuringRetry = async (
  type: ScheduleType, outcome: 'success' | 'error', revise: (id: string) => Promise<unknown>, maxRuns = 5,
) => {
  const { id } = await peer.addJob({ ...spec(type), ...(type === 'cron' ? { schedule: { cron: '0 9 * * *' } } : {}), maxRuns });
  peer.setTaskExecutor(fail);
  vi.setSystemTime(start + minute);
  await peer.runJobNow(id, undefined, { countAsScheduled: true });
  expect(peer.getJob(id)?.nextRetryAt?.getTime()).toBe(start + 2 * minute);
  vi.setSystemTime(start + 2 * minute);
  peer.setTaskExecutor(async () => {
    await revise(id);
    if (outcome === 'error') throw new Error('second failure');
  });
  await peer.runJobNow(id, undefined, { countAsScheduled: true });
  await peer.loadFromDisk();
  return peer.getJob(id)!;
};

it.each(types.flatMap(type => ['raise', 'lower', 'pause', 'resume'].map(edit => [type, edit] as const)))(
  'a successful %s retry clears its backoff despite a concurrent %s', async (type, edit) => {
    const job = await reviseDuringRetry(type, 'success', id => edit === 'pause' ? daemon.pauseJob(id)
      : edit === 'resume' ? daemon.resumeJob(id) : daemon.updateJob(id, { maxRuns: edit === 'raise' ? 9 : 3 }));
    expect(job.nextRetryAt).toBeUndefined();
    expect(job.backoffLevel ?? 0).toBe(0);
    expect(job.runCount).toBe(1);
    if (edit === 'pause') expect(job).toMatchObject({ status: 'paused', enabled: false });
    else if (type === 'at') expect(job.nextRunAt).toBeUndefined();
    else expect(job.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    if (type === 'at' && (edit === 'raise' || edit === 'lower')) {
      expect(job).toMatchObject({ status: 'completed', enabled: false });
      expect(job.lastError ?? '').not.toMatch(/deadline/i);
    }
    const again = vi.fn(async () => 'ok');
    if (edit === 'pause') await daemon.resumeJob(job.id);
    await daemon.start(again);
    vi.setSystemTime(start + 2 * minute + 5000);
    await tick(daemon);
    expect(again).not.toHaveBeenCalled();
  });

it.each(types)('a failed %s retry keeps its backoff and error despite a concurrent limit change', async type => {
  const job = await reviseDuringRetry(type, 'error', id => daemon.updateJob(id, { maxRuns: 1 }));
  const retry = start + 7 * minute;
  expect(job).toMatchObject({ status: 'active', enabled: true, backoffLevel: 2, errorCount: 2 });
  expect(job.nextRetryAt?.getTime()).toBe(retry);
  expect(job.nextRunAt?.getTime()).toBe(retry);
  expect(job.lastError).toMatch(/failure/);
});

it('a new schedule set during a failing run replaces the backoff', async () => {
  const job = await reviseDuringRetry('every', 'error', id => daemon.updateJob(id, { schedule: { every: 10 * minute } }));
  expect(job.nextRetryAt).toBeUndefined();
  expect(job.nextRunAt?.getTime()).toBe(start + 12 * minute);
});

it('a new schedule set during the last allowed run does not add another one', async () => {
  const job = await reviseDuringRetry('every', 'success', id => daemon.updateJob(id, { schedule: { every: 2 * minute } }), 1);
  expect(job).toMatchObject({ status: 'completed', enabled: false, runCount: 1, schedule: { every: 2 * minute } });
  expect(job.nextRunAt).toBeUndefined();
});

it.each(['schedule', 'limit'])('a one-shot saved again with the same %s during its run still completes', async field => {
  const job = await reviseDuringRetry('at', 'success', id => daemon.updateJob(id,
    field === 'schedule' ? { schedule: spec('at').schedule } : { maxRuns: 5 }));
  expect(job).toMatchObject({ status: 'completed', enabled: false, runCount: 1 });
  expect(job.nextRunAt).toBeUndefined();
  // Saving a consumed date again is reported by the edit itself; a limit change has nothing to report.
  if (field === 'limit') expect(job.lastError ?? '').not.toMatch(/deadline/i);
});

it.each(['schedule', 'limit'])('the last allowed run completes the job despite the same %s saved again', async field => {
  const job = await reviseDuringRetry('every', 'success', id => daemon.updateJob(id,
    field === 'schedule' ? { schedule: spec('every').schedule } : { maxRuns: 1 }), 1);
  expect(job).toMatchObject({ status: 'completed', enabled: false, runCount: 1 });
  expect(job.nextRunAt).toBeUndefined();
});

it('a one-shot moved during its run keeps its new date', async () => {
  const at = new Date(start + 30 * minute);
  const job = await reviseDuringRetry('at', 'success', id => daemon.updateJob(id, { schedule: { at: at.toISOString() } }));
  expect(job).toMatchObject({ status: 'active', enabled: true });
  expect(job.nextRunAt).toEqual(at);
});
