import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';

let root: string;
let scheduler: CronScheduler | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-grok-cron-'));
  vi.stubEnv('CODEBUDDY_CRON_RELIABLE', 'true');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await scheduler?.stop(); scheduler = undefined;
  vi.useRealTimers(); vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
function makeScheduler() {
  scheduler = new CronScheduler({ persistPath: path.join(root, 'jobs.json'), historyPath: path.join(root, 'runs') });
  return scheduler;
}
const spec = { name: 'qa', type: 'every' as const, schedule: { every: 1000 }, task: { type: 'message' as const, message: 'ordinary' } };

describe('Grok cron lifecycle regressions', () => {
  it('stop waits for an active job, history and registry before resolving', async () => {
    const cron = makeScheduler();
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    await cron.start(async () => { await blocked; return 'completed'; });
    const job = await cron.addJob({ ...spec, schedule: { every: 3600000 } });
    const run = cron.runJobNow(job.id, undefined, { countAsScheduled: true });
    let stopped = false;
    const stop = cron.stop().then(() => { stopped = true; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(stopped).toBe(false);
    } finally { finish(); await run; await stop; }
    expect((await cron.getRunHistory(job.id))[0]?.result).toBe('completed');
    const disk = JSON.parse(fs.readFileSync(path.join(root, 'jobs.json'), 'utf8'));
    expect(JSON.stringify(disk)).toContain('"runCount":1');
  });

  it.each([false, true, 'elapsed'] as const)('contains a failed persistence and reschedules every, overdue=%s', async (overdue) => {
    vi.useFakeTimers();
    let cron = makeScheduler();
    await cron.addJob(spec);
    if (overdue === 'elapsed') {
      // The same registry owns the live job. Make it overdue on its own clock.
      await vi.advanceTimersByTimeAsync(2000);
    } else if (overdue) {
      const file = path.join(root, 'jobs.json');
      const jobs = JSON.parse(fs.readFileSync(file, 'utf8'));
      jobs[0].lastRunAt = new Date(Date.now() - 2000).toISOString();
      fs.writeFileSync(file, JSON.stringify(jobs));
      // A daemon taking over an externally edited file starts a fresh registry.
      cron = makeScheduler();
    }
    const errors: unknown[] = [];
    cron.on('error', (error) => errors.push(error));
    const execute = vi.fn(async () => 'ordinary');
    const internal = cron as unknown as { saveRunHistory: () => Promise<void> };
    vi.spyOn(internal, 'saveRunHistory').mockRejectedValueOnce(new Error('history refused'));
    await cron.start(execute);
    // Let real fs persistence complete while fake time is held still.
    await vi.advanceTimersByTimeAsync(overdue ? 0 : 1000);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ message: 'history refused' });
    expect(execute).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  });

  it('private bootstrap refusal uses the permanent service status 78', async () => {
    vi.stubEnv('HOME', root);
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    fs.mkdirSync(path.join(root, '.codebuddy'), { mode: 0o755 });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('bootstrap-exit'); });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(import('../../src/cli/private-home-bootstrap.js')).rejects.toThrow('bootstrap-exit');
    expect(exit).toHaveBeenCalledWith(78);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(root, '.codebuddy')).mode & 0o777).toBe(0o755);
    }
  });
});
