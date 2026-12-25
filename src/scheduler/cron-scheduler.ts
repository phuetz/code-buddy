/**
 * Cron Scheduler
 *
 * Gateway-integrated job scheduler supporting:
 * - One-shot (at) - ISO 8601 timestamp
 * - Fixed intervals (every) - millisecond-based
 * - Cron expressions (cron) - 5-field syntax + timezone
 *
 * Advanced enterprise architecture for cron scheduling system.
 */

import { runDetachedFromTurn } from '../utils/turn-cancellation.js';
import { secretBoundary, boundaryDiagnostic } from '../security/secret-boundary.js';
import { isSecretBoundaryEnabled } from '../security/runtime-secrets.js';
import { writePrivateOutput, ensurePrivateOutputDirectory } from '../security/private-output.js';
import { EventEmitter } from 'events';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { homedir } from 'os';
import { logger } from '../utils/logger.js';
import { canonicalizeTimeZone, resolveZonedDateTime } from '../life-rhythm/day-context.js';
import { findNextZonedMinute } from '../life-rhythm/zoned-minute.js';
import type { CronPreCheck } from './pre-check-runner.js';
import type { CronWatchdog } from './watchdog-handlers.js';

/**
 * `CODEBUDDY_CRON_RELIABLE=true|1` — opt-in "reliable cron" mode (see
 * docs/cron-fiable.md). Overdue recurring jobs are rescheduled in both modes.
 */
export function isReliableCronEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.CODEBUDDY_CRON_RELIABLE?.trim().toLowerCase();
  return value === 'true' || value === '1';
}
import { tryCronLock, withCronLock } from './cron-lock.js';
import { readJsonAtomicSync, writeFileAtomicSync, readTextAtomic, writeFileAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import {
  JobNotepadStore,
  isContinuityEnabled,
  persistableContinuity,
  validateContinuity,
  type ContinuityFlag,
} from './job-notepad.js';

/** Exponential backoff delays in ms: 30s, 1m, 5m, 15m, 60m */
const BACKOFF_DELAYS_MS = [30_000, 60_000, 300_000, 900_000, 3_600_000];

/** Maximum chain depth to guard against cyclic `then` references (A→B→A). */
const MAX_CHAIN_DEPTH = 10;

// ============================================================================
// Types
// ============================================================================

export type ScheduleType = 'at' | 'every' | 'cron';

export type JobStatus = 'active' | 'paused' | 'completed' | 'error';

export interface CronJob {
  /** Unique job ID */
  id: string;
  /** Job name/label */
  name: string;
  /** Job description */
  description?: string;
  /** Schedule type */
  type: ScheduleType;
  /** Schedule specification */
  schedule: {
    /** ISO 8601 timestamp for 'at' type */
    at?: string;
    /** Interval in milliseconds for 'every' type */
    every?: number;
    /** Cron expression for 'cron' type (5-field) */
    cron?: string;
    /** IANA timezone (default: local) */
    timezone?: string;
  };
  /** Task to execute */
  task: {
    /**
     * Task type.
     * - `message`/`tool`/`agent` instantiate a CodeBuddyAgent (LLM-backed).
     * - `watchdog` runs a non-LLM monitor (disk/http/repo/build).
     * - `script` runs a bounded allowlisted command WITHOUT an agent.
     * - `skill` loads a named skill from the SkillsHub/registry and runs it
     *   WITHOUT instantiating the full agent loop.
     */
    type: 'message' | 'tool' | 'agent' | 'watchdog' | 'script' | 'skill';
    /** Message content (for message type) */
    message?: string;
    /** Tool name and arguments (for tool type) */
    tool?: {
      name: string;
      arguments: Record<string, unknown>;
    };
    /** Agent ID (for agent type) */
    agentId?: string;
    /** Model override */
    model?: string;
    /** Watchdog config (for watchdog type) — disk/http/repo/build checks. */
    watchdog?: CronWatchdog;
    /**
     * Script command (for `script` type) — spawned without a shell, with an
     * executable allowlist and a bounded timeout. No agent, no provider call.
     */
    command?: {
      executable: string;
      args?: string[];
      cwd?: string;
      /** Extra allowed executables (basename match), merged with defaults. */
      allowedExecutables?: string[];
      /** Command timeout in ms (default 600000, clamped). */
      timeoutMs?: number;
    };
    /** Skill name to load and execute (for `skill` type). */
    skill?: string;
    /** Optional request string passed to the skill executor as `request`. */
    skillRequest?: string;
  };
  /**
   * Optional non-LLM pre-check. When present, it is evaluated before the task;
   * if it decides nothing changed, the expensive task is skipped with evidence.
   * `lastFingerprint` is updated and persisted across runs by the bridge,
   * but only after a successful evaluation (skip or completed task) — a failed
   * run must not consume the fingerprint, so an unchanged source can retry.
   */
  preCheck?: CronPreCheck;
  /**
   * Opt-in per-job bounded continuity (scratchpad + last successful output).
   * Off by default: agent prompts stay byte-identical. Notes passed at
   * create/update are stored in the isolated notepad file, not in jobs.json.
   */
  continuity?: ContinuityFlag;
  /** Delivery options */
  delivery?: {
    /** Delivery mode: 'channel' (default), 'webhook', or 'none' (silent, no notification) */
    mode?: 'channel' | 'webhook' | 'none';
    /** Channel to deliver to (single, kept for backward compatibility) */
    channel?: string;
    /** Multiple `type:id` channel targets for fan-out delivery */
    targets?: string[];
    /** Body format: 'full' (default) or mobile-safe 'summary' (redacted + truncated) */
    format?: 'full' | 'summary';
    /** Session key */
    sessionKey?: string;
    /** Webhook URL */
    webhookUrl?: string;
  };
  /** Distinguishes an explicit scheduling decision, even a repeated resume. */
  scheduleRevision?: string;
  /** Job status */
  status: JobStatus;
  /** Creation timestamp */
  createdAt: Date;
  /** Last run timestamp */
  lastRunAt?: Date;
  /** Next run timestamp */
  nextRunAt?: Date;
  /** Run count */
  runCount: number;
  /** Error count */
  errorCount: number;
  /** Last error */
  lastError?: string;
  /** Max runs (undefined = unlimited) */
  maxRuns?: number;
  /** Random stagger in milliseconds added to scheduled time (spreads load for concurrent jobs) */
  staggerMs?: number;
  /** Current backoff level (0 = no backoff) — incremented on error, reset on success */
  backoffLevel?: number;
  /** Next retry time when in backoff state */
  nextRetryAt?: Date;
  /** Enabled flag */
  enabled: boolean;
  /** Session target: 'current' binds to creating session, 'new' creates fresh session, or specific session ID */
  sessionTarget?: 'current' | 'new' | string;
  /** Resolved session ID (populated when sessionTarget='current' at creation time) */
  resolvedSessionId?: string;
  /**
   * Chained job: when this job completes successfully, the job whose id (or id
   * prefix) matches `then` is enqueued for immediate execution. Validated at
   * execution time (the target need not exist when this job is created).
   */
  then?: string;
}

export interface JobRun {
  id: string;
  jobId: string;
  startedAt: Date;
  completedAt?: Date;
  status: 'running' | 'success' | 'error';
  result?: unknown;
  error?: string;
  duration?: number;
  /** Structured output from this job run, passed as inputData to chained jobs. */
  outputData?: string;
  /** Input data received from a parent job in a chain. */
  inputData?: string;
}

export interface CronSchedulerConfig {
  /** Jobs persist path */
  persistPath: string;
  /** Run history path */
  historyPath: string;
  /** Max history entries per job */
  maxHistoryPerJob: number;
  /** Tick interval in ms */
  tickIntervalMs: number;
  /** Default timezone */
  defaultTimezone: string;
}

const DEFAULT_CRON_ROOT = process.env.CODEBUDDY_CRON_HOME
  ? path.resolve(process.env.CODEBUDDY_CRON_HOME)
  : path.join(homedir(), '.codebuddy', 'cron');

export const DEFAULT_CRON_SCHEDULER_CONFIG: CronSchedulerConfig = {
  persistPath: path.join(DEFAULT_CRON_ROOT, 'jobs.json'),
  historyPath: path.join(DEFAULT_CRON_ROOT, 'runs'),
  maxHistoryPerJob: 100,
  tickIntervalMs: 1000,
  defaultTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
};

export interface CronSchedulerEvents {
  'job:created': (job: CronJob) => void;
  'job:updated': (job: CronJob) => void;
  'job:deleted': (jobId: string) => void;
  'job:run:start': (run: JobRun) => void;
  'job:run:complete': (run: JobRun) => void;
  'job:run:error': (run: JobRun, error: Error) => void;
  'error': (error: Error) => void;
}

// ============================================================================
// Cron Parser (5-field)
// ============================================================================

interface CronFields {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
}

function parseCronExpression(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression: expected 5 fields, got ${parts.length}`);
  }
  const [minuteField, hourField, domField, monthField, dowField] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  const fields = {
    minute: parseField(minuteField, 0, 59),
    hour: parseField(hourField, 0, 23),
    dayOfMonth: parseField(domField, 1, 31),
    month: parseField(monthField, 1, 12),
    dayOfWeek: parseField(dowField, 0, 6),
  };
  if (Object.values(fields).some((field) => field.length === 0)) {
    throw new Error(`Invalid cron expression: one or more fields contain no valid value (${expr})`);
  }
  return fields;
}

function parseField(field: string, min: number, max: number): number[] {
  const values: Set<number> = new Set();

  for (const part of field.split(',')) {
    if (part === '*') {
      for (let i = min; i <= max; i++) values.add(i);
    } else if (part.includes('/')) {
      const [range = '', stepStr] = part.split('/');
      const step = stepStr === undefined ? NaN : parseInt(stepStr, 10);
      if (!Number.isFinite(step) || step <= 0) continue;
      let start = min;
      let end = max;

      if (range !== '*') {
        if (range.includes('-')) {
          const [s, e] = range.split('-').map(n => parseInt(n, 10));
          start = s ?? NaN;
          end = e ?? NaN;
        } else {
          start = parseInt(range, 10);
        }
      }

      for (let i = start; i <= end; i += step) values.add(i);
    } else if (part.includes('-')) {
      const [start, end] = part.split('-').map(n => parseInt(n, 10));
      for (let i = start ?? NaN; i <= (end ?? NaN); i++) values.add(i);
    } else {
      values.add(parseInt(part, 10));
    }
  }

  return Array.from(values).filter(v => v >= min && v <= max).sort((a, b) => a - b);
}

interface ZonedCronParts {
  localDate: string;
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  dayOfWeek: number;
}

const CRON_WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
const cronFormatterCache = new Map<string, Intl.DateTimeFormat>();

function cronFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = cronFormatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA-u-ca-iso8601-nu-latn', {
      timeZone: timezone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    cronFormatterCache.set(timezone, formatter);
  }
  return formatter;
}

function zonedCronParts(date: Date, timezone?: string): ZonedCronParts {
  if (!timezone) {
    return {
      localDate: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
      minute: date.getMinutes(),
      hour: date.getHours(),
      dayOfMonth: date.getDate(),
      month: date.getMonth() + 1,
      dayOfWeek: date.getDay(),
    };
  }

  const values = new Map(
    cronFormatter(timezone).formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );
  const year = Number(values.get('year'));
  const month = Number(values.get('month'));
  const dayOfMonth = Number(values.get('day'));
  const hour = Number(values.get('hour'));
  const minute = Number(values.get('minute'));
  const dayOfWeek = CRON_WEEKDAY_INDEX[values.get('weekday') ?? ''];
  if ([year, month, dayOfMonth, hour, minute, dayOfWeek].some((value) => !Number.isInteger(value))) {
    throw new Error(`Unable to resolve cron civil time in ${timezone}`);
  }
  return {
    localDate: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(dayOfMonth).padStart(2, '0')}`,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek: dayOfWeek!,
  };
}

function localMinuteKey(parts: ZonedCronParts): string {
  return `${parts.localDate}T${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

function isUnrestrictedDaily(fields: CronFields): boolean {
  return fields.dayOfMonth.length === 31
    && fields.month.length === 12
    && fields.dayOfWeek.length === 7;
}

function getNextCronTime(
  fields: CronFields,
  after: Date = new Date(),
  timezone?: string,
  previousLocalMinute?: string
): Date {
  const canonicalTimeZone = timezone ? canonicalizeTimeZone(timezone) : undefined;
  const dailyCandidates = fields.hour.length * fields.minute.length;
  if (canonicalTimeZone && isUnrestrictedDaily(fields) && dailyCandidates <= 64) {
    const candidates = fields.hour.flatMap((hour) => fields.minute.map((minute) => (
      findNextZonedMinute(after, canonicalTimeZone, hour, minute).instant
    ))).filter((candidate) => (
      localMinuteKey(zonedCronParts(candidate, canonicalTimeZone)) !== previousLocalMinute
    ));
    candidates.sort((left, right) => left.getTime() - right.getTime());
    if (candidates[0]) return candidates[0];
  } else if (canonicalTimeZone && dailyCandidates <= 64) {
    // Day-restricted expressions follow the same DST policy as daily ones
    // (spring gap -> first valid minute, autumn fold -> first occurrence only):
    // walk each civil date's occurrence and keep the first one whose civil
    // date matches the month / day-of-month / day-of-week fields.
    let best: Date | undefined;
    for (const hour of fields.hour) {
      for (const minute of fields.minute) {
        let cursor = after;
        for (let day = 0; day < 366; day++) {
          const candidate = findNextZonedMinute(cursor, canonicalTimeZone, hour, minute).instant;
          if (best && candidate.getTime() >= best.getTime()) break;
          const parts = zonedCronParts(candidate, canonicalTimeZone);
          if (
            fields.month.includes(parts.month) &&
            fields.dayOfMonth.includes(parts.dayOfMonth) &&
            fields.dayOfWeek.includes(parts.dayOfWeek) &&
            localMinuteKey(parts) !== previousLocalMinute
          ) {
            best = candidate;
            break;
          }
          cursor = candidate;
        }
      }
    }
    if (best) return best;
  }
  const next = new Date(after);
  next.setUTCSeconds(0, 0);
  next.setUTCMinutes(next.getUTCMinutes() + 1);

  for (let iteration = 0; iteration < 366 * 24 * 60; iteration++) {
    const parts = zonedCronParts(next, canonicalTimeZone);
    const { month, dayOfMonth, dayOfWeek, hour, minute } = parts;

    if (
      fields.month.includes(month) &&
      fields.dayOfMonth.includes(dayOfMonth) &&
      fields.dayOfWeek.includes(dayOfWeek) &&
      fields.hour.includes(hour) &&
      fields.minute.includes(minute) &&
      localMinuteKey(parts) !== previousLocalMinute
    ) {
      if (canonicalTimeZone) {
        const before = resolveZonedDateTime(new Date(next.getTime() - 86_400_000), canonicalTimeZone);
        const current = resolveZonedDateTime(next, canonicalTimeZone);
        const foldMinutes = before.utcOffsetMinutes - current.utcOffsetMinutes;
        if (foldMinutes > 0 && localMinuteKey(zonedCronParts(
          new Date(next.getTime() - foldMinutes * 60_000), canonicalTimeZone
        )) === localMinuteKey(parts)) {
          next.setUTCMinutes(next.getUTCMinutes() + 1);
          continue;
        }
      }
      return next;
    }

    next.setUTCMinutes(next.getUTCMinutes() + 1);
  }

  throw new Error('Could not find next cron time within a year');
}

// ============================================================================
// Cron Scheduler
// ============================================================================

type JobChanges = Partial<Pick<CronJob, 'name' | 'description' | 'type' | 'schedule' | 'task' | 'delivery' | 'maxRuns' | 'enabled' | 'preCheck' | 'then' | 'continuity'>>;
type RunReport = { before: CronJob; after: CronJob; run: JobRun; scheduled: boolean };
type JobWrite = { add: CronJob } | { remove: CronJob; removed?: boolean } | { job: CronJob; changes: Partial<CronJob> } | RunReport;

function checkScheduleType({ type, schedule }: Pick<CronJob, 'type' | 'schedule'>): void {
  const fields: ScheduleType[] = ['at', 'every', 'cron'];
  if (!fields.includes(type) || fields.some(field => (schedule[field] !== undefined) !== (field === type))) {
    throw new Error(`Schedule does not match job type ${type}`);
  }
}

export class CronScheduler extends EventEmitter {
  private config: CronSchedulerConfig;
  private jobs: Map<string, CronJob> = new Map();
  // Only live deadlines may survive a slow write. A date read from disk is
  // never evidence that a timer was pending in this process.
  private readonly pendingOnce = new WeakMap<CronJob, Date>();
  private readonly editing = new WeakMap<CronJob, number>();
  private readonly adding = new WeakSet<CronJob>();
  private readonly executingEvery = new WeakSet<CronJob>();
  private writes = Promise.resolve();
  // The registry belongs to this instance, even when timers are stopped.
  // Startup and pre-start CLI writes share the same initialization.
  // Last accepted disk image, separate from live deadlines and pending edits.
  private readonly saved = new Map<string, string>();
  private initialRead?: Promise<void>;
  private timers: Map<string, NodeJS.Timeout> = new Map();
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly ticking = new WeakSet<CronJob>();
  private running: boolean = false;
  private startedAt = 0;
  private readonly activeRuns = new Set<Promise<JobRun>>();
  private taskExecutor?: (job: CronJob, inputData?: string) => Promise<unknown>;
  private notepad: JobNotepadStore;

  constructor(config: Partial<CronSchedulerConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CRON_SCHEDULER_CONFIG, ...config };
    this.notepad = new JobNotepadStore(path.join(path.dirname(this.config.persistPath), 'notepads'));
  }

  /** Directory of isolated per-job notepad files (`<cron-root>/notepads`). */
  get notepadDir(): string {
    return path.join(path.dirname(this.config.persistPath), 'notepads');
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Set the task executor (for CronAgentBridge integration)
   */
  setTaskExecutor(executor: (job: CronJob, inputData?: string) => Promise<unknown>): void {
    this.taskExecutor = executor;
  }

  /** True when a task executor (e.g. CronAgentBridge) is attached. */
  hasTaskExecutor(): boolean {
    return this.taskExecutor !== undefined;
  }

  /**
   * Load persisted jobs into memory without starting the tick loop. Useful for
   * one-shot CLI commands (`buddy cron list/add/remove`) that must see the
   * existing job set before mutating it — otherwise a subsequent persist would
   * overwrite the file with only the in-memory jobs.
   */
  async loadFromDisk(): Promise<void> {
    if (isSecretBoundaryEnabled()) ensurePrivateOutputDirectory(path.dirname(this.config.persistPath));

    if (!isSecretBoundaryEnabled()) await fs.mkdir(path.dirname(this.config.persistPath), { recursive: true });
    await this.loadJobs();
  }

  private starting?: Promise<void>;
  private stopping?: Promise<void>;

  start(taskExecutor?: (job: CronJob, inputData?: string) => Promise<unknown>): Promise<void> {
    if (this.stopping) return this.stopping.then(() => this.start(taskExecutor));
    if (this.running) return Promise.resolve();
    return this.starting ??= this.startScheduler(taskExecutor).finally(() => { this.starting = undefined; });
  }

  private async startScheduler(taskExecutor?: (job: CronJob, inputData?: string) => Promise<unknown>): Promise<void> {

    if (taskExecutor) this.taskExecutor = taskExecutor;

    // Ensure directories exist
    if (isSecretBoundaryEnabled()) {
      ensurePrivateOutputDirectory(path.dirname(this.config.persistPath));
      ensurePrivateOutputDirectory(this.config.historyPath);
    } else {
      await fs.mkdir(path.dirname(this.config.persistPath), { recursive: true });
      await fs.mkdir(this.config.historyPath, { recursive: true });
    }

    this.startedAt = Date.now();
    // Load persisted jobs
    await this.loadJobs();

    // Schedule all active jobs
    for (const job of this.jobs.values()) {
      if (job.enabled && job.status === 'active') {
        this.scheduleJob(job);
      }
    }

    // Start tick timer for cron jobs
    this.tickTimer = runDetachedFromTurn(() => setInterval(() => {
      void this.tick().catch((error) => this.reportError(error));
    }, this.config.tickIntervalMs));
    this.running = true;
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.starting && !this.running) return this.starting.then(() => this.stop(), () => undefined);
    if (!this.running) return Promise.resolve();
    // Close admission synchronously, before any pending save can resume.
    this.running = false;
    return this.stopping = this.stopScheduler().finally(() => { this.stopping = undefined; });
  }

  private async stopScheduler(): Promise<void> {
    // Stop tick timer
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }

    // Clear all timers
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const job of this.jobs.values()) this.pendingOnce.delete(job);

    if (isReliableCronEnv()) {
      await Promise.allSettled([...this.activeRuns]);
    }
    // Queue behind accepted writes and re-read under lock, never flush a stale snapshot.
    await this.persistJobs();
  }

  // ==========================================================================
  // Job Management
  // ==========================================================================

  /**
   * Add a new job
   */
  async addJob(params: {
    name: string;
    description?: string;
    type: ScheduleType;
    schedule: CronJob['schedule'];
    task: CronJob['task'];
    delivery?: CronJob['delivery'];
    maxRuns?: number;
    staggerMs?: number;
    enabled?: boolean;
    sessionTarget?: CronJob['sessionTarget'];
    preCheck?: CronJob['preCheck'];
    then?: string;
    continuity?: CronJob['continuity'];
  }): Promise<CronJob> {
    checkScheduleType(params);
    const id = crypto.randomUUID();
    const now = new Date();
    const continuity = params.continuity === undefined ? undefined : validateContinuity(params.continuity);
    const seededNotes = typeof continuity === 'object' ? continuity.notes : undefined;

    const job: CronJob = {
      id,
      name: params.name,
      description: params.description,
      type: params.type,
      schedule: params.schedule,
      task: params.task,
      delivery: params.delivery,
      status: 'active',
      createdAt: now,
      runCount: 0,
      errorCount: 0,
      maxRuns: params.maxRuns,
      staggerMs: params.staggerMs,
      enabled: params.enabled ?? true,
      sessionTarget: params.sessionTarget,
      preCheck: params.preCheck,
      then: params.then,
      continuity: persistableContinuity(continuity),
    };

    // Resolve 'current' session target to concrete session ID at creation time
    if (job.sessionTarget === 'current') {
      job.resolvedSessionId = job.delivery?.sessionKey || `session-${Date.now()}`;
    }

    // Calculate next run
    this.setDeadline(job);

    if (seededNotes && isContinuityEnabled(job.continuity)) {
      await this.notepad.replaceNotes(id, seededNotes);
    }
    this.jobs.set(id, job);
    this.adding.add(job);
    if (job.type === 'at' && job.enabled && job.nextRunAt) this.pendingOnce.set(job, job.nextRunAt);
    try {
      await this.persistJobs({ add: job });
    } catch (error) {
      if (this.jobs.get(id) === job) {
        this.cancelJobTimer(id);
        this.jobs.delete(id);
        if (seededNotes) await this.clearNotepad(id);
      }
      throw error;
    } finally {
      this.adding.delete(job);
    }

    // Startup and creation are independent. Whichever finishes last arms
    // the live job. A failed start must not reject an already saved addition.
    if (job.enabled && this.running && this.jobs.get(id) === job) this.scheduleJob(job);

    runDetachedFromTurn(() => this.emit('job:created', job));
    return job;
  }

  /**
   * Update a job
   */
  async updateJob(
    jobId: string,
    updates: JobChanges
  ): Promise<CronJob | null> {
    return this.changeJob(jobId, updates);
  }

  private async changeJob(
    jobId: string,
    updates: JobChanges & Pick<Partial<CronJob>, 'status'>
  ): Promise<CronJob | null> {
    if (this.saved.has(jobId)) this.refresh();
    else if (!this.jobs.has(jobId)) await this.loadJobs();
    const job = this.jobs.get(jobId);
    if (!job) return null;

    const { continuity: inputContinuity, ...rest } = updates;
    const continuity = inputContinuity === undefined ? undefined : validateContinuity(inputContinuity);
    const next = { ...job, ...rest };
    if (rest.type || rest.schedule) checkScheduleType(next);
    if (continuity !== undefined) next.continuity = persistableContinuity(continuity);
    // Validate scheduling before writing notes; retain the live job/timer on failure.
    if (rest.type || rest.schedule) next.nextRetryAt = undefined;
    const validatedDeadline = this.setDeadline(next);
    const seededNotes = typeof continuity === 'object' ? continuity.notes : undefined;
    const release = this.suspendJob(job);
    try {
      if (seededNotes && isContinuityEnabled(next.continuity)) {
        await this.notepad.replaceNotes(jobId, seededNotes);
      }
      if (this.jobs.get(jobId) !== job) return null;
      const changes = { ...rest, ...(continuity !== undefined ? { continuity: next.continuity } : {}) };
      // Commit the same patch to disk and memory. A rejected edit must
      // preserve the previous deadline, including an already consumed one.
      const replacing = rest.type !== undefined || rest.schedule !== undefined || (!job.enabled && rest.enabled);
      const patch: Partial<CronJob> = { ...changes };
      if (rest.enabled !== undefined || rest.schedule || rest.type || 'maxRuns' in rest) {
        // The report of a run in flight must tell a resume from an edit that repeats the same values.
        patch.scheduleRevision = `${rest.enabled ? 'resume' : 'edit'}:${crypto.randomUUID()}`;
      }
      await this.persistJobs({ job, changes: patch });
      if (this.jobs.get(jobId) !== job) return null;
      // A pending addition can be edited before its first commit.
      if (this.adding.has(job)) Object.assign(job, patch);
      if (!job.enabled || job.type !== 'at' || replacing) {
        this.pendingOnce.delete(job);
        if (job.enabled && job.type === 'at' && validatedDeadline && job.schedule.at === next.schedule.at) {
          this.pendingOnce.set(job, validatedDeadline);
        }
      }
    } finally {
      release();
      // A concurrent deletion may have cleared the old notes while this
      // replacement was still in progress. Never recreate a deleted notebook.
      if (seededNotes && !this.jobs.has(jobId)) await this.clearNotepad(jobId);
    }
    runDetachedFromTurn(() => this.emit('job:updated', job));
    return job;
  }

  /**
   * Remove a job
   */
  async removeJob(jobId: string): Promise<boolean> {
    if (this.saved.has(jobId)) this.refresh();
    else if (!this.jobs.has(jobId)) await this.loadJobs();
    const job = this.jobs.get(jobId);
    if (!job) return false;
    const release = this.suspendJob(job);
    try {
      const deletion: JobWrite = { remove: job };
      await this.persistJobs(deletion);
      if (!deletion.removed) return false;
      this.cancelJobTimer(jobId);
      this.jobs.delete(jobId);
    } finally {
      release();
    }
    await this.clearNotepad(jobId);

    this.emit('job:deleted', jobId);
    return true;
  }

  private async clearNotepad(jobId: string): Promise<void> {
    try {
      await this.notepad.clear(jobId);
    } catch (error) {
      logger.warn('Cron notepad could not be cleared', { jobId, error: String(error) });
    }
  }

  /**
   * Get a job by ID
   */
  getJob(jobId: string): CronJob | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * List all jobs
   */
  listJobs(params: {
    status?: JobStatus;
    type?: ScheduleType;
    enabled?: boolean;
  } = {}): CronJob[] {
    let jobs = Array.from(this.jobs.values());

    if (params.status !== undefined) {
      jobs = jobs.filter(j => j.status === params.status);
    }
    if (params.type !== undefined) {
      jobs = jobs.filter(j => j.type === params.type);
    }
    if (params.enabled !== undefined) {
      jobs = jobs.filter(j => j.enabled === params.enabled);
    }

    return jobs.sort((a, b) => (a.nextRunAt?.getTime() ?? 0) - (b.nextRunAt?.getTime() ?? 0));
  }

  /**
   * Pause a job
   */
  async pauseJob(jobId: string): Promise<boolean> {
    return Boolean(await this.changeJob(jobId, { status: 'paused', enabled: false }));
  }

  /**
   * Resume a job
   */
  async resumeJob(jobId: string): Promise<boolean> {
    return Boolean(await this.changeJob(jobId, { status: 'active', enabled: true }));
  }

  /**
   * Run immediately without consuming the scheduled quota or changing its deadline.
   * Set countAsScheduled to true to use the usual scheduled accounting.
   */
  async runJobNow(jobId: string, inputData?: string, options?: { countAsScheduled?: boolean }): Promise<JobRun | null> {
    if (this.saved.has(jobId)) this.refresh();
    else if (!this.jobs.has(jobId)) await this.loadJobs();
    const job = this.jobs.get(jobId);
    if (!job) return null;

    return await this.executeJob(job, 0, inputData, options?.countAsScheduled ?? false);
  }

  // ==========================================================================
  // Scheduling
  // ==========================================================================

  private suspendJob(job: CronJob): () => void {
    this.editing.set(job, (this.editing.get(job) ?? 0) + 1);
    this.cancelJobTimer(job.id);
    return () => {
      const remaining = this.editing.get(job)! - 1;
      if (remaining) {
        this.editing.set(job, remaining);
        return;
      }
      this.editing.delete(job);
      if (job.enabled && job.status === 'active' && this.running && this.jobs.get(job.id) === job) this.scheduleJob(job);
    };
  }

  private scheduleJob(job: CronJob): void {
    // Often called from a tool: the job must not die with that turn.
    try { runDetachedFromTurn(() => this.armJob(job)); }
    catch (error) { this.reportError(error, job.id); }
  }

  private armJob(job: CronJob): void {
    if (this.adding.has(job) || this.executingEvery.has(job)) return;
    if (this.editing.has(job)) {
      // Startup can discover a future deadline while an edit is still pending.
      if (job.type === 'at' && !this.pendingOnce.has(job)) {
        const deadline = this.setDeadline(job);
        if (deadline) this.pendingOnce.set(job, deadline);
      }
      return;
    }
    // Cancel any existing timer
    this.cancelJobTimer(job.id);

    const nextRun = this.setDeadline(job, this.pendingOnce.get(job) ??
      (this.running && job.type === 'cron' ? job.nextRunAt : undefined));
    if (!nextRun) return;

    const delay = nextRun.getTime() - Date.now();

    if (job.type === 'at') {
      this.pendingOnce.set(job, nextRun);
      const dispatch = () => {
        if (this.pendingOnce.get(job) !== nextRun || this.jobs.get(job.id) !== job) return;
        this.timers.delete(job.id);
        void this.dispatchDue(job, () => {
          // Consume only after admission, before the executor can fail or re-enter.
          this.pendingOnce.delete(job);
          this.setDeadline(job, undefined, 'admitted');
        }).catch(error => {
          if (this.jobs.get(job.id) === job && !job.nextRunAt && job.enabled && job.status === 'active') {
            job.lastError = 'Could not save one-shot result: ' + boundaryDiagnostic(error);
          }
          this.reportError(error, job.id);
        }).finally(() => {
          // A busy peer or a failed read leaves the same deadline pending.
          if (this.running && this.pendingOnce.get(job) === nextRun && this.jobs.get(job.id) === job &&
              !this.editing.has(job) && !this.timers.has(job.id)) {
            this.timers.set(job.id, setTimeout(dispatch, 1000));
          }
        });
      };
      if (delay <= 0) dispatch();
      else {
        const target = nextRun.getTime() + (job.staggerMs ? Math.floor(Math.random() * job.staggerMs) : 0);
        const wait = () => {
          const left = target - Date.now();
          if (left <= 0) dispatch();
          else this.timers.set(job.id, setTimeout(wait, Math.min(left, 2147483647)));
        };
        wait();
      }
      return;
    }

    // Cron is dispatched only by tick, including dates seen between ticks.
    if (job.type === 'cron') return;
    if (delay <= 0) {
      void this.runScheduledEvery(job);
      return;
    }

    // Apply stagger jitter to spread load (Standard pattern)
    const stagger = job.staggerMs ? Math.floor(Math.random() * job.staggerMs) : 0;
    const jitteredDelay = delay + stagger;

    if (job.type === 'every') {
      const timer = setTimeout(() => { void this.runScheduledEvery(job); }, Math.min(jitteredDelay, 2147483647));
      this.timers.set(job.id, timer);
    }
    // For 'cron' type, we use the tick mechanism
  }

  // Hold only the occurrence lock during execution. Edits and other jobs
  // remain independent. Check the latest disk image after winning the lock.
  private async dispatchDue(job: CronJob, admit?: () => void): Promise<boolean> {
    const key = crypto.createHash('sha256').update(job.id).digest('hex');
    const release = tryCronLock(this.config.persistPath + '.run-' + key);
    if (!release) return false;
    try {
      const lastRun = job.lastRunAt?.getTime();
      const retry = job.nextRetryAt?.getTime();
      const schedule = JSON.stringify(job.schedule);
      const type = job.type;
      if (this.saved.has(job.id)) this.refresh();
      if (this.jobs.get(job.id) !== job || !job.enabled || job.status !== 'active' || this.editing.has(job) ||
          job.nextRetryAt?.getTime() !== retry || job.lastRunAt?.getTime() !== lastRun || job.type !== type || JSON.stringify(job.schedule) !== schedule) return true;
      admit?.();
      await this.executeJob(job);
      return true;
    } finally { release(); }
  }

  private async runScheduledEvery(job: CronJob): Promise<void> {
    this.timers.delete(job.id);
    this.executingEvery.add(job);
    let retry = false;
    let admitted = false;
    try {
      retry = !(await this.dispatchDue(job, () => { admitted = true; }));
    } catch (error) {
      // Neither a refused read nor a refused write is a completed interval.
      retry = true;
      this.reportError(error, job.id);
    } finally {
      this.executingEvery.delete(job);
      // A pending edit owns rearming until its last write settles. It may
      // also have replaced the interval with a different schedule.
      if (!this.editing.has(job) && this.running && job.enabled && job.status === 'active' && this.jobs.get(job.id) === job) {
        if (retry && job.type === 'every') {
          // Retry admission promptly. Once the executor was called, wait a period.
          const delay = admitted ? Math.min(Math.max(1000, job.schedule.every ?? 1000), 2147483647) : 1000;
          this.timers.set(job.id, setTimeout(() => { void this.runScheduledEvery(job); }, delay));
        } else this.scheduleJob(job);
      }
    }
  }

  private readonly reportedErrors = new Map<string, number>();

  private reportError(error: unknown, jobId?: string): void {
    const diagnostic = boundaryDiagnostic(error);
    const key = (jobId ?? '') + ':' + diagnostic;
    const now = Date.now();
    if ((this.reportedErrors.get(key) ?? -Infinity) > now) return;
    for (const [id, until] of this.reportedErrors) if (until <= now) this.reportedErrors.delete(id);
    this.reportedErrors.set(key, now + 60_000);
    if (this.listenerCount('error')) {
      try { this.emit('error', error instanceof Error ? error : new Error(String(error))); return; }
      catch { /* a faulty observer must not terminate the daemon */ }
    }
    logger.error('Cron job failed', { jobId, error: diagnostic });
  }

  private cancelJobTimer(jobId: string): void {
    const timer = this.timers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(jobId);
    }
  }

  // The only deadline decision. A live occurrence may cross a slow save or
  // a tick boundary. A stale serialized date is never a live occurrence.
  private setDeadline(job: CronJob, live?: Date, event: 'schedule' | 'admitted' | 'result' = 'schedule'): Date | undefined {
    let next: Date | undefined;
    try {
      if (event !== 'admitted' && job.status !== 'completed') {
        checkScheduleType(job);
        const now = new Date();
        if (job.nextRetryAt) {
          next = job.nextRetryAt;
        } else if (job.type === 'every') {
          const period = job.schedule.every!;
          if (!Number.isFinite(period) || period <= 0) throw new Error('Invalid interval');
          next = new Date((job.lastRunAt ?? job.createdAt).getTime() + period);
        } else if (job.type === 'at') {
          const at = new Date(job.schedule.at!);
          if (!Number.isFinite(+at)) throw new Error('Invalid one-shot date');
          if (job.lastRunAt && at <= job.lastRunAt) {
            if (event === 'result') {
              job.status = 'completed';
              job.enabled = false;
            } else job.lastError = 'One-shot deadline already consumed';
          } else if (live && +live === +at) next = live;
          else if (at > now) next = at;
          else if (job.enabled && job.status === 'active') job.lastError = 'One-shot deadline expired';
        } else {
          const fields = parseCronExpression(job.schedule.cron!);
          const zone = job.schedule.timezone || this.config.defaultTimezone;
          const previous = job.lastRunAt
            ? localMinuteKey(zonedCronParts(job.lastRunAt, canonicalizeTimeZone(zone))) : undefined;
          next = live && (!job.lastRunAt || live > job.lastRunAt)
            ? live : getNextCronTime(fields, now, zone, previous);
        }
        if (next && !Number.isFinite(+next)) throw new Error('Invalid deadline');
      }
    } catch (error) {
      next = undefined;
      job.status = 'error';
      job.lastError = `Invalid or unschedulable ${job.type}: ${error instanceof Error ? error.message : String(error)}`;
      logger.warn('Cron job could not be scheduled', { jobId: job.id, error: job.lastError });
    }
    job.nextRunAt = next;
    return next;
  }

  // ==========================================================================
  // Execution
  // ==========================================================================

  private async executeJob(job: CronJob, chainDepth = 0, inputData?: string, countAsScheduled = true): Promise<JobRun> {
    const pending = this.executeJobInternal(job, chainDepth, inputData, countAsScheduled);
    if (!isReliableCronEnv()) return pending;
    this.activeRuns.add(pending);
    try { return await pending; }
    finally { this.activeRuns.delete(pending); }
  }

  private async executeJobInternal(job: CronJob, chainDepth: number, inputData: string | undefined, countAsScheduled: boolean): Promise<JobRun> {
    if (isSecretBoundaryEnabled()) {
      ensurePrivateOutputDirectory(path.dirname(this.config.persistPath));
      ensurePrivateOutputDirectory(this.config.historyPath);
    }
    const run: JobRun = {
      id: crypto.randomUUID(),
      jobId: job.id,
      startedAt: new Date(),
      status: 'running',
      ...(inputData !== undefined ? { inputData } : {}),
    };

    const before = structuredClone(job);
    // The executor may update its pre-check fingerprint. Keep that, counters
    // and derived deadlines private until the registry write succeeds.
    job = structuredClone(job);
    this.emit('job:run:start', run);

    try {
      // Execute task
      let result: unknown;

      if (this.taskExecutor) {
        result = await this.taskExecutor(job, inputData);
      } else if (isReliableCronEnv()) {
        // CODEBUDDY_CRON_RELIABLE: never report a run that did nothing as a success.
        throw new Error(
          `No task executor attached: cron job "${job.name}" (${job.id}) was not executed`
        );
      } else {
        // Default execution (just log)
        result = { executed: true, task: job.task };
      }

      run.completedAt = new Date();
      run.status = 'success';
      result = secretBoundary(result);
      run.result = result;
      run.duration = run.completedAt.getTime() - run.startedAt.getTime();

      // Extract outputData from the executor result for cross-job data passing.
      // The executor may return an object with an `output` or `outputData`
      // field; we cap at 64KB to keep run history manageable.
      run.outputData = CronScheduler.extractOutputData(result);

      if (countAsScheduled) {
        job.lastRunAt = run.startedAt;
        job.runCount++;

        // Reset backoff on success
        if (job.backoffLevel && job.backoffLevel > 0) {
          job.backoffLevel = 0;
          job.nextRetryAt = undefined;
        }

        // Check max runs
        if (job.maxRuns !== undefined && job.runCount >= job.maxRuns) {
          job.status = 'completed';
          job.enabled = false;
        }
      }

      this.emit('job:run:complete', run);
    } catch (error) {
      run.completedAt = new Date();
      run.status = 'error';
      run.error = boundaryDiagnostic(error);
      if (isSecretBoundaryEnabled()) {
        run.result = undefined;
        run.outputData = undefined;
      }
      run.duration = run.completedAt.getTime() - run.startedAt.getTime();

      if (countAsScheduled) job.lastRunAt = run.startedAt;
      job.errorCount++;
      job.lastError = run.error;

      // Manual failures do not change the scheduled retry or deadline.
      if (countAsScheduled) {
        // Exponential backoff: increment level, cap at max
        job.backoffLevel = Math.min((job.backoffLevel ?? 0) + 1, BACKOFF_DELAYS_MS.length - 1);
        // backoffLevel is clamped to [0, length-1] above, so the indexed delay is
        // always defined; fall back to the maximum delay (the cap) just in case.
        const backoffMs =
          BACKOFF_DELAYS_MS[job.backoffLevel] ?? BACKOFF_DELAYS_MS[BACKOFF_DELAYS_MS.length - 1] ?? 3_600_000;
        job.nextRetryAt = new Date(Date.now() + backoffMs);
      }

      this.emit('job:run:error', run, isSecretBoundaryEnabled() ? new Error(run.error) : error instanceof Error ? error : new Error(String(error)));
    }

    // Save run history
    await this.saveRunHistory(run);
    await this.persistJobs({ before, after: job, run, scheduled: countAsScheduled });

    // Chained jobs: on success only, after this run is fully persisted, run the
    // `then` target. A chained failure must never bubble out of the parent's
    // successful run, so the chain runs inside a guarded helper that swallows
    // (and logs) any error from the chained job.
    const current = this.jobs.get(job.id);
    if (run.status === 'success' && current?.then) {
      await this.runChainedJob(current, chainDepth, run.outputData, countAsScheduled);
    }

    return run;
  }

  /** Max bytes for outputData passed between chained jobs. */
  private static readonly MAX_OUTPUT_DATA_BYTES = 65_536; // 64 KiB

  /**
   * Extract a string `outputData` from the executor result. Looks for an
   * explicit `outputData` field first, then falls back to `output`, then
   * stringifies the whole result. Always capped at 64KB.
   */
  static extractOutputData(result: unknown): string | undefined {
    if (result == null) return undefined;

    let raw: string | undefined;

    if (typeof result === 'string') {
      raw = result;
    } else if (typeof result === 'object') {
      const obj = result as Record<string, unknown>;
      if (typeof obj.outputData === 'string') {
        raw = obj.outputData;
      } else if (typeof obj.output === 'string') {
        raw = obj.output;
      } else {
        try {
          raw = JSON.stringify(result);
        } catch {
          return undefined;
        }
      }
    } else {
      raw = String(result);
    }

    if (!raw || raw.length === 0) return undefined;
    return raw.length > CronScheduler.MAX_OUTPUT_DATA_BYTES
      ? raw.slice(0, CronScheduler.MAX_OUTPUT_DATA_BYTES)
      : raw;
  }

  /**
   * Resolve and execute a chained (`then`) job after its parent succeeds.
   *
   * Validation happens here (not at creation) because chain targets may be
   * authored out of order. A missing/disabled target, a self-reference, or a
   * depth-cap breach is logged and stops the chain — it never throws.
   */
  private async runChainedJob(parent: CronJob, chainDepth: number, outputData: string | undefined, countAsScheduled: boolean): Promise<void> {
    const target = parent.then;
    if (!target) return;

    if (chainDepth >= MAX_CHAIN_DEPTH) {
      logger.warn('Cron chain depth cap reached — stopping chain', {
        jobId: parent.id,
        then: target,
        chainDepth,
        maxChainDepth: MAX_CHAIN_DEPTH,
      });
      return;
    }

    const next = this.resolveChainTarget(target);
    if (!next) {
      logger.warn('Cron chained job target not found — stopping chain', {
        jobId: parent.id,
        then: target,
      });
      return;
    }
    if (next.id === parent.id) {
      logger.warn('Cron chained job points at itself — stopping chain', {
        jobId: parent.id,
        then: target,
      });
      return;
    }
    if (!next.enabled || next.status === 'paused') {
      logger.debug('Cron chained job target is disabled/paused — skipping chain', {
        jobId: parent.id,
        then: target,
        targetId: next.id,
        targetStatus: next.status,
      });
      return;
    }

    try {
      // Pass the parent job's outputData as the chained job's inputData.
      await this.executeJob(next, chainDepth + 1, outputData, countAsScheduled);
    } catch (err) {
      // A chained failure is captured in the chained job's own run record; it
      // must not fail the parent's already-successful run.
      logger.warn('Cron chained job failed', {
        jobId: parent.id,
        targetId: next.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Resolve a `then` reference by exact id, then by unique id prefix.
   */
  private resolveChainTarget(idOrPrefix: string): CronJob | undefined {
    const exact = this.jobs.get(idOrPrefix);
    if (exact) return exact;

    const prefixMatches = Array.from(this.jobs.values()).filter((job) =>
      job.id.startsWith(idOrPrefix),
    );
    return prefixMatches.length === 1 ? prefixMatches[0] : undefined;
  }

  // ==========================================================================
  // Tick (for cron jobs)
  // ==========================================================================

  private async tick(): Promise<void> {
    const timer = this.tickTimer;
    const now = new Date();
    this.refresh();
    for (const job of this.jobs.values()) {
      if (this.tickTimer !== timer) break;
      if (job.type !== 'cron' || this.adding.has(job) || this.editing.has(job) || this.ticking.has(job) ||
          !job.enabled || job.status !== 'active' || !job.nextRunAt || job.nextRunAt > now) continue;
      this.ticking.add(job);
      try { await this.dispatchDue(job); }
      catch (error) { this.reportError(error, job.id); }
      finally { this.ticking.delete(job); }
    }
  }

  // ==========================================================================
  // Persistence
  // ==========================================================================

  private async loadJobs(): Promise<void> {
    if (!this.initialRead) return this.ensureRegistry();
    await this.initialRead;
    this.refresh();
  }

  private ensureRegistry(): Promise<void> {
    return this.initialRead ??= this.readSavedJobs().catch(error => {
      this.initialRead = undefined;
      throw error;
    });
  }

  private async readSavedJobs(): Promise<void> {
    this.refresh();
  }

  private readRegistry(preserve = false): CronJob[] {
    const file = this.config.persistPath;
    try {
      const jobs = readJsonAtomicSync<CronJob[]>(file, [], {
        strictRead: true, persistRecovery: false,
        isValid: (value): value is CronJob[] => Array.isArray(value) &&
          value.every(job => job && typeof job.id === 'string' && job.schedule && job.createdAt),
        onCorrupt: preserve ? contents => {
          const copy = file + '.corrupt-' + crypto.randomUUID();
          if (isSecretBoundaryEnabled()) writePrivateOutput(copy, contents);
          else writeFileAtomicSync(copy, contents, { mode: 0o600 });
        } : undefined,
      });
      for (const job of jobs) {
        job.createdAt = new Date(job.createdAt);
        if (job.lastRunAt) job.lastRunAt = new Date(job.lastRunAt);
        if (job.nextRunAt) job.nextRunAt = new Date(job.nextRunAt);
        if (job.nextRetryAt) job.nextRetryAt = new Date(job.nextRetryAt);
      }
      return jobs;
    } catch (cause) {
      throw new Error(`Cannot read cron registry ${file}, refusing to overwrite it: ${boundaryDiagnostic(cause)}`, { cause });
    }
  }

  private refresh(): void {
    this.reconcile(this.readRegistry());
  }

  private reconcile(rows: CronJob[]): void {
    const missing = new Set(this.saved.keys());
    const arm: CronJob[] = [];
    for (const row of rows) {
      const id = row.id;
      missing.delete(id);
      const image = JSON.stringify(row);
      if (this.saved.get(id) === image) continue;
      this.saved.set(id, image);
      const job = this.jobs.get(id) ?? row;
      if (this.adding.has(job)) continue;
      const changed = job === row || job.type !== row.type || job.enabled !== row.enabled ||
        job.status !== row.status || JSON.stringify(job.schedule) !== JSON.stringify(row.schedule) ||
        job.lastRunAt?.getTime() !== row.lastRunAt?.getTime() ||
        job.nextRetryAt?.getTime() !== row.nextRetryAt?.getTime();
      const live = job.nextRunAt;
      if (job !== row) {
        for (const key of Object.keys(job) as (keyof CronJob)[]) {
          if (!(key in row)) delete job[key];
        }
        Object.assign(job, row);
      }
      this.jobs.set(id, job);
      if (changed) {
        this.cancelJobTimer(id);
        this.pendingOnce.delete(job);
      }
      if (job.enabled && job.status === 'active') {
        // Metadata and manual reports cannot replace an accepted live deadline.
        const candidate = !changed ? live : this.running && job.nextRunAt && +job.nextRunAt >= this.startedAt
          ? job.nextRunAt : undefined;
        const next = this.setDeadline(job, candidate);
        if (changed && this.running && next) {
          if (job.type === 'at') this.pendingOnce.set(job, next);
          arm.push(job);
        }
      }
    }
    for (const id of missing) {
      this.cancelJobTimer(id);
      this.saved.delete(id);
      this.jobs.delete(id);
    }
    for (const job of arm) this.scheduleJob(job);
  }

  private persistJobs(change?: JobWrite): Promise<void> {
    const write = this.writes.then(() => this.writeJobs(change));
    this.writes = write.catch(() => {});
    return write;
  }

  private mergeReport(row: CronJob, report: RunReport): void {
    const { before, after, run, scheduled } = report;
    if (JSON.stringify(row.preCheck) === JSON.stringify(before.preCheck)) row.preCheck = after.preCheck;
    if (run.status === 'error') {
      row.errorCount++;
      if (row.lastError === before.lastError) row.lastError = after.lastError;
    } else if (scheduled) row.runCount++;
    if (!scheduled || (row.lastRunAt && row.lastRunAt > run.startedAt)) return;
    row.lastRunAt = run.startedAt;
    if (row.scheduleRevision !== before.scheduleRevision) {
      const rescheduled = row.type !== before.type || JSON.stringify(row.schedule) !== JSON.stringify(before.schedule);
      const edited = row.maxRuns !== before.maxRuns || !row.scheduleRevision?.startsWith('resume:');
      // The outcome owns the retry state. A new schedule starts without one.
      const retry = run.status === 'error' && !rescheduled;
      row.backoffLevel = retry ? after.backoffLevel : 0;
      row.nextRetryAt = retry ? after.nextRetryAt : undefined;
      // A new limit or schedule applies to this success. Preserve explicit pause/resume decisions.
      if (!row.enabled || row.status !== 'active') return;
      if (run.status === 'success' && row.maxRuns !== undefined && row.runCount >= row.maxRuns &&
          (rescheduled || edited)) {
        row.status = 'completed';
        row.enabled = false;
        row.nextRunAt = undefined;
      } else {
        // An explicit resume keeps a consumed one-shot active, any other edit does not.
        const event = !rescheduled && edited ? 'result' : 'schedule';
        this.setDeadline(row, row.type === 'at' ? row.nextRunAt : undefined, event);
      }
      return;
    }
    row.backoffLevel = after.backoffLevel;
    row.nextRetryAt = after.nextRetryAt;
    if (after.status === 'completed') {
      row.status = 'completed';
      row.enabled = false;
    }
    this.setDeadline(row, undefined, 'result');
  }

  private async writeJobs(change?: JobWrite): Promise<void> {
    try {
      await this.ensureRegistry();
      const file = this.config.persistPath;
      if (isSecretBoundaryEnabled()) ensurePrivateOutputDirectory(path.dirname(file));
      else await fs.mkdir(path.dirname(file), { recursive: true });
      await withCronLock(file, async () => {
        const jobs = this.readRegistry(true);
        if (change && 'add' in change) jobs.push(change.add);
        if (change && 'remove' in change) {
          const index = jobs.findIndex(row => row.id === change.remove.id);
          change.removed = index >= 0;
          if (!change.removed) return this.reconcile(jobs);
          jobs.splice(index, 1);
        }
        if (change && 'job' in change) {
          const row = jobs.find(item => item.id === change.job.id);
          if (!row) return this.reconcile(jobs);
          const patch = change.changes;
          const replacing = patch.type || patch.schedule;
          Object.assign(row, patch);
          if (replacing) {
            checkScheduleType(row);
            row.nextRetryAt = undefined;
            row.backoffLevel = 0;
          }
          if (replacing || patch.enabled) this.setDeadline(row);
        }
        if (change && 'run' in change) {
          const row = jobs.find(item => item.id === change.before.id);
          if (row) this.mergeReport(row, change);
        }
        if (isSecretBoundaryEnabled()) {
          const safeJobs = jobs.map(job => ({ ...job, lastError: secretBoundary(job.lastError) }));
          writePrivateOutput(file, JSON.stringify(safeJobs, null, 2));
        } else {
          await writeJsonAtomic(file, jobs, { mode: 0o600 });
        }
        this.reconcile(jobs);
      });
    } catch (error) {
      if (isSecretBoundaryEnabled() || change) throw error;
      this.reportError(error);
    }
  }

  private async saveRunHistory(run: JobRun): Promise<void> {
    try {
      if (isSecretBoundaryEnabled()) {
        writePrivateOutput(path.join(this.config.historyPath, `${run.jobId}.jsonl`), JSON.stringify(secretBoundary(run)) + '\n', true);
        await this.pruneRunHistory(run.jobId);
        return;
      }
      await fs.mkdir(this.config.historyPath, { recursive: true });
      const historyFile = path.join(this.config.historyPath, `${run.jobId}.jsonl`);

      // Append to JSONL
      await fs.appendFile(historyFile, JSON.stringify(run) + '\n', { encoding: 'utf8', mode: 0o600 });

      // Prune old entries
      await this.pruneRunHistory(run.jobId);
    } catch (error) {
      if (isSecretBoundaryEnabled()) throw error;
      this.reportError(error);
    }
  }

  private async pruneRunHistory(jobId: string): Promise<void> {
    try {
      const historyFile = path.join(this.config.historyPath, `${jobId}.jsonl`);
      const data = await readTextAtomic(historyFile, '');
      if (!data) return;
      const lines = data.trim().split('\n');

      if (lines.length > this.config.maxHistoryPerJob) {
        const pruned = lines.slice(-this.config.maxHistoryPerJob);
        if (isSecretBoundaryEnabled()) writePrivateOutput(historyFile, secretBoundary(pruned.join('\n') + '\n'));
        else await writeFileAtomic(historyFile, pruned.join('\n') + '\n', { mode: 0o600 });
      }
    } catch {
      // Ignore errors during pruning
    }
  }

  /**
   * Get run history for a job
   */
  async getRunHistory(jobId: string, limit?: number): Promise<JobRun[]> {
    try {
      const historyFile = path.join(this.config.historyPath, `${jobId}.jsonl`);
      const data = await readTextAtomic(historyFile, '');
      if (!data) return [];
      const lines = data.trim().split('\n').filter(l => l);

      let runs = lines.map(line => {
        const run = JSON.parse(line) as JobRun;
        run.startedAt = new Date(run.startedAt);
        if (run.completedAt) run.completedAt = new Date(run.completedAt);
        return run;
      });

      // Sort by start time (most recent first)
      runs.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());

      if (limit !== undefined && limit > 0) {
        runs = runs.slice(0, limit);
      }

      return runs;
    } catch {
      return [];
    }
  }

  // ==========================================================================
  // Stats
  // ==========================================================================

  getStats(): {
    totalJobs: number;
    activeJobs: number;
    pausedJobs: number;
    completedJobs: number;
    byType: Record<ScheduleType, number>;
  } {
    const byType: Record<ScheduleType, number> = { at: 0, every: 0, cron: 0 };
    let activeJobs = 0;
    let pausedJobs = 0;
    let completedJobs = 0;

    for (const job of this.jobs.values()) {
      byType[job.type]++;
      if (job.status === 'active') activeJobs++;
      else if (job.status === 'paused') pausedJobs++;
      else if (job.status === 'completed') completedJobs++;
    }

    return {
      totalJobs: this.jobs.size,
      activeJobs,
      pausedJobs,
      completedJobs,
      byType,
    };
  }
}

// ============================================================================
// Singleton
// ============================================================================

let cronSchedulerInstance: CronScheduler | null = null;

export function getCronScheduler(config?: Partial<CronSchedulerConfig>): CronScheduler {
  if (!cronSchedulerInstance) {
    cronSchedulerInstance = new CronScheduler(config);
  }
  return cronSchedulerInstance;
}

export async function resetCronScheduler(): Promise<void> {
  if (cronSchedulerInstance) {
    await cronSchedulerInstance.stop();
  }
  cronSchedulerInstance = null;
}

export default CronScheduler;
