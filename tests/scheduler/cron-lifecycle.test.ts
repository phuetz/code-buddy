import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';
import * as atomic from '../../src/utils/atomic-write.js';

const states = ['cold', 'starting', 'running', 'stopping', 'stopped', 'restarted'] as const;
const types = ['at', 'every', 'cron'] as const;
const edits = ['add', 'remove', 'pause', 'resume', 'update'] as const;
const scenarios = [false, true].flatMap(reliable => types.flatMap(type =>
  states.flatMap(state => [
    ...edits.flatMap(action => [false, true].map(refuse => ({ reliable, type, state, action, refuse }))),
    { reliable, type, state, action: 'execute' as const, refuse: false },
  ])));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture(reliable: boolean) {
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', reliable ? 'true' : undefined);
  vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', undefined);
  vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) });
  const dir = mkdtempSync(join(tmpdir(), 'cron-life-'));
  const config = { persistPath: join(dir, 'jobs.json'), historyPath: join(dir, 'runs'),
    defaultTimezone: 'UTC', tickIntervalMs: 60_000 };
  const cron = new CronScheduler(config);
  const internal = cron as unknown as {
    loadJobs(): Promise<void>;
    readSavedJobs(): Promise<void>;
    executeJob(): Promise<unknown>;
    timers: Map<string, NodeJS.Timeout>;
    tickTimer: NodeJS.Timeout | null;
  };
  return { cron, config, internal, dir };
}

it.each(scenarios)('$state $type $action refuse=$refuse reliable=$reliable', async ({
  reliable, type, state, action, refuse,
}) => {
  const { cron, config, internal, dir } = fixture(reliable);
  const spec = { name: 'initial', type, task: { type: 'message' as const, message: 'test' },
    schedule: type === 'at' ? { at: new Date(Date.now() + 60_000).toISOString() }
      : type === 'every' ? { every: 60_000 } : { cron: '* * * * *' } };
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const execute = vi.fn(() => gate.promise);
  cron.setTaskExecutor(execute);
  const reads = vi.spyOn(internal, 'readSavedJobs');
  const dispatch = vi.spyOn(internal, 'executeJob');
  const live = state === 'running' || state === 'restarted';
  let transition: Promise<void> | undefined;
  let id = '';
  let scheduled = false;
  const disk = () => JSON.parse(readFileSync(config.persistPath, 'utf8'));
  const snapshot = () => JSON.parse(JSON.stringify(cron.listJobs()));
  function timers(running: boolean, enabled: boolean) {
    const alarm = running && enabled && type !== 'cron' && !(scheduled && type === 'at');
    expect(Boolean(internal.tickTimer)).toBe(running);
    expect([...internal.timers.keys()]).toEqual(alarm ? [id] : []);
    expect(vi.getTimerCount()).toBe(Number(running) + Number(alarm));
  }
  try {
    if (action !== 'add') {
      id = (await cron.addJob(spec)).id;
      if (action === 'resume') await cron.pauseJob(id);
    } else await cron.loadFromDisk();
    if (state !== 'cold' && state !== 'starting') await cron.start();
    if (state === 'stopped' || state === 'restarted') await cron.stop();
    if (state === 'restarted') await cron.start();
    if (state === 'starting') {
      const load = internal.loadJobs.bind(internal);
      vi.spyOn(internal, 'loadJobs').mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        await load();
      });
      transition = cron.start();
      await entered.promise;
      timers(false, false);
    }
    const before = snapshot();
    const original = atomic.writeJsonAtomic;
    const write = vi.spyOn(atomic, 'writeJsonAtomic');
    if (action === 'execute') {
      scheduled = live || state === 'stopping';
      const manual = scheduled ? undefined : cron.runJobNow(id);
      if (scheduled) await vi.advanceTimersByTimeAsync(60_000);
      expect(execute).toHaveBeenCalledTimes(1);
      if (state === 'stopping') transition = cron.stop();
      await cron.updateJob(id, { name: 'changed' });
      await cron.resumeJob(id);
      expect(execute).toHaveBeenCalledTimes(1);
      gate.resolve();
      await manual;
      await dispatch.mock.results[0]!.value;
      await vi.advanceTimersByTimeAsync(0);
    } else {
      // Hold the real write across stop, including the continuation that arms the alarm.
      if (state === 'stopping') {
        write.mockImplementationOnce(async (...args) => {
          entered.resolve();
          await gate.promise;
          if (refuse) throw new Error('write refused');
          await original(...args);
        });
      } else if (refuse) write.mockRejectedValueOnce(new Error('write refused'));
      const change = () => {
        switch (action) {
          case 'add': return cron.addJob(spec).then(job => { id = job.id; return job; });
          case 'remove': return cron.removeJob(id);
          case 'pause': return cron.pauseJob(id);
          case 'resume': return cron.resumeJob(id);
          case 'update': return cron.updateJob(id, { name: 'changed' });
        }
      };
      const result = change();
      const checked = refuse ? expect(result).rejects.toThrow('write refused') : expect(result).resolves.toBeTruthy();
      if (state === 'stopping') {
        await entered.promise;
        transition = cron.stop();
        timers(false, false);
      }
      gate.resolve();
      await checked;
    }
    await transition;
    const present = refuse ? action !== 'add' : action !== 'remove';
    const enabled = present && (refuse ? action !== 'resume' : action !== 'pause');
    if (refuse) expect(snapshot()).toEqual(before);
    expect(cron.listJobs()).toHaveLength(Number(present));
    if (present) expect(cron.getJob(id)).toMatchObject({
      name: !refuse && (action === 'update' || action === 'execute') ? 'changed' : 'initial',
      enabled, status: enabled ? 'active' : 'paused', runCount: Number(scheduled),
    });
    timers(live || state === 'starting', enabled);
    if (action !== 'add' || !refuse || state === 'stopped' || state === 'stopping' || state === 'restarted') {
      expect(disk()).toEqual(snapshot());
    } else expect(existsSync(config.persistPath)).toBe(false);
    await cron.stop();
    timers(false, false);
    await cron.start();
    timers(true, enabled);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(Number(action === 'execute'));
    await cron.stop();
    const fresh = new CronScheduler(config);
    try {
      await fresh.start(execute);
      expect(JSON.parse(JSON.stringify(fresh.listJobs()))).toEqual(snapshot());
      expect(disk()).toEqual(snapshot());
      expect(execute).toHaveBeenCalledTimes(Number(action === 'execute'));
    } finally { await fresh.stop(); }
  } finally {
    gate.resolve();
    await transition;
    await Promise.allSettled(dispatch.mock.results.map(result => result.value));
    await cron.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('edits an existing id during the first read (reliable=%s)', async reliable => {
  const { cron, config, dir, internal } = fixture(reliable);
  const gate = Promise.withResolvers<void>();
  try {
    const saved = await new CronScheduler(config).addJob({
      name: 'saved', type: 'every', schedule: { every: 60_000 }, task: { type: 'message', message: 'test' },
    });
    const read = internal.readSavedJobs.bind(internal);
    const reads = vi.spyOn(internal, 'readSavedJobs').mockImplementation(async () => {
      await gate.promise;
      return read();
    });
    const start = cron.start();
    const pause = cron.pauseJob(saved.id);
    gate.resolve();
    await start;
    expect(await pause).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(cron.getJob(saved.id)?.enabled).toBe(false);
    expect(JSON.parse(readFileSync(config.persistPath, 'utf8'))).toMatchObject([{ enabled: false }]);
    expect(vi.getTimerCount()).toBe(1);
  } finally { gate.resolve(); await cron.stop(); rmSync(dir, { recursive: true, force: true }); }
});

it.each([false, true])('serializes stop during start and restart during stop (reliable=%s)', async reliable => {
  const { cron, dir } = fixture(reliable);
  try {
    await Promise.all([cron.start(), cron.stop()]);
    expect(vi.getTimerCount()).toBe(0);
    await cron.start();
    await Promise.all([cron.stop(), cron.start()]);
    expect(vi.getTimerCount()).toBe(1);
  } finally { await cron.stop(); rmSync(dir, { recursive: true, force: true }); }
});

it.each([false, true])('arms an explicit replacement after an every run (reliable=%s)', async reliable => {
  const { cron, dir, internal } = fixture(reliable);
  const release = Promise.withResolvers<void>();
  const execute = vi.fn(() => release.promise);
  const dispatch = vi.spyOn(internal, 'executeJob');
  try {
    await cron.start(execute);
    const job = await cron.addJob({
      name: 'change', type: 'every', schedule: { every: 1000 }, task: { type: 'message', message: 'test' },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(execute).toHaveBeenCalledTimes(1);
    await cron.updateJob(job.id, { type: 'at', schedule: { at: new Date(Date.now() + 1000).toISOString() } });
    release.resolve();
    await dispatch.mock.results[0]!.value;
    await vi.advanceTimersByTimeAsync(1000);
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    await Promise.allSettled(dispatch.mock.results.map(result => result.value));
    await cron.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true].flatMap(reliable => types.map(type => ({ reliable, type }))))(
  'accepts edits behind a blocked stop write ($type, reliable=$reliable)', async ({ reliable, type }) => {
    const { cron, config, dir } = fixture(reliable);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    try {
      await cron.start();
      const job = await cron.addJob({
        name: 'before', type, task: { type: 'message', message: 'test' },
        schedule: type === 'at' ? { at: new Date(Date.now() + 60_000).toISOString() }
          : type === 'every' ? { every: 60_000 } : { cron: '* * * * *' },
      });
      const save = atomic.writeJsonAtomic;
      vi.spyOn(atomic, 'writeJsonAtomic').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await gate.promise;
        await save(...args);
      });
      const stopping = cron.stop();
      await entered.promise;
      const edit = cron.updateJob(job.id, { name: 'after' });
      const alarms = vi.getTimerCount();
      gate.resolve();
      await Promise.all([stopping, edit]);
      expect(alarms).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(cron.getJob(job.id)?.name).toBe('after');
      expect(JSON.parse(readFileSync(config.persistPath, 'utf8'))).toMatchObject([{ name: 'after' }]);
      await cron.start();
      expect(vi.getTimerCount()).toBe(type === 'cron' ? 1 : 2);
    } finally { gate.resolve(); await cron.stop(); rmSync(dir, { recursive: true, force: true }); }
  });
