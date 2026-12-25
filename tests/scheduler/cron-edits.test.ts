import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CronScheduler } from '../../src/scheduler/cron-scheduler.js';

const spec = { name: 'one', type: 'every' as const, schedule: { every: 60000 }, task: { type: 'message' as const } };
let dir: string;
let local: CronScheduler;
let peer: CronScheduler;
let id: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cron-edits-'));
  const config = { persistPath: join(dir, 'jobs.json') };
  local = new CronScheduler(config);
  peer = new CronScheduler(config);
  id = (await local.addJob(spec)).id;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

for (const race of [false, true]) {
  // Change the row either before the call or after its first read.
  async function intervene(edit: () => Promise<unknown>) {
    if (!race) { await edit(); return; }
    const storage = local as unknown as { persistJobs(change: unknown): Promise<void> };
    const persist = storage.persistJobs.bind(local);
    vi.spyOn(storage, 'persistJobs').mockImplementationOnce(async change => {
      await edit();
      return persist(change);
    });
  }

  it('only reports an actual deletion, race=' + race, async () => {
    const deleted = vi.fn();
    local.on('job:deleted', deleted);
    await intervene(() => peer.removeJob(id));
    expect(await local.removeJob(id)).toBe(false);
    expect(deleted).not.toHaveBeenCalled();
    expect(local.getJob(id)).toBeUndefined();
  });

  it('does not seed an orphan notepad, race=' + race, async () => {
    await intervene(() => peer.removeJob(id));
    expect(await local.updateJob(id, { continuity: { notes: { key: 'sample' } } })).toBeNull();
    expect(existsSync(join(local.notepadDir, id + '.json'))).toBe(false);
    expect(await local.resumeJob(id)).toBe(false);
  });

  it('validates the resulting schedule against the current row, race=' + race, async () => {
    await intervene(() => peer.updateJob(id, { type: 'cron', schedule: { cron: '* * * * *' } }));
    await expect(local.updateJob(id, { schedule: { every: 100 } })).rejects.toThrow(/schedule/i);
    await peer.loadFromDisk();
    expect(peer.getJob(id)).toMatchObject({ type: 'cron', schedule: { cron: '* * * * *' } });
  });
}

it('rejects mixed schedule fields and type-only incompatible edits', async () => {
  await expect(local.updateJob(id, { schedule: { every: 1000, cron: '* * * * *' } })).rejects.toThrow(/schedule/i);
  await expect(local.updateJob(id, { type: 'at' })).rejects.toThrow(/schedule/i);
});

it('removes seeded notes after the first registry write is refused', async () => {
  const storage = local as unknown as { persistJobs(): Promise<void> };
  vi.spyOn(storage, 'persistJobs').mockRejectedValueOnce(new Error('refused'));
  await expect(local.addJob({ ...spec, continuity: { notes: { key: 'sample' } } })).rejects.toThrow('refused');
  expect(readdirSync(local.notepadDir)).toEqual([]);
});
