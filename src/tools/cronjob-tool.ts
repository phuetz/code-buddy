import { importedHostRefusal } from '../security/imported-skill-host.js';
import { runInWorkspaceScope } from '../workspace/session-scope.js';
import { scopedSessionDirectory, sessionReplacesHost } from '../workspace/workspace-isolation.js';
import { buildCronJobSpec, type CronAddOptions } from '../commands/cron-cli/cron-job-spec.js';
import { getErrorMessage, type ToolResult } from '../types/index.js';
import type { CronJob, CronScheduler } from '../scheduler/cron-scheduler.js';

export type CronjobAction = 'list' | 'show' | 'create' | 'pause' | 'resume' | 'run' | 'remove';

export interface CronjobToolInput extends Record<string, unknown> {
  action?: unknown;
  id?: unknown;
  name?: unknown;
  every?: unknown;
  cron?: unknown;
  at?: unknown;
  message?: unknown;
  watchdog?: unknown;
  command?: unknown;
  skill?: unknown;
  skillRequest?: unknown;
  then?: unknown;
  preCheck?: unknown;
  continuity?: unknown;
  deliver?: unknown;
  format?: unknown;
}

const CRONJOB_ACTIONS = new Set<CronjobAction>([
  'list',
  'show',
  'create',
  'pause',
  'resume',
  'run',
  'remove',
]);

/** What the user can type instead, when the session may not manage the jobs. */
const CLI_COMMANDS: Readonly<Record<CronjobAction, string>> = {
  list: 'buddy cron list',
  show: 'buddy cron show <id>',
  create: 'buddy cron add <name> --cron "<expression>" --message "<text>"',
  pause: 'buddy cron pause <id>',
  resume: 'buddy cron resume <id>',
  run: 'buddy cron run <id>',
  remove: 'buddy cron remove <id>',
};

async function getLoadedCronScheduler(): Promise<CronScheduler> {
  const { getCronScheduler } = await import('../scheduler/cron-scheduler.js');
  const scheduler = getCronScheduler();
  await scheduler.loadFromDisk();
  return scheduler;
}

function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function normalizeNumberishString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return normalizeString(value);
}

function normalizeJsonOption(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function normalizeDeliver(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * A job runs later, outside any session: its commands must name the directory
 * they were asked for, or they would start in the one of the scheduler.
 */
function withSessionDirectory(value: unknown): unknown {
  const directory = scopedSessionDirectory();
  if (!directory) return value;
  if (Array.isArray(value)) return value.map(withSessionDirectory);
  if (typeof value !== 'object' || value === null) return value;
  const spec = { ...value } as Record<string, unknown>;
  const setDirectory = (key: string): void => {
    const given = spec[key];
    if (typeof given !== 'string' || !given.trim()) spec[key] = directory;
  };
  if (typeof spec.executable === 'string') setDirectory('cwd');
  if (spec.type === 'repo') setDirectory('repoDir');
  if (spec.type === 'disk') setDirectory('path');
  for (const key of ['command', 'checks']) if (key in spec) spec[key] = withSessionDirectory(spec[key]);
  return spec;
}

/**
 * A specification is an object, or its JSON text: read once, and only when the
 * text is an object. A text inside a text would skip the checks made before.
 */
function jobSpecification(value: unknown): string | undefined {
  let spec = value;
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try { spec = JSON.parse(value) as unknown; } catch { /* reported by the builder */ }
  }
  return normalizeJsonOption(withSessionDirectory(spec));
}

function buildCreateOptions(input: CronjobToolInput): CronAddOptions {
  return {
    every: normalizeNumberishString(input.every),
    cron: normalizeString(input.cron),
    at: normalizeString(input.at),
    message: normalizeString(input.message),
    watchdog: jobSpecification(input.watchdog),
    script: jobSpecification(input.command),
    skill: normalizeString(input.skill),
    skillRequest: normalizeString(input.skillRequest),
    then: normalizeString(input.then),
    preCheck: jobSpecification(input.preCheck),
    continuity: normalizeJsonOption(input.continuity),
    deliver: normalizeDeliver(input.deliver),
    format: normalizeString(input.format),
  };
}

/** `@file` is a shortcut of the command line: here it would read a file without any check. */
function fileShortcutRefusal(input: CronjobToolInput): string | undefined {
  const key = (['command', 'watchdog', 'preCheck', 'continuity'] as const).find((name) => {
    const value = input[name];
    return typeof value === 'string' && value.trim().startsWith('@');
  });
  return key && `cronjob: ${key} must be a JSON object, not the name of a file`;
}

function serializePayload(payload: Record<string, unknown>): ToolResult {
  return {
    success: true,
    output: JSON.stringify(payload, null, 2),
    data: payload,
  };
}

function parseAction(value: unknown): CronjobAction | undefined {
  if (typeof value !== 'string') return undefined;
  return CRONJOB_ACTIONS.has(value as CronjobAction) ? (value as CronjobAction) : undefined;
}

function requireId(input: CronjobToolInput, action: CronjobAction): string | ToolResult {
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    return { success: false, error: `cronjob: id is required for action "${action}"` };
  }
  return input.id.trim();
}

function jobGone(id: string): ToolResult {
  return { success: false, error: `cronjob: job not found: ${id}` };
}

function findCronJob(jobs: CronJob[], idOrPrefix: string): CronJob | ToolResult {
  const exact = jobs.find((job) => job.id === idOrPrefix);
  if (exact) return exact;

  const prefixMatches = jobs.filter((job) => job.id.startsWith(idOrPrefix));
  if (prefixMatches.length === 0) {
    return jobGone(idOrPrefix);
  }
  if (prefixMatches.length > 1) {
    return {
      success: false,
      error: `cronjob: id prefix "${idOrPrefix}" is ambiguous (${prefixMatches.length} matches)`,
    };
  }
  return prefixMatches[0] as CronJob;
}

function isToolResult(value: CronJob | string | ToolResult): value is ToolResult {
  return typeof value === 'object' && value !== null && 'success' in value;
}

async function getTargetJob(
  scheduler: CronScheduler,
  input: CronjobToolInput,
  action: CronjobAction,
): Promise<CronJob | ToolResult> {
  const id = requireId(input, action);
  if (isToolResult(id)) return id;
  return findCronJob(scheduler.listJobs(), id);
}

export async function executeCronjobTool(input: CronjobToolInput): Promise<ToolResult> {
  const refusal = importedHostRefusal();
  if (refusal) return refusal;
  const action = parseAction(input.action);
  if (!action) {
    return {
      success: false,
      error: `cronjob: action must be one of ${[...CRONJOB_ACTIONS].join(', ')}`,
    };
  }

  if (sessionReplacesHost()) {
    return {
      success: false,
      error: `cronjob: this session works in another project than the directory Code Buddy was started from, and scheduled jobs belong to the whole machine: they run outside the project, and the list shows those of every project. Give the user this command to type in a terminal: ${CLI_COMMANDS[action]}`,
    };
  }

  try {
    const scheduler = await getLoadedCronScheduler();

    if (action === 'list') {
      const jobs = scheduler.listJobs();
      return serializePayload({ action, count: jobs.length, jobs });
    }

    if (action === 'create') {
      const refusal = fileShortcutRefusal(input);
      if (refusal) return { success: false, error: refusal };
      const name = normalizeString(input.name) ?? '';
      const specResult = buildCronJobSpec(name, buildCreateOptions(input));
      if ('error' in specResult) {
        return { success: false, error: specResult.error };
      }
      const job = await scheduler.addJob(specResult.spec);
      return serializePayload({ action, job });
    }

    const job = await getTargetJob(scheduler, input, action);
    if (isToolResult(job)) return job;

    if (action === 'show') {
      return serializePayload({ action, job });
    }

    if (action === 'pause') {
      if (!await scheduler.pauseJob(job.id)) return jobGone(job.id);
      return serializePayload({ action, job: scheduler.getJob(job.id) ?? job });
    }

    if (action === 'resume') {
      if (!await scheduler.resumeJob(job.id)) return jobGone(job.id);
      return serializePayload({ action, job: scheduler.getJob(job.id) ?? job });
    }

    if (action === 'run') {
      const { isReliableCronEnv } = await import('../scheduler/cron-scheduler.js');
      if (isReliableCronEnv()) {
        // CODEBUDDY_CRON_RELIABLE: run through a real executor, never a fake success.
        const { attachReliableCronExecutor } = await import('../daemon/reliable-cron.js');
        await attachReliableCronExecutor(scheduler, { bridge: { notepadDir: scheduler.notepadDir } });
      }
      // Manual runs need a real executor too; keeps one already attached (reliable mode, host).
      const { ensureManualCronExecutor } = await import('../scheduler/manual-executor.js');
      await ensureManualCronExecutor(scheduler);
      // Outside the directory of the caller, as when its time comes. The turn still
      // owns the wait: cancelling it reaches the job.
      const run = await runInWorkspaceScope(undefined, () => scheduler.runJobNow(job.id));
      if (!run) {
        return jobGone(job.id);
      }
      const payload = { action, job: scheduler.getJob(job.id) ?? job, run };
      if (run.status === 'error') {
        return {
          success: false,
          error: run.error ?? 'cronjob: run failed',
          output: JSON.stringify(payload, null, 2),
          data: payload,
        };
      }
      return serializePayload(payload);
    }

    if (!await scheduler.removeJob(job.id)) return jobGone(job.id);
    return serializePayload({ action, job });
  } catch (error) {
    return { success: false, error: `cronjob: ${getErrorMessage(error)}` };
  }
}
