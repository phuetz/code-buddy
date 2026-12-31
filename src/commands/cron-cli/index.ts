/**
 * `buddy cron` — author and manage scheduled cron jobs from the CLI.
 *
 * Hermes Agent exposes `hermes cron` for unattended scheduled work. Code
 * Buddy's CronScheduler previously had no user-facing authoring surface — jobs
 * could only be created programmatically. This wires the scheduler's job model
 * (including the new `watchdog` task type and `preCheck` gate) to the CLI:
 *
 *   buddy cron list [--json]
 *   buddy cron show <id> [--json]
 *   buddy cron pause <id> [--json]
 *   buddy cron resume <id> [--json]
 *   buddy cron run <id> [--json]
 *   buddy cron update <id> [--name <name>] [--every <ms>|--cron <expr>|--at <iso>]
 *   buddy cron remove <id> --yes
 *   buddy cron add <name> --every <ms>|--cron <expr>|--at <iso>
 *        [--message <text> | --watchdog <json|@file> | --script <json|@file> | --skill <id>]
 *        [--skill-request <text>] [--then <jobId>] [--pre-check <json|@file>]
 *        [--deliver <type:id>...] [--format full|summary]
 *
 * The job-spec construction is a pure, tested helper (`buildCronJobSpec`); the
 * Commander actions stay thin wrappers around the scheduler singleton.
 */

import type { Command } from 'commander';
import type { CronJob, CronScheduler } from '../../scheduler/cron-scheduler.js';

export {
  buildCronJobSpec,
  buildCronJobUpdates,
  type CronAddOptions,
  type CronJobSpec,
  type CronJobSpecResult,
  type CronJobUpdateResult,
  type CronJobUpdates,
  type CronUpdateOptions,
} from './cron-job-spec.js';
import {
  buildCronJobSpec,
  buildCronJobUpdates,
  type CronAddOptions,
  type CronUpdateOptions,
} from './cron-job-spec.js';
import { cronChainNeedsAgent } from '../../daemon/cron-agent-factory.js';


function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function getLoadedCronScheduler(): Promise<CronScheduler> {
  const { getCronScheduler } = await import('../../scheduler/cron-scheduler.js');
  const scheduler = getCronScheduler();
  await loadPersistedJobs(scheduler);
  return scheduler;
}

function missingCronJob(id: string): never {
  console.error(`Cron job not found: ${id}`);
  process.exit(1);
}

function requireCronJob(jobs: CronJob[], id: string): CronJob {
  const normalizedId = id.trim();
  if (!normalizedId) {
    console.error('Cron job id must not be empty');
    process.exit(1);
  }
  const exact = jobs.find((job) => job.id === normalizedId);
  if (exact) return exact;
  const matches = jobs.filter((job) => job.id.startsWith(normalizedId));
  if (matches.length > 1) {
    console.error(`Cron job id prefix is ambiguous: ${normalizedId}`);
    process.exit(1);
  }
  const job = matches[0];
  if (!job) missingCronJob(normalizedId);
  return job;
}

/**
 * Reliable mode (`CODEBUDDY_CRON_RELIABLE`): an LLM run leaves handles alive
 * (MCP clients, singleton watchers) that would keep `cron run` from returning.
 * Same pattern as headless mode in src/index.ts: set the exit code so a clean
 * event-loop drain exits normally, and force the exit after a short grace
 * period that lets stdout flush. The timer is unref'd, so it never delays an
 * exit that happens on its own.
 */
export function exitAfterReliableRun(code: number, graceMs = 1500): void {
  process.exitCode = code;
  const fallbackExitTimer = setTimeout(() => {
    process.exit(code);
  }, graceMs);
  fallbackExitTimer.unref();
}

export function registerCronCommands(
  program: Command,
  lifecycle: { onRunComplete?: (code: number) => Promise<void> } = {},
): void {
  const cron = program
    .command('cron')
    .description('Author and manage scheduled cron jobs (incl. watchdog + pre-check)');

  cron
    .command('list')
    .description('List scheduled cron jobs')
    .option('--json', 'output JSON')
    .action(async (opts: { json?: boolean }) => {
      const scheduler = await getLoadedCronScheduler();
      const jobs = scheduler.listJobs();
      if (opts.json) {
        console.log(JSON.stringify({ count: jobs.length, jobs }, null, 2));
        return;
      }
      if (jobs.length === 0) {
        console.log('No cron jobs. Use `buddy cron add` to create one.');
        return;
      }
      console.log(`\nCron jobs (${jobs.length}):`);
      for (const job of jobs) {
        const status = job.enabled ? '+' : '-';
        const next = job.nextRunAt ? new Date(job.nextRunAt).toISOString() : 'n/a';
        console.log(`  ${status} [${job.id.slice(0, 8)}] ${job.name}  (${job.task.type}, ${job.type})  next: ${next}`);
      }
      console.log('');
    });

  cron
    .command('show <id>')
    .description('Show one cron job')
    .option('--json', 'output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const scheduler = await getLoadedCronScheduler();
      const job = requireCronJob(scheduler.listJobs(), id);
      console.log(JSON.stringify(job, null, 2));
      if (!opts.json) { /* JSON is the readable form for a full job */ }
    });

  cron
    .command('pause <id>')
    .description('Pause a cron job by id (or id prefix)')
    .option('--json', 'output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const scheduler = await getLoadedCronScheduler();
      const job = requireCronJob(scheduler.listJobs(), id);
      if (!await scheduler.pauseJob(job.id)) return missingCronJob(id);
      const updated = scheduler.getJob(job.id) ?? job;
      if (opts.json) {
        console.log(JSON.stringify({ action: 'pause', job: updated }, null, 2));
        return;
      }
      console.log(`Cron job paused: [${updated.id.slice(0, 8)}] ${updated.name}`);
    });

  cron
    .command('resume <id>')
    .description('Resume a cron job by id (or id prefix)')
    .option('--json', 'output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const scheduler = await getLoadedCronScheduler();
      const job = requireCronJob(scheduler.listJobs(), id);
      if (!await scheduler.resumeJob(job.id)) return missingCronJob(id);
      const updated = scheduler.getJob(job.id) ?? job;
      if (opts.json) {
        console.log(JSON.stringify({ action: 'resume', job: updated }, null, 2));
        return;
      }
      console.log(`Cron job resumed: [${updated.id.slice(0, 8)}] ${updated.name}`);
    });

  cron
    .command('run <id>')
    .description('Run a cron job immediately by id (or id prefix)')
    .option('--json', 'output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const scheduler = await getLoadedCronScheduler();
      const job = requireCronJob(scheduler.listJobs(), id);
      const { isReliableCronEnv } = await import('../../scheduler/cron-scheduler.js');
      const reliableCron = isReliableCronEnv();
      // Default mode attaches CronAgentBridge too. Register before that attach
      // whenever this job or a chained job can run an agent turn.
      if (cronChainNeedsAgent(scheduler.listJobs(), job.id)) {
        await import('../../daemon/register-cron-agent.js');
      }
      if (reliableCron) {
        // CODEBUDDY_CRON_RELIABLE: run through a real executor, never a fake success.
        const { attachReliableCronExecutor } = await import('../../daemon/reliable-cron.js');
        await attachReliableCronExecutor(scheduler, { bridge: { notepadDir: scheduler.notepadDir } });
      }
      // Manual runs need a real executor too; keeps one already attached (reliable mode, host).
      const { ensureManualCronExecutor } = await import('../../scheduler/manual-executor.js');
      await ensureManualCronExecutor(scheduler);
      const run = await scheduler.runJobNow(job.id);
      if (!run) {
        console.error(`Cron job not found: ${id}`);
        process.exit(1);
        return;
      }
      const updated = scheduler.getJob(job.id) ?? job;
      const deliveryResult = run.result && typeof run.result === 'object'
        ? run.result as { deliveryAccepted?: boolean; deliveryError?: string } : undefined;
      const acceptanceError = process.env.CODEBUDDY_DURABLE_DELIVERY === 'true' &&
        deliveryResult?.deliveryAccepted === false && typeof deliveryResult.deliveryError === 'string';
      const exitCode = run.status === 'error' || acceptanceError ? 1 : 0;
      if (exitCode !== 0) process.exitCode = 1;
      if (opts.json) {
        console.log(JSON.stringify({ action: 'run', job: updated, run }, null, 2));
        await lifecycle.onRunComplete?.(exitCode);
        // Reliable mode: a failed run is a failed command, also for scripts reading JSON.
        if (reliableCron) exitAfterReliableRun(exitCode);
        return;
      }
      const duration = run.duration !== undefined ? `${run.duration}ms` : 'n/a';
      console.log(`Cron job run completed: [${updated.id.slice(0, 8)}] ${updated.name} (${run.status}, ${duration})`);
      if (acceptanceError) console.error(`Durable delivery was not accepted: ${deliveryResult?.deliveryError}`);
      await lifecycle.onRunComplete?.(exitCode);
      if (run.status === 'error') {
        process.exit(1);
      }
      if (reliableCron) exitAfterReliableRun(exitCode);
    });

  cron
    .command('update <id>')
    .description('Update a cron job by id (or id prefix)')
    .option('--name <name>', 'replace the job name')
    .option('--every <ms>', 'replace schedule with every N milliseconds')
    .option('--cron <expr>', 'replace schedule with a 5-field cron expression')
    .option('--at <iso>', 'replace schedule with a one-shot ISO 8601 timestamp')
    .option('--message <text>', 'replace task with an agent message')
    .option('--watchdog <json>', 'replace task with watchdog config as inline JSON or @file')
    .option('--script <json>', 'replace task with a no-agent command as inline JSON or @file')
    .option('--skill <id>', 'replace task with a no-agent skill run')
    .option('--skill-request <text>', 'request string passed to the skill executor')
    .option('--then <jobId>', 'chain: run this job id (or prefix) on successful completion')
    .option('--clear-then', 'remove the chain target')
    .option('--continuity <json>', 'per-job continuity: true, false, or {enabled, notes}; inline JSON or @file')
    .option('--pre-check <json>', 'replace pre-check gate as inline JSON or @file')
    .option('--clear-pre-check', 'remove the pre-check gate')
    .option('--deliver <target>', 'replace delivery targets type:id (repeatable)', collectOption, [])
    .option('--clear-delivery', 'remove delivery configuration')
    .option('--format <fmt>', 'delivery body format: full|summary')
    .option('--json', 'output JSON')
    .action(async (id: string, opts: CronUpdateOptions) => {
      const scheduler = await getLoadedCronScheduler();
      const job = requireCronJob(scheduler.listJobs(), id);
      const result = buildCronJobUpdates(job, opts, { fileReferences: true });
      if ('error' in result) {
        console.error(result.error);
        process.exit(1);
        return;
      }
      const updated = await scheduler.updateJob(job.id, result.updates);
      if (!updated) {
        console.error(`Cron job not found: ${id}`);
        process.exit(1);
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ action: 'update', job: updated }, null, 2));
        return;
      }
      console.log(`Cron job updated: [${updated.id.slice(0, 8)}] ${updated.name}`);
    });

  cron
    .command('add <name>')
    .description('Add a cron job (message or --watchdog), with optional --pre-check and --deliver')
    .option('--every <ms>', 'run every N milliseconds')
    .option('--cron <expr>', '5-field cron expression')
    .option('--at <iso>', 'run once at an ISO 8601 timestamp')
    .option('--message <text>', 'agent message to run (default task)')
    .option('--watchdog <json>', 'watchdog config as inline JSON or @file (no-LLM monitor)')
    .option('--script <json>', 'no-agent command as inline JSON or @file: { executable, args?, cwd?, ... }')
    .option('--skill <id>', 'no-agent skill run by registered skill name')
    .option('--skill-request <text>', 'request string passed to the skill executor')
    .option('--then <jobId>', 'chain: run this job id (or prefix) on successful completion')
    .option('--continuity <json>', 'per-job continuity: true, false, or {enabled, notes}; inline JSON or @file')
    .option('--pre-check <json>', 'pre-check gate as inline JSON or @file')
    .option('--deliver <target>', 'delivery target type:id (repeatable)', collectOption, [])
    .option('--format <fmt>', 'delivery body format: full|summary')
    .action(async (name: string, opts: CronAddOptions) => {
      const result = buildCronJobSpec(name, opts, { fileReferences: true });
      if ('error' in result) {
        console.error(result.error);
        process.exit(1);
        return;
      }
      const scheduler = await getLoadedCronScheduler();
      const job = await scheduler.addJob(result.spec);
      console.log(`Cron job created: [${job.id.slice(0, 8)}] ${job.name} (${job.task.type}, ${job.type})`);
    });

  cron
    .command('remove <id>')
    .description('Remove a cron job by id or unique prefix (requires --yes)')
    .option('-y, --yes', 'confirm permanent removal')
    .action(async (id: string, opts: { yes?: boolean }) => {
      const scheduler = await getLoadedCronScheduler();
      const job = requireCronJob(scheduler.listJobs(), id);
      if (!opts.yes) {
        console.error(`Removal requires confirmation. Re-run with --yes to remove cron job ${job.id}.`);
        process.exit(1);
        return;
      }
      if (!await scheduler.removeJob(job.id)) return missingCronJob(id);
      console.log(`Cron job removed: [${job.id.slice(0, 8)}] ${job.name}`);
    });
}

/**
 * Load persisted jobs into the scheduler without starting its tick loop, so a
 * one-shot CLI command sees the existing job set before mutating it.
 */
async function loadPersistedJobs(
  scheduler: CronScheduler,
): Promise<void> {
  await scheduler.loadFromDisk();
}
