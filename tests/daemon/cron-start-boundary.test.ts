import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const job: CronJob = { id: 'qa-start', name: 'QA start', type: 'every', schedule: { every: 60000 },
  task: { type: 'message', message: 'ordinary' }, status: 'active', enabled: true,
  createdAt: new Date(0), runCount: 0, errorCount: 0 };
function bridge() {
  return new CronAgentBridge({ apiKey: 'qa-known-key', maxToolRounds: 1, jobTimeoutMs: 500 });
}

describe('historical cron start boundary', () => {
  it('keeps a start-listener exception outside job error handling without the opt-in', async () => {
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', '');
    const b = bridge(); const failure = new Error('qa listener failed');
    const failed = vi.fn(); b.on('job:error', failed);
    b.on('job:start', () => { throw failure; });
    await expect(b.executeJob(job)).rejects.toBe(failure);
    expect(failed).not.toHaveBeenCalled();
  });
  it('keeps a recorder exception outside job error handling without the opt-in', async () => {
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'false');
    const b = bridge(); const failure = new Error('qa recorder failed');
    const recorder = b as unknown as { startRecordedRun(job: CronJob): string | undefined };
    vi.spyOn(recorder, 'startRecordedRun').mockImplementation(() => { throw failure; });
    const failed = vi.fn(); b.on('job:error', failed);
    await expect(b.executeJob(job)).rejects.toBe(failure);
    expect(failed).not.toHaveBeenCalled();
  });
  it('censors the start failure and clears active state under the opt-in', async () => {
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    vi.stubEnv('QA_PASSWORD', 'qa-password-start-fixture-73!');
    const b = bridge(); const failed = vi.fn(); b.on('job:error', failed);
    b.on('job:start', () => { throw new Error(process.env.QA_PASSWORD); });
    await expect(b.executeJob(job)).rejects.toThrow('[REDACTED:runtime]');
    expect(failed).toHaveBeenCalledTimes(1);
    expect(b.getActiveJobCount()).toBe(0);
  });
});
