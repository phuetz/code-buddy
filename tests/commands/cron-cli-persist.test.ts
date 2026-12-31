import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * End-to-end CLI persistence: drive `registerCronCommands(program)` with
 * `parseAsync(...)` against a tempdir CODEBUDDY_CRON_HOME and assert that
 * `buddy cron add` writes a job with the correct task type / command / skill /
 * then into jobs.json. This proves the user-facing CLI path, not just the pure
 * builder.
 */

let tempCronHome: string;
let previousCronHome: string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

interface PersistedJob {
  id: string;
  type: string;
  then?: string;
  task: {
    type: string;
    command?: { executable: string; args?: string[] };
    skill?: string;
    skillRequest?: string;
  };
}

async function readJobs(): Promise<PersistedJob[]> {
  const raw = await fs.readFile(path.join(tempCronHome, 'jobs.json'), 'utf-8');
  return JSON.parse(raw) as PersistedJob[];
}

async function buildProgram(onRunComplete?: (code: number) => Promise<void>): Promise<Command> {
  const { registerCronCommands } = await import('../../src/commands/cron-cli/index.js');
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerCronCommands(program, { onRunComplete });
  return program;
}

describe('buddy cron add — CLI persistence', () => {
  beforeEach(async () => {
    previousCronHome = process.env.CODEBUDDY_CRON_HOME;
    tempCronHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-cron-cli-'));
    process.env.CODEBUDDY_CRON_HOME = tempCronHome;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.resetModules();
  });

  afterEach(async () => {
    const { resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();
    logSpy.mockRestore();
    if (previousCronHome === undefined) {
      delete process.env.CODEBUDDY_CRON_HOME;
    } else {
      process.env.CODEBUDDY_CRON_HOME = previousCronHome;
    }
    vi.resetModules();
    await fs.rm(tempCronHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it.each(['remove', 'pause', 'resume'])('fails %s when a peer removes the selected job', async action => {
    const program = await buildProgram();
    await program.parseAsync(['cron', 'add', 'race', '--every', '60000', '--message', 'sample'], { from: 'user' });
    const job = (await readJobs())[0]!;
    const { CronScheduler, getCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    const peer = new CronScheduler({ persistPath: path.join(tempCronHome, 'jobs.json') });
    const storage = getCronScheduler() as unknown as { persistJobs(change: unknown): Promise<void> };
    const persist = storage.persistJobs.bind(storage);
    const save = vi.spyOn(storage, 'persistJobs').mockImplementationOnce(async change => {
      expect(await peer.removeJob(job.id)).toBe(true);
      return persist(change);
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    logSpy.mockClear();
    try {
      const flags = action === 'remove' ? ['--yes'] : ['--json'];
      await expect(program.parseAsync(['cron', action, job.id, ...flags], { from: 'user' })).rejects.toThrow('exit');
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith('Cron job not found: ' + job.id);
      expect(logSpy).not.toHaveBeenCalled();
      expect(await readJobs()).toEqual([]);
    } finally { exit.mockRestore(); error.mockRestore(); save.mockRestore(); }
  });

  it.each([
    ['a1', /ambiguous/i],
    ['', /empty/i],
  ] as const)('rejects unsafe prefix %j without deleting either job', async (id, message) => {
    const program = await buildProgram();
    await program.parseAsync(['cron', 'add', 'first', '--every', '60000', '--message', 'one'], { from: 'user' });
    await program.parseAsync(['cron', 'add', 'second', '--every', '60000', '--message', 'two'], { from: 'user' });
    const jobs = await readJobs();
    jobs[0]!.id = 'a1-first';
    jobs[1]!.id = 'a1-second';
    await fs.writeFile(path.join(tempCronHome, 'jobs.json'), JSON.stringify(jobs), 'utf8');
    const { resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await resetCronScheduler();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    try {
      for (const flags of [[], ['--yes']]) {
        error.mockClear();
        await expect((await buildProgram()).parseAsync(['cron', 'remove', id, ...flags], { from: 'user' }))
          .rejects.toThrow('exit');
        expect(error).toHaveBeenCalledWith(expect.stringMatching(message));
      }
      expect(await readJobs()).toHaveLength(2);
    } finally { exit.mockRestore(); error.mockRestore(); }
  });

  it('requires explicit --yes before deleting a cron job', async () => {
    const program = await buildProgram();
    await program.parseAsync(['cron', 'add', 'guarded', '--every', '60000', '--message', 'one'], { from: 'user' });
    const job = (await readJobs())[0]!;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    try {
      await expect(program.parseAsync(['cron', 'remove', job.id], { from: 'user' })).rejects.toThrow('exit');
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/--yes/));
      expect(await readJobs()).toHaveLength(1);
    } finally { exit.mockRestore(); error.mockRestore(); }

    await (await buildProgram()).parseAsync(['cron', 'remove', job.id, '--yes'], { from: 'user' });
    expect(await readJobs()).toEqual([]);
  });

  it('executes a manual script through the real bridge without consuming its quota', async () => {
    const marker = path.join(tempCronHome, 'executed.txt');
    const command = { executable: process.execPath, args: ['-e',
      `require('fs').writeFileSync(${JSON.stringify(marker)}, 'SCRIPT_EXECUTED'); process.stdout.write('SCRIPT_EXECUTED')`] };
    await (await buildProgram()).parseAsync(['cron', 'add', 'Real manual script', '--every', '3600000', '--script', JSON.stringify(command)], { from: 'user' });
    const job = (await readJobs())[0]!;
    const { getCronScheduler } = await import('../../src/scheduler/cron-scheduler.js');
    await getCronScheduler().updateJob(job.id, { maxRuns: 1 });
    const deadline = getCronScheduler().getJob(job.id)!.nextRunAt!.getTime();
    const finished = vi.fn(async (_code: number) => {});
    await (await buildProgram(finished)).parseAsync(['cron', 'run', job.id, '--json'], { from: 'user' });
    expect(finished).toHaveBeenCalledWith(0);
    expect(await fs.readFile(marker, 'utf8')).toBe('SCRIPT_EXECUTED');
    expect(getCronScheduler().getJob(job.id)).toMatchObject({ runCount: 0, enabled: true });
    expect(getCronScheduler().getJob(job.id)!.nextRunAt!.getTime()).toBe(deadline);
    expect(logSpy.mock.calls.some(call => String(call[0]).includes('SCRIPT_EXECUTED'))).toBe(true);
  });

  it('returns a failing exit status for an actual script failure with JSON output', async () => {
    const previousExitCode = process.exitCode;
    try {
      await (await buildProgram()).parseAsync(['cron', 'add', 'Failing script', '--every', '3600000', '--script',
        JSON.stringify({ executable: process.execPath, args: ['-e', 'process.exit(5)'] })], { from: 'user' });
      const job = (await readJobs())[0]!;
      await (await buildProgram()).parseAsync(['cron', 'run', job.id, '--json'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0])).run.status).toBe('error');
    } finally { process.exitCode = previousExitCode; }
  });

  it('persists a script job created via `cron add --script`', async () => {
    const program = await buildProgram();
    await program.parseAsync([
      'node', 'buddy', 'cron', 'add', 'Nightly build',
      '--cron', '0 3 * * *',
      '--script', JSON.stringify({ executable: 'npm', args: ['run', 'build'] }),
    ]);

    const jobs = await readJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.type).toBe('cron');
    expect(jobs[0]?.task.type).toBe('script');
    expect(jobs[0]?.task.command).toEqual({ executable: 'npm', args: ['run', 'build'] });
  });

  it('persists a skill job created via `cron add --skill`', async () => {
    const program = await buildProgram();
    await program.parseAsync([
      'node', 'buddy', 'cron', 'add', 'Hourly cleanup',
      '--every', '3600000',
      '--skill', 'cleanup',
      '--skill-request', 'purge stale temp files',
    ]);

    const jobs = await readJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.task).toEqual({
      type: 'skill',
      skill: 'cleanup',
      skillRequest: 'purge stale temp files',
    });
  });

  it('persists a then chain target created via `cron add --then`', async () => {
    const program = await buildProgram();
    await program.parseAsync([
      'node', 'buddy', 'cron', 'add', 'Chained first',
      '--every', '60000',
      '--message', 'first',
      '--then', 'second-prefix',
    ]);

    const jobs = await readJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.then).toBe('second-prefix');
    expect(jobs[0]?.task.type).toBe('message');
  });

  it('edits a job to a script task and sets/clears then via `cron update`', async () => {
    const program = await buildProgram();
    await program.parseAsync([
      'node', 'buddy', 'cron', 'add', 'Editable',
      '--every', '60000',
      '--message', 'go',
      '--then', 'old-target',
    ]);
    const created = (await readJobs())[0];
    expect(created?.then).toBe('old-target');

    const program2 = await buildProgram();
    await program2.parseAsync([
      'node', 'buddy', 'cron', 'update', created!.id,
      '--script', JSON.stringify({ executable: 'git', args: ['fetch'] }),
      '--clear-then',
    ]);

    const updated = (await readJobs())[0];
    expect(updated?.task.type).toBe('script');
    expect(updated?.task.command).toEqual({ executable: 'git', args: ['fetch'] });
    expect(updated?.then).toBeUndefined();
  });
});
