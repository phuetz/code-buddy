import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const actions = ['update', 'resume', 'start', 'slow start', 'pause', 'notes', 'failure'];
it.each(actions.flatMap(action => [true, false].map(reliable => ({ action, reliable }))))(
  'owns one deadline while saving ($action, reliable=$reliable)', async ({ action, reliable }) => {
    vi.stubEnv('CODEBUDDY_CRON_RELIABLE', String(reliable));
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'cron-saving-'));
    const scheduler = new CronScheduler({ persistPath: join(dir, 'jobs.json'), historyPath: join(dir, 'runs') });
    const internals = scheduler as unknown as {
      loadJobs(): Promise<void>;
      persistJobs(): Promise<void>;
      notepad: { replaceNotes(id: string, text: string): Promise<void> };
      executeJob(): Promise<unknown>;
    };
    const save = Promise.withResolvers<void>();
    const run = Promise.withResolvers<void>();
    const notes = Promise.withResolvers<void>();
    const execute = vi.fn(() => run.promise);
    const dispatch = vi.spyOn(internals, 'executeJob');
    try {
      if (!action.endsWith('start')) await scheduler.start(execute);
      vi.spyOn(internals, 'persistJobs').mockImplementationOnce(() => save.promise).mockResolvedValue(undefined);
      const adding = scheduler.addJob({ name: 'once', type: 'at', schedule: { at: new Date(Date.now() + 100).toISOString() },
        task: { type: 'message', message: 'sample' } });
      const id = scheduler.listJobs()[0]!.id;
      let updating;
      if (action === 'update') await scheduler.updateJob(id, { description: 'changed' });
      if (action === 'resume') await scheduler.resumeJob(id);
      if (action === 'start') await scheduler.start(execute);
      const loading = Promise.withResolvers<void>();
      let starting;
      if (action === 'slow start') {
        vi.spyOn(internals, 'loadJobs').mockImplementation(() => loading.promise);
        starting = scheduler.start(execute);
      }
      if (action === 'pause') await scheduler.pauseJob(id);
      if (action === 'notes') {
        vi.spyOn(internals.notepad, 'replaceNotes').mockReturnValue(notes.promise);
        updating = scheduler.updateJob(id, { enabled: false, continuity: { notes: { key: 'sample' } } });
      }
      if (action === 'failure') dispatch.mockRejectedValueOnce(new Error('history unavailable'));
      await vi.advanceTimersByTimeAsync(150);
      save.resolve();
      await vi.advanceTimersByTimeAsync(1);
      loading.resolve();
      await starting;
      await adding;
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatch).toHaveBeenCalledTimes(['pause', 'notes'].includes(action) ? 0 : 1);
      expect(execute).toHaveBeenCalledTimes(['pause', 'notes', 'failure'].includes(action) ? 0 : 1);
      notes.resolve();
      await updating;
    } finally {
      notes.resolve();
      run.resolve();
      await Promise.allSettled(dispatch.mock.results.map(result => result.value));
      await scheduler.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

function orders<T>(events: T[]): T[][] {
  return events.length === 0 ? [[]] : events.flatMap((event, index) =>
    orders(events.filter((_, i) => index !== i)).map(rest => [event, ...rest]));
}

const once = (ms: number) => ({
  name: 'once', type: 'at' as const, schedule: { at: new Date(Date.now() + ms).toISOString() },
  task: { type: 'message' as const, message: 'sample' },
});
const disable = { enabled: false, continuity: { notes: { key: 'sample' } } };

function setupSaving(reliable: boolean) {
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', String(reliable));
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'cron-orders-'));
  const config = { persistPath: join(dir, 'jobs.json'), historyPath: join(dir, 'runs') };
  const scheduler = new CronScheduler(config);
  const internals = scheduler as unknown as {
    loadJobs(): Promise<void>;
    persistJobs(): Promise<void>;
    saveRunHistory(): Promise<void>;
    notepad: { replaceNotes(id: string, text: unknown): Promise<void> };
    executeJob(): Promise<unknown>;
  };
  const run = Promise.withResolvers<void>();
  const execute = vi.fn((_job: { id: string }) => run.promise);
  const dispatch = vi.spyOn(internals, 'executeJob');
  vi.spyOn(internals, 'saveRunHistory').mockResolvedValue(undefined);
  async function close() {
    run.resolve();
    await Promise.allSettled(dispatch.mock.results.map(result => result.value));
    await scheduler.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  return { config, scheduler, internals, execute, close, dispatch, finish: run.resolve };
}

const steps = orders(['start', 'save', 'timer', 'refuse A', 'refuse B']);
const cases = [true, false].flatMap(reliable => steps.map(events => ({ reliable, events })));
it.each(cases)('keeps one live deadline across $events (reliable=$reliable)', async ({ reliable, events }) => {
  const { scheduler, internals, execute, close } = setupSaving(reliable);
  const save = Promise.withResolvers<void>();
  const a = Promise.withResolvers<void>();
  const b = Promise.withResolvers<void>();
  try {
    vi.spyOn(internals, 'persistJobs').mockImplementationOnce(() => save.promise).mockResolvedValue(undefined);
    vi.spyOn(internals.notepad, 'replaceNotes').mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const adding = scheduler.addJob(once(100));
    const id = scheduler.listJobs()[0]!.id;
    const first = expect(scheduler.updateJob(id, disable)).rejects.toThrow('locked A');
    const second = expect(scheduler.updateJob(id, disable)).rejects.toThrow('locked B');
    const counts: number[] = [];
    for (const event of events) {
      if (event === 'start') await scheduler.start(execute);
      if (event === 'save') { save.resolve(); await adding; }
      if (event === 'timer') await vi.advanceTimersByTimeAsync(150);
      if (event === 'refuse A') { a.reject(new Error('locked A')); await first; }
      if (event === 'refuse B') { b.reject(new Error('locked B')); await second; }
      await vi.advanceTimersByTimeAsync(1);
      counts.push(execute.mock.calls.length);
    }
    expect(counts).toEqual([0, 0, 0, 0, 1]);
    await vi.advanceTimersByTimeAsync(500);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally { a.resolve(); b.resolve(); save.resolve(); await close(); }
});

const states = ['running', 'expired', 'pending', 'reschedule', 'persist refused', 'failed start'] as const;
it.each(states.flatMap(state => [true, false].map(reliable => ({ state, reliable }))))(
  'handles $state with slow writes (reliable=$reliable)', async ({ state, reliable }) => {
    const { scheduler, config, internals, execute, close } = setupSaving(reliable);
    const notes = Promise.withResolvers<void>();
    try {
      if (state === 'expired') {
        const previous = new CronScheduler(config);
        await previous.addJob(once(50));
        await vi.advanceTimersByTimeAsync(100);
      }
      if (state === 'failed start') {
        const loading = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        vi.spyOn(internals, 'loadJobs').mockImplementationOnce(() => { entered.resolve(); return loading.promise; });
        const starting = expect(scheduler.start(execute)).rejects.toThrow('cannot start');
        await entered.promise;
        const persisted = Promise.withResolvers<void>();
        const write = internals.persistJobs.bind(internals);
        vi.spyOn(internals, 'persistJobs').mockImplementationOnce(async (...args) => {
          await write(...args);
          persisted.resolve();
        });
        const adding = scheduler.addJob(once(50));
        await persisted.promise;
        await vi.advanceTimersByTimeAsync(100);
        loading.reject(new Error('cannot start'));
        await starting;
        await adding;
        await scheduler.start(execute);
        expect(execute).toHaveBeenCalledTimes(1);
        return;
      }
      await scheduler.start(execute);
      const job = state === 'expired' ? scheduler.listJobs()[0]! : await scheduler.addJob(once(state === 'reschedule' ? 1000 : 50));
      if (state === 'running') await vi.advanceTimersByTimeAsync(100);
      vi.spyOn(internals.notepad, 'replaceNotes').mockReturnValue(notes.promise);
      if (state === 'persist refused') vi.spyOn(internals, 'persistJobs').mockRejectedValueOnce(new Error('locked'));
      const updating = scheduler.updateJob(job.id, state === 'reschedule'
        ? { schedule: once(40).schedule, continuity: disable.continuity } : disable);
      await vi.advanceTimersByTimeAsync(100);
      expect(execute).toHaveBeenCalledTimes(state === 'running' ? 1 : 0);
      if (state === 'reschedule') { notes.resolve(); await updating; }
      else {
        if (state === 'persist refused') notes.resolve();
        else notes.reject(new Error('locked'));
        await expect(updating).rejects.toThrow('locked');
      }
      await vi.advanceTimersByTimeAsync(5);
      expect(execute).toHaveBeenCalledTimes(state === 'expired' ? 0 : 1);
    } finally { notes.resolve(); await close(); }
  });

// Private output directories require Linux.
it.each(process.platform === 'linux' ? ['1', 'true', ''] : ['1', ''])('removes a refused addition from memory and the next saved snapshot (boundary=%s)', async boundary => {
  vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', boundary);
  const { scheduler, config, close } = setupSaving(true);
  const { mkdirSync, readFileSync, rmdirSync } = await import('node:fs');
  try {
    mkdirSync(config.persistPath);
    await expect(scheduler.addJob(once(100))).rejects.toThrow();
    expect(scheduler.listJobs()).toEqual([]);
    rmdirSync(config.persistPath);
    const kept = await scheduler.addJob(once(200));
    expect(JSON.parse(readFileSync(config.persistPath, 'utf8'))).toMatchObject([{ id: kept.id }]);
  } finally { await close(); }
});

it.each(['pause', 'remove', 'resume', 'startup'] as const)(
  'preserves the accepted state through a refused %s write', async action => {
    const { scheduler, config, internals, execute, close } = setupSaving(true);
    const write = Promise.withResolvers<void>();
    try {
      if (action === 'startup') {
        await new CronScheduler(config).addJob(once(100));
        await scheduler.loadFromDisk();
      } else {
        await scheduler.start(execute);
        await scheduler.addJob(once(100));
      }
      const job = scheduler.listJobs()[0]!;
      if (action === 'resume') await scheduler.pauseJob(job.id);
      const writing = Promise.withResolvers<void>();
      const block = () => { writing.resolve(); return write.promise; };
      if (action === 'startup') vi.spyOn(internals.notepad, 'replaceNotes').mockImplementationOnce(block);
      else vi.spyOn(internals, 'persistJobs').mockImplementationOnce(block);
      const change = action === 'pause' ? scheduler.pauseJob(job.id)
        : action === 'remove' ? scheduler.removeJob(job.id)
        : action === 'resume' ? scheduler.resumeJob(job.id)
        : scheduler.updateJob(job.id, disable);
      await writing.promise;
      if (action === 'startup') await scheduler.start(execute);
      await vi.advanceTimersByTimeAsync(150);
      const before = execute.mock.calls.length;
      write.reject(new Error('refused'));
      await expect(change).rejects.toThrow('refused');
      expect(before).toBe(0);
      expect(scheduler.getJob(job.id)?.enabled).toBe(action !== 'resume');
      expect(execute).toHaveBeenCalledTimes(action === 'resume' ? 0 : 1);
    } finally { write.resolve(); await close(); }
  });

it.each([true, false])('keeps already saved jobs when adding before the startup read (slow startup=%s)', async slow => {
  const { scheduler, config, internals, execute, close } = setupSaving(true);
  const gate = Promise.withResolvers<void>();
  try {
    const saved = await new CronScheduler(config).addJob(once(100));
    const load = internals.loadJobs.bind(internals);
    if (slow) vi.spyOn(internals, 'loadJobs').mockImplementationOnce(async () => { await gate.promise; await load(); });
    const starting = slow ? scheduler.start(execute) : undefined;
    const write = internals.persistJobs.bind(internals);
    vi.spyOn(internals, 'persistJobs').mockImplementationOnce(async (...args) => {
      await write(...args);
      gate.resolve();
    });
    const added = await scheduler.addJob(once(150));
    await (starting ?? scheduler.start(execute));
    await vi.advanceTimersByTimeAsync(200);
    expect(execute.mock.calls.map(([job]) => job.id)).toEqual([saved.id, added.id]);
  } finally { gate.resolve(); await close(); }
});

const completionOrders = orders(['finish', 'refuse A', 'refuse B']);
it.each([true, false].flatMap(reliable => completionOrders.map(events => ({ reliable, events }))))(
  'never re-arms a running job across $events (reliable=$reliable)', async ({ reliable, events }) => {
    const { scheduler, internals, execute, dispatch, finish, close } = setupSaving(reliable);
    const a = Promise.withResolvers<void>();
    const b = Promise.withResolvers<void>();
    try {
      await scheduler.start(execute);
      const job = await scheduler.addJob(once(20));
      await vi.advanceTimersByTimeAsync(30);
      expect(execute).toHaveBeenCalledTimes(1);
      vi.spyOn(internals.notepad, 'replaceNotes').mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
      const first = expect(scheduler.updateJob(job.id, disable)).rejects.toThrow('locked A');
      const second = expect(scheduler.updateJob(job.id, disable)).rejects.toThrow('locked B');
      for (const event of events) {
        if (event === 'finish') { finish(); await dispatch.mock.results[0]!.value; }
        if (event === 'refuse A') { a.reject(new Error('locked A')); await first; }
        if (event === 'refuse B') { b.reject(new Error('locked B')); await second; }
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally { a.resolve(); b.resolve(); await close(); }
  });
