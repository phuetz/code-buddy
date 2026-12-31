/**
 * Pure cron job spec builders.
 *
 * Kept out of the CLI command module so a cron tool can build a spec without
 * loading the daemon scheduler (that import closed a cycle through the agent).
 */

import * as fs from 'fs';
import type { CronJob, ScheduleType } from '../../scheduler/cron-scheduler.js';
import { validateContinuity } from '../../scheduler/job-notepad.js';

export interface CronAddOptions {
  every?: string;
  cron?: string;
  at?: string;
  message?: string;
  watchdog?: string;
  /** Script-task command as inline JSON or @file: { executable, args?, cwd?, ... }. */
  script?: string;
  /** Skill-task: name of a registered skill to run without an agent. */
  skill?: string;
  /** Optional request string passed to the skill executor. */
  skillRequest?: string;
  /** Job-level chain target: id (or id prefix) to run on successful completion. */
  then?: string;
  preCheck?: string;
  continuity?: string;
  deliver?: string[];
  format?: string;
}

/** Who wrote the options. Only a person at the command line may name a file with `@file`. */
export interface CronSpecSource {
  fileReferences?: boolean;
}

export interface CronUpdateOptions extends CronAddOptions {
  name?: string;
  clearPreCheck?: boolean;
  clearDelivery?: boolean;
  /** Remove the job-level chain target. */
  clearThen?: boolean;
  json?: boolean;
}

export interface CronJobSpec {
  name: string;
  type: ScheduleType;
  schedule: CronJob['schedule'];
  task: CronJob['task'];
  delivery?: CronJob['delivery'];
  preCheck?: CronJob['preCheck'];
  continuity?: CronJob['continuity'];
  then?: string;
}

export type CronJobUpdates = Partial<Pick<
  CronJob,
  'name' | 'type' | 'schedule' | 'task' | 'delivery' | 'preCheck' | 'then' | 'continuity'
>>;

export type CronJobSpecResult = { spec: CronJobSpec } | { error: string };
export type CronJobUpdateResult = { updates: CronJobUpdates } | { error: string };

/**
 * Build (and validate) a CronJob spec from CLI options. Pure: no side effects,
 * fully unit-testable. Returns either a spec or a human-readable error.
 */
export function buildCronJobSpec(name: string, opts: CronAddOptions, source: CronSpecSource = {}): CronJobSpecResult {
  if (!name || !name.trim()) {
    return { error: 'cron add: a job name is required' };
  }

  // Exactly one schedule must be provided.
  const scheduleFlags = [opts.every, opts.cron, opts.at].filter((v) => v !== undefined);
  if (scheduleFlags.length === 0) {
    return { error: 'cron add: one of --every <ms>, --cron <expr> or --at <iso> is required' };
  }
  if (scheduleFlags.length > 1) {
    return { error: 'cron add: --every, --cron and --at are mutually exclusive' };
  }

  let type: ScheduleType;
  const schedule: CronJob['schedule'] = {};
  if (opts.every !== undefined) {
    const ms = Number(opts.every);
    if (!Number.isFinite(ms) || ms <= 0) {
      return { error: `cron add: --every must be a positive number of milliseconds (got "${opts.every}")` };
    }
    type = 'every';
    schedule.every = Math.trunc(ms);
  } else if (opts.cron !== undefined) {
    if (opts.cron.trim().split(/\s+/).length !== 5) {
      return { error: `cron add: --cron must be a 5-field expression (got "${opts.cron}")` };
    }
    type = 'cron';
    schedule.cron = opts.cron.trim();
  } else {
    const at = new Date(opts.at as string);
    if (Number.isNaN(at.getTime())) {
      return { error: `cron add: --at must be a valid ISO 8601 timestamp (got "${opts.at}")` };
    }
    // A one-shot in the past never fires (banc Hermes 20/10, tâche 10). A
    // minute of tolerance absorbs clock skew between the caller and here.
    const now = Date.now();
    if (at.getTime() < now - 60_000) {
      const suggestion = new Date(now + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      return { error: `cron add: --at ${at.toISOString()} is in the past (current time ${new Date(now).toISOString()}); use a future time such as ${suggestion}` };
    }
    type = 'at';
    schedule.at = at.toISOString();
  }

  // Task: exactly one of --message / --watchdog / --script / --skill.
  const taskResult = buildCronTask(opts, 'cron add', true, source);
  if ('error' in taskResult) return taskResult;
  const task = taskResult.task;

  const spec: CronJobSpec = { name: name.trim(), type, schedule, task };

  // Optional job-level chain target (valid on any task; the engine validates the
  // target at execution time, so forward references are allowed).
  if (opts.then !== undefined) {
    if (!opts.then.trim()) {
      return { error: 'cron add: --then must be a non-empty job id (or id prefix)' };
    }
    spec.then = opts.then.trim();
  }

  if (opts.continuity !== undefined) {
    const parsed = parseJsonOption(opts.continuity, '--continuity', source);
    if ('error' in parsed) return parsed;
    try { spec.continuity = validateContinuity(parsed.value); }
    catch (error) { return { error: `Invalid --continuity: ${String(error)}` }; }
  }

  // Optional pre-check gate.
  if (opts.preCheck !== undefined) {
    const parsed = parseJsonOption(opts.preCheck, '--pre-check', source);
    if ('error' in parsed) return parsed;
    const preCheck = parsed.value as CronJob['preCheck'];
    if (!preCheck || (preCheck.type !== 'file_changed' && preCheck.type !== 'command')) {
      return { error: '--pre-check config must have type "file_changed" or "command"' };
    }
    spec.preCheck = preCheck;
  }

  // Optional delivery.
  const targets = (opts.deliver ?? []).filter((t) => typeof t === 'string' && t.trim().length > 0);
  const format = opts.format;
  if (targets.length > 0 || format) {
    if (format && format !== 'full' && format !== 'summary') {
      return { error: '--format must be "full" or "summary"' };
    }
    spec.delivery = {
      ...(targets.length > 0 ? { targets } : {}),
      ...(format === 'summary' || format === 'full' ? { format } : {}),
    };
  }

  return { spec };
}

export function buildCronJobUpdates(job: CronJob, opts: CronUpdateOptions, source: CronSpecSource = {}): CronJobUpdateResult {
  const updates: CronJobUpdates = {};

  if (opts.name !== undefined) {
    if (!opts.name.trim()) {
      return { error: 'cron update: --name cannot be blank' };
    }
    updates.name = opts.name.trim();
  }

  const scheduleFlags = [opts.every, opts.cron, opts.at].filter((v) => v !== undefined);
  if (scheduleFlags.length > 1) {
    return { error: 'cron update: --every, --cron and --at are mutually exclusive' };
  }
  if (opts.every !== undefined) {
    const ms = Number(opts.every);
    if (!Number.isFinite(ms) || ms <= 0) {
      return { error: `cron update: --every must be a positive number of milliseconds (got "${opts.every}")` };
    }
    updates.type = 'every';
    updates.schedule = { every: Math.trunc(ms) };
  } else if (opts.cron !== undefined) {
    if (opts.cron.trim().split(/\s+/).length !== 5) {
      return { error: `cron update: --cron must be a 5-field expression (got "${opts.cron}")` };
    }
    updates.type = 'cron';
    updates.schedule = { cron: opts.cron.trim() };
  } else if (opts.at !== undefined) {
    const at = new Date(opts.at);
    if (Number.isNaN(at.getTime())) {
      return { error: `cron update: --at must be a valid ISO 8601 timestamp (got "${opts.at}")` };
    }
    updates.type = 'at';
    updates.schedule = { at: at.toISOString() };
  }

  const taskGiven =
    opts.message !== undefined ||
    opts.watchdog !== undefined ||
    opts.script !== undefined ||
    opts.skill !== undefined ||
    opts.skillRequest !== undefined;
  if (taskGiven) {
    const taskResult = buildCronTask(opts, 'cron update', false, source);
    if ('error' in taskResult) return taskResult;
    updates.task = taskResult.task;
  }

  if (opts.then !== undefined && opts.clearThen) {
    return { error: 'cron update: --then and --clear-then are mutually exclusive' };
  }
  if (opts.clearThen) {
    updates.then = undefined;
  } else if (opts.then !== undefined) {
    if (!opts.then.trim()) {
      return { error: 'cron update: --then must be a non-empty job id (or id prefix)' };
    }
    updates.then = opts.then.trim();
  }

  if (opts.continuity !== undefined) {
    const parsed = parseJsonOption(opts.continuity, '--continuity', source);
    if ('error' in parsed) return parsed;
    try { updates.continuity = validateContinuity(parsed.value); }
    catch (error) { return { error: `Invalid --continuity: ${String(error)}` }; }
  }

  if (opts.preCheck !== undefined && opts.clearPreCheck) {
    return { error: 'cron update: --pre-check and --clear-pre-check are mutually exclusive' };
  }
  if (opts.clearPreCheck) {
    updates.preCheck = undefined;
  } else if (opts.preCheck !== undefined) {
    const parsed = parseJsonOption(opts.preCheck, '--pre-check', source);
    if ('error' in parsed) return parsed;
    const preCheck = parsed.value as CronJob['preCheck'];
    if (!preCheck || (preCheck.type !== 'file_changed' && preCheck.type !== 'command')) {
      return { error: '--pre-check config must have type "file_changed" or "command"' };
    }
    updates.preCheck = preCheck;
  }

  const targets = (opts.deliver ?? []).filter((t) => typeof t === 'string' && t.trim().length > 0);
  if (opts.clearDelivery && (targets.length > 0 || opts.format !== undefined)) {
    return { error: 'cron update: --clear-delivery cannot be combined with --deliver or --format' };
  }
  if (opts.clearDelivery) {
    updates.delivery = undefined;
  } else if (targets.length > 0 || opts.format !== undefined) {
    if (opts.format && opts.format !== 'full' && opts.format !== 'summary') {
      return { error: '--format must be "full" or "summary"' };
    }
    updates.delivery = {
      ...(job.delivery ?? {}),
      ...(targets.length > 0 ? { targets } : {}),
      ...(opts.format === 'summary' || opts.format === 'full' ? { format: opts.format } : {}),
    };
  }

  if (Object.keys(updates).length === 0) {
    return { error: 'cron update: specify at least one field to update' };
  }

  return { updates };
}

/**
 * Build (and validate) a task from CLI options. Exactly one of --message,
 * --watchdog, --script or --skill is allowed. When `messageRequired` is true (on
 * `add`), at least one task source must be present; on `update` the caller only
 * invokes this when a task flag was given, so it may be relaxed.
 */
function buildCronTask(
  opts: CronAddOptions,
  ctx: string,
  messageRequired: boolean,
  source: CronSpecSource,
): { task: CronJob['task'] } | { error: string } {
  if (opts.skillRequest !== undefined && opts.skill === undefined) {
    return { error: `${ctx}: --skill-request requires --skill` };
  }
  const provided = [opts.message, opts.watchdog, opts.script, opts.skill].filter(
    (v) => v !== undefined,
  );
  if (provided.length > 1) {
    return { error: `${ctx}: --message, --watchdog, --script and --skill are mutually exclusive` };
  }

  if (opts.watchdog !== undefined) {
    const parsed = parseJsonOption(opts.watchdog, '--watchdog', source);
    if ('error' in parsed) return parsed;
    const watchdog = parsed.value as CronJob['task']['watchdog'];
    if (!watchdog || !Array.isArray(watchdog.checks) || watchdog.checks.length === 0) {
      return { error: '--watchdog config must include a non-empty "checks" array' };
    }
    return { task: { type: 'watchdog', watchdog } };
  }

  if (opts.script !== undefined) {
    const parsed = parseJsonOption(opts.script, '--script', source);
    if ('error' in parsed) return parsed;
    const command = parsed.value as CronJob['task']['command'];
    if (!command || typeof command.executable !== 'string' || command.executable.trim().length === 0) {
      return { error: '--script config must include a non-empty "executable" string' };
    }
    return { task: { type: 'script', command } };
  }

  if (opts.skill !== undefined) {
    if (!opts.skill.trim()) {
      return { error: `${ctx}: --skill must be a non-empty skill name` };
    }
    const task: CronJob['task'] = { type: 'skill', skill: opts.skill.trim() };
    if (opts.skillRequest !== undefined && opts.skillRequest.trim().length > 0) {
      task.skillRequest = opts.skillRequest;
    }
    return { task };
  }

  if (opts.message !== undefined) {
    if (!opts.message.trim()) {
      return { error: `${ctx}: --message cannot be blank` };
    }
    return { task: { type: 'message', message: opts.message } };
  }

  if (messageRequired) {
    return { error: `${ctx}: --message is required unless --watchdog, --script or --skill is given` };
  }
  // Unreachable on update (caller gates on a task flag being present), but keep
  // a defined fallback so the type is exhaustive.
  return { error: `${ctx}: no task specified` };
}

function parseJsonOption(
  raw: string,
  flag: string,
  source: CronSpecSource,
): { value: unknown } | { error: string } {
  let text = raw;
  if (raw.startsWith('@')) {
    if (!source.fileReferences) return { error: `${flag}: expected JSON, not the name of a file` };
    const filePath = raw.slice(1);
    try {
      text = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      return { error: `${flag}: cannot read file ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  try {
    return { value: JSON.parse(text) };
  } catch (err) {
    return { error: `${flag}: invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}
