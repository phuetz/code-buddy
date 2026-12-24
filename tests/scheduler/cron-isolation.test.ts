import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CronScheduler, type CronJob, type ScheduleType } from '../../src/scheduler/cron-scheduler.js';

const start = Date.UTC(2030, 0, 1, 8, 59);
let dir: string;
let file: string;
let daemon: CronScheduler;
let peer: CronScheduler;
let errors: Error[];
const tick = () => (daemon as unknown as { tick(): Promise<void> }).tick();
const add = (name: string, type: ScheduleType) => peer.addJob({
  name, type, task: { type: 'message' }, maxRuns: 1,
  schedule: type === 'at' ? { at: new Date(start + 60000).toISOString() }
    : type === 'every' ? { every: 60000 } : { cron: '* * * * *' },
});

beforeEach(() => {
  vi.useFakeTimers({ now: start });
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
  dir = mkdtempSync(join(tmpdir(), 'cron-isolation-'));
  file = join(dir, 'jobs.json');
  const config = { persistPath: file, historyPath: join(dir, 'runs'), defaultTimezone: 'UTC', tickIntervalMs: 86400000 };
  daemon = new CronScheduler(config);
  peer = new CronScheduler(config);
  errors = [];
  daemon.on('error', error => errors.push(error));
});
afterEach(async () => {
  await daemon.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it.each(['cron', 'every', 'at'] as const)('isolates a corrupt %s lock and spaces repeated diagnostics', async type => {
  const first = await add('broken', type);
  const second = await add('healthy', type);
  const lock = file + '.run-' + createHash('sha256').update(first.id).digest('hex') + '.lock.sqlite';
  writeFileSync(lock, 'not a sqlite database');
  const execute = vi.fn(async (_job: CronJob) => 'ok');
  await daemon.start(execute);
  await vi.advanceTimersByTimeAsync(60000);
  await tick();
  expect(execute.mock.calls.map(([job]) => job.id)).toEqual([second.id]);
  expect(errors[0]?.message).toContain(lock);
  await vi.advanceTimersByTimeAsync(2000);
  await tick();
  expect(errors).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(60000);
  await tick();
  expect(errors).toHaveLength(2);
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['start', 'refresh'])('isolates a timer setup error during %s', async event => {
  const execute = vi.fn(async (_job: CronJob) => 'ok');
  if (event === 'refresh') await daemon.start(execute);
  await add('broken', 'every');
  const second = await add('healthy', 'at');
  vi.spyOn(daemon as unknown as { armJob(job: CronJob): void }, 'armJob')
    .mockImplementationOnce(() => { throw new Error('timer unavailable'); });
  if (event === 'start') await daemon.start(execute);
  else await tick();
  expect(errors[0]?.message).toContain('timer unavailable');
  await vi.advanceTimersByTimeAsync(60000);
  expect(execute.mock.calls.map(([job]) => job.id)).toEqual([second.id]);
});

const posixTest = it.skipIf(process.platform === 'win32' || process.getuid?.() === 0);

posixTest('reports denied admission and recovers after access returns', async () => {
  await add('first', 'cron');
  const execute = vi.fn(async () => 'ok');
  await daemon.start(execute);
  vi.setSystemTime(start + 60000);
  chmodSync(dir, 0o500);
  try {
    await tick();
    await tick();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/EACCES|permission denied/i);
    expect(execute).not.toHaveBeenCalled();
  } finally { chmodSync(dir, 0o700); }
  await tick();
  expect(execute).toHaveBeenCalledOnce();
});

posixTest('names an unreadable registry and the access error before lock acquisition', async () => {
  await add('first', 'cron');
  chmodSync(dir, 0o000);
  try {
    await expect(daemon.loadFromDisk()).rejects.toThrow(file);
    await expect(daemon.loadFromDisk()).rejects.toThrow(/EACCES|permission denied/i);
  } finally { chmodSync(dir, 0o700); }
});
