import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempCronHome: string;
let previousCronHome: string | undefined;

async function parseOutput(result: { success: boolean; output?: string; error?: string }) {
  expect(result.success, result.error).toBe(true);
  expect(result.output).toBeTruthy();
  return JSON.parse(result.output as string) as Record<string, unknown>;
}

describe('cronjob tool after a concurrent removal', () => {
  beforeEach(async () => {
    previousCronHome = process.env.CODEBUDDY_CRON_HOME;
    tempCronHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-cronjob-gone-'));
    process.env.CODEBUDDY_CRON_HOME = tempCronHome;
    vi.resetModules();
  });

  afterEach(async () => {
    const { resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();
    if (previousCronHome === undefined) {
      delete process.env.CODEBUDDY_CRON_HOME;
    } else {
      process.env.CODEBUDDY_CRON_HOME = previousCronHome;
    }
    vi.resetModules();
    await fs.rm(tempCronHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(['pause', 'resume', 'remove'])('does not report a successful %s when a peer removed the job', async action => {
    const { createCronjobTools } = await import('../../src/tools/registry/cronjob-tools.js');
    const { CronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    const [tool] = createCronjobTools();
    const created = await parseOutput(await tool!.execute({
      action: 'create', name: 'Shared job', at: '2035-01-01T00:00:00Z',
      command: { executable: process.execPath, args: ['-e', ''] },
    }));
    const { id } = created.job as { id: string };
    const operation = action === 'remove' ? 'removeJob' : action === 'pause' ? 'pauseJob' : 'resumeJob';
    const original = CronScheduler.prototype[operation];
    const spy = vi.spyOn(CronScheduler.prototype, operation).mockImplementationOnce(async function (this: InstanceType<typeof CronScheduler>, target) {
      await fs.writeFile(path.join(tempCronHome, 'jobs.json'), '[]');
      return original.call(this, target);
    });
    try {
      const result = await tool!.execute({ action, id });
      expect(result.success).toBe(false);
      expect(result.error).toContain(id);
    } finally { spy.mockRestore(); }
  });
});
