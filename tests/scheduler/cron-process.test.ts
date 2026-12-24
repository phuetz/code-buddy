import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';

let dir: string;
let file: string;
let cron: CronScheduler;
const spec = { name: 'original', type: 'every' as const, schedule: { every: 3600000 }, task: { type: 'message' as const } };
const disk = () => JSON.parse(readFileSync(file, 'utf8'));
const child = (op: string, id = '') => promisify(execFile)(process.execPath,
  ['--import', 'tsx', 'tests/scheduler/cron-process.mjs', file, op, id]);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cron-shared-'));
  file = join(dir, 'jobs.json');
  cron = new CronScheduler({ persistPath: file, historyPath: join(dir, 'runs'), tickIntervalMs: 40 });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cron.stop();
  rmSync(dir, { recursive: true, force: true });
});

it('refreshes an empty server registry on each load and a live daemon on tick', async () => {
  await cron.loadFromDisk();
  await child('cli', 'first');
  await cron.loadFromDisk();
  expect(cron.listJobs().map(job => job.name)).toEqual(['first']);
  await cron.start();
  const first = cron.listJobs()[0]!;
  await child('edit', first.id);
  await vi.waitFor(() => expect(first.status).toBe('paused'));
  await child('remove', first.id);
  await vi.waitFor(() => expect(cron.listJobs()).toEqual([]));
});

it('merges stale edits by field and preserves concurrent adds and removals through stop', async () => {
  await cron.start();
  const a = await cron.addJob(spec);
  const b = await cron.addJob(spec);
  await Promise.all([child('add', 'second'), child('add', 'third'), child('edit', a.id)]);
  await child('remove', b.id);
  await cron.updateJob(a.id, { description: 'kept' });
  await cron.stop();
  expect(disk()).toHaveLength(3);
  expect(disk()).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'edited', description: 'kept', enabled: false, schedule: { every: 7200000 } }),
    expect.objectContaining({ name: 'second' }), expect.objectContaining({ name: 'third' }),
  ]));
});

it.each(['edit', 'resume', 'remove'])('preserves explicit %s over late run accounting', async op => {
  const job = await cron.addJob({ ...spec, maxRuns: 1 });
  cron.setTaskExecutor(async () => { await child(op, job.id); });
  expect((await cron.runJobNow(job.id, undefined, { countAsScheduled: true }))?.status).toBe('success');
  if (op === 'remove') expect(disk()).toEqual([]);
  else expect(disk()).toMatchObject([{ runCount: 1, status: op === 'edit' ? 'paused' : 'active',
    enabled: op === 'resume', name: op === 'edit' ? 'edited' : 'original' }]);
  expect(JSON.parse(JSON.stringify(cron.listJobs()))).toEqual(disk());
});

it('runs a shared occurrence only once in two live daemons', async () => {
  const processes = [child('daemon', 'left'), child('daemon', 'right')];
  try {
    await vi.waitFor(() => expect(existsSync(file + '.left') && existsSync(file + '.right')).toBe(true), { timeout: 5000 });
    const once = await cron.addJob({ ...spec, type: 'at', schedule: { at: new Date(Date.now() + 500).toISOString() } });
    const repeat = await cron.addJob({ ...spec, schedule: { every: 500 }, maxRuns: 1 });
    await vi.waitFor(() => expect(disk().map((job: { runCount: number }) => job.runCount)).toEqual([1, 1]), { timeout: 3500 });
    expect(readFileSync(file + '.calls', 'utf8').trim().split('\n').sort()).toEqual([once.id, repeat.id].sort());
  } finally { writeFileSync(file + '.done', ''); await Promise.all(processes); }
}, 15000);

it('refuses unreadable storage on first load and before writing, then retries', async () => {
  await child('add', 'saved');
  renameSync(file, file + '.safe');
  mkdirSync(file);
  await expect(cron.loadFromDisk()).rejects.toThrow(/Cannot read cron registry/);
  rmdirSync(file);
  renameSync(file + '.safe', file);
  await cron.loadFromDisk();
  const saved = cron.listJobs()[0]!;
  expect(saved.name).toBe('saved');
  renameSync(file, file + '.safe');
  mkdirSync(file);
  await expect(cron.pauseJob(saved.id)).rejects.toThrow(/Cannot read cron registry/);
  expect(saved.enabled).toBe(true);
  rmdirSync(file);
  renameSync(file + '.safe', file);
  await cron.addJob(spec);
  expect(disk()).toHaveLength(2);
});

it('retains the damaged bytes and uses the recovery copy', async () => {
  await cron.addJob(spec);
  renameSync(file, file + '.bak');
  writeFileSync(file, '[broken');
  await cron.addJob(spec);
  expect(disk()).toHaveLength(2);
  expect(readdirSync(dir).some(name => name.startsWith('jobs.json.corrupt-') &&
    readFileSync(join(dir, name), 'utf8') === '[broken')).toBe(true);
});

it('does not clear a persistent cron error on resume', async () => {
  const job = await cron.addJob({ ...spec, type: 'cron', schedule: { cron: 'invalid' } });
  expect(job.status).toBe('error');
  await cron.resumeJob(job.id);
  expect(job.status).toBe('error');
  expect(disk()[0].status).toBe('error');
});

it('keeps startup failure on start alone', async () => {
  writeFileSync(join(dir, 'runs'), 'occupied');
  const start = cron.start();
  const stop = cron.stop();
  await expect(start).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(stop).resolves.toBeUndefined();
});

it('recovers a lock left by a process that exited', async () => {
  await child('abandon');
  expect(existsSync(file + '.lock.sqlite')).toBe(true);
  await Promise.all([child('add', 'after'), child('add', 'also')]);
  expect(disk()).toHaveLength(2);
  // The file must survive release, and be immediately lockable again.
  expect(existsSync(file + '.lock.sqlite')).toBe(true);
  const { tryCronLock } = await import('../../src/scheduler/cron-lock.js');
  const release = tryCronLock(file);
  expect(release).toBeTypeOf('function');
  release!();
});

it('sees a CLI edit on a retained manual trigger and never runs a removed job', async () => {
  const job = await cron.addJob(spec);
  const seen: string[] = [];
  cron.setTaskExecutor(async current => { seen.push(current.name); });
  await child('edit', job.id);
  await cron.runJobNow(job.id);
  expect(seen).toEqual(['edited']);
  await child('remove', job.id);
  expect(await cron.runJobNow(job.id)).toBeNull();
  expect(seen).toEqual(['edited']);
});

it('keeps a pause explicit on an invalid expression and diagnoses it again on resume', async () => {
  const job = await cron.addJob({ ...spec, type: 'cron', schedule: { cron: 'invalid' } });
  await cron.pauseJob(job.id);
  expect(disk()[0]).toMatchObject({ status: 'paused', enabled: false });
  await cron.resumeJob(job.id);
  expect(disk()[0]).toMatchObject({ status: 'error' });
});

it('honours a new cron deadline that fell between two ticks', async () => {
  vi.useFakeTimers({ now: Date.UTC(2030, 0, 1, 0, 0, 59), toFake: ['Date'] });
  const execute = vi.fn(async () => 'ok');
  cron = new CronScheduler({ persistPath: file, historyPath: join(dir, 'runs'), tickIntervalMs: 30000 });
  await cron.start(execute);
  const writer = new CronScheduler({ persistPath: file });
  const job = await writer.addJob({ ...spec, type: 'cron', schedule: { cron: '* * * * *' } });
  vi.setSystemTime(Date.now() + 2000);
  await (cron as unknown as { tick(): Promise<void> }).tick();
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(cron.getJob(job.id)?.runCount).toBe(1));
  await cron.loadFromDisk();
  expect(execute).toHaveBeenCalledTimes(1);
});

it('treats a missing registry as empty even with an old backup', async () => {
  await cron.addJob(spec);
  renameSync(file, file + '.bak');
  await cron.loadFromDisk();
  expect(cron.listJobs()).toEqual([]);
  expect(existsSync(file)).toBe(false);
});

it('waits for a live writer and rereads after acquiring the lock', async () => {
  const { tryCronLock } = await import('../../src/scheduler/cron-lock.js');
  const release = tryCronLock(file)!;
  const waiting = child('add', 'waiting');
  try {
    await vi.waitFor(() => expect(existsSync(file + '.ready-waiting')).toBe(true), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, JSON.stringify([{ ...spec, id: 'existing', createdAt: new Date(), status: 'active',
      enabled: true, runCount: 0, errorCount: 0 }]));
  } finally { release(); await waiting; }
  expect(disk().map((job: { name: string }) => job.name)).toEqual(['original', 'waiting']);
}, 10000);

it('retries an admitted one-shot after a transient registry read failure', async () => {
  vi.useFakeTimers();
  const execute = vi.fn(async () => 'ok');
  const errors: Error[] = [];
  cron.on('error', error => errors.push(error));
  await cron.start(execute);
  const once = await cron.addJob({ ...spec, type: 'at', schedule: { at: new Date(Date.now() + 10).toISOString() } });
  renameSync(file, file + '.safe');
  mkdirSync(file);
  await vi.advanceTimersByTimeAsync(15);
  expect(execute).not.toHaveBeenCalled();
  expect(errors[0]?.message).toContain('Cannot read cron registry');
  rmdirSync(file);
  renameSync(file + '.safe', file);
  await vi.advanceTimersByTimeAsync(1200);
  expect(execute).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(cron.getJob(once.id)?.runCount).toBe(1));
});

it('preserves even undecodable bytes when replacing a damaged registry', async () => {
  const damaged = Buffer.from([0x5b, 0xff, 0x5d]);
  writeFileSync(file, damaged);
  await cron.addJob(spec);
  expect(disk()).toHaveLength(1);
  const copies = readdirSync(dir).filter(name => name.startsWith('jobs.json.corrupt-'));
  expect(copies).toHaveLength(1);
  expect(readFileSync(join(dir, copies[0]!))).toEqual(damaged);
});

it.each(['false', 'true'])('keeps the previous interval state on read refusal (reliable=%s)', async reliable => {
  vi.useFakeTimers();
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', reliable);
  try {
    const execute = vi.fn(async () => 'ok');
    cron.on('error', () => {});
    await cron.start(execute);
    const job = await cron.addJob(spec);
    const previous = structuredClone(job);
    // Restart just before the deadline without advancing the tick loop an hour.
    await cron.stop();
    vi.setSystemTime(job.nextRunAt!.getTime() - 10);
    await cron.start(execute);
    renameSync(file, file + '.safe');
    mkdirSync(file);
    await vi.advanceTimersByTimeAsync(15);
    expect(execute).not.toHaveBeenCalled();
    expect(job).toEqual(previous);
    rmdirSync(file);
    renameSync(file + '.safe', file);
    await vi.advanceTimersByTimeAsync(1200);
    expect(execute).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(job.runCount).toBe(1));
  } finally { vi.unstubAllEnvs(); }
});
