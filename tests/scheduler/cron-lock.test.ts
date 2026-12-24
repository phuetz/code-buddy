import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tryCronLock, withCronLock } from '../../src/scheduler/cron-lock.js';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';
import { logger } from '../../src/utils/logger.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cron-lock-'));
  file = join(dir, 'jobs.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('ignores a previous lifetime of this PID but never steals a live lock', () => {
  mkdirSync(file + '.lock');
  writeFileSync(join(file + '.lock', process.pid + '-' + randomUUID()), '');
  const release = tryCronLock(file);
  expect(release).toBeTypeOf('function');
  try {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400000);
    expect(tryCronLock(file)).toBeUndefined();
  } finally { release!(); }
});

it('makes a final attempt after waking beyond the budget', async () => {
  const release = tryCronLock(file)!;
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const update = vi.fn(async () => {});
  const waiting = withCronLock(file, update);
  clock.mockReturnValue(11000);
  release();
  await waiting;
  expect(update).toHaveBeenCalledOnce();
});

it('reports contention at most once per minute per lock', () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const release = tryCronLock(file)!;
  try {
    for (let i = 0; i < 5; i++) expect(tryCronLock(file)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    expect(tryCronLock(file)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  } finally { release(); }
});

it.each(['EPERM', 'EBUSY', 'EACCES'])('retries a transient %s during acquisition', async code => {
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(() => {
    throw Object.assign(new Error('temporary'), { code });
  });
  const update = vi.fn(async () => {});
  await withCronLock(file, update);
  expect(exec.mock.calls.length).toBeGreaterThan(1);
  expect(update).toHaveBeenCalledOnce();
});

it.each(['write', 'run'])('releases the %s lock on SIGKILL before the child can clean up', async op => {
  const cron = new CronScheduler({ persistPath: file, historyPath: file + '.runs' });
  const spec = { name: 'first', type: 'every' as const, schedule: { every: 10 }, task: { type: 'message' as const }, maxRuns: 1 };
  const job = await cron.addJob(spec);
  const key = op === 'write' ? file : file + '.run-' + createHash('sha256').update(job.id).digest('hex');
  const child = spawn(process.execPath, ['--import', 'tsx', 'tests/scheduler/cron-process.mjs', file, 'hold-' + op],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(child, 'exit');
  try {
    await vi.waitFor(() => expect(existsSync(file + '.holding')).toBe(true), { timeout: 5000 });
    expect(tryCronLock(key)).toBeUndefined();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject([{ id: job.id, runCount: 0 }]);
  } finally {
    child.kill('SIGKILL');
    const [, signal] = await exited;
    if (process.platform !== 'win32') expect(signal).toBe('SIGKILL');
  }
  const release = tryCronLock(key);
  expect(release).toBeTypeOf('function');
  release!();
  if (op === 'write') {
    await cron.addJob({ ...spec, name: 'after' });
    expect(cron.listJobs().map(row => row.name)).toEqual(['first', 'after']);
  } else {
    try {
      await cron.start(async () => 'ok');
      await vi.waitFor(() => expect(job.runCount).toBe(1));
    } finally { await cron.stop(); }
  }
}, 10000);
