/**
 * Cron pre-check runner.
 *
 * A pre-check is a *non-LLM* gate evaluated before an expensive scheduled job.
 * It answers one question: "has anything changed enough to justify running the
 * agent?". Hermes Agent's cron supports the same idea (e.g. only run lead
 * discovery if the seed source changed). This keeps Code Buddy's scheduled
 * autonomy cheap: a watched file that did not change, or a guard command that
 * reports "nothing to do", skips the LLM run with explicit evidence.
 *
 * Two kinds:
 *   - `file_changed`: fingerprint one or more paths; run only when the
 *     fingerprint differs from the previous run (first run always runs).
 *   - `command`: spawn a bounded local command (no shell) and gate on its exit
 *     code or on whether its stdout changed.
 *
 * Fail-open: if the pre-check itself errors (bad path is fine, but a spawn
 * failure or timeout), the job is allowed to run. A broken pre-check must never
 * silently disable a schedule forever.
 */

import { assertHostLaunch, importedHostRefusal } from '../security/imported-skill-host.js';
import { spawnTimed, stopTimedOutChild } from '../utils/child-timeout.js';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

export type CronPreCheckType = 'file_changed' | 'command';
export type CronPreCheckRunWhen = 'exit_zero' | 'exit_nonzero' | 'stdout_changed';

export interface CronPreCheckCommand {
  executable: string;
  args?: string[];
  cwd?: string;
}

export interface CronPreCheck {
  /** Pre-check kind. */
  type: CronPreCheckType;
  /** file_changed: paths whose combined content fingerprint gates the run. */
  paths?: string[];
  /** command: executable + args, spawned without a shell. */
  command?: CronPreCheckCommand;
  /** command: how to interpret the result (default `exit_zero`). */
  runWhen?: CronPreCheckRunWhen;
  /** command timeout in ms (default 30000, clamped to [100, 600000]). */
  timeoutMs?: number;
  /** Persisted across runs — fingerprint of the last observation. */
  lastFingerprint?: string;
  /** Extra allowed command executables (basename match), merged with defaults. */
  allowedExecutables?: string[];
}

export interface CronPreCheckResult {
  /** Whether the expensive job should run. */
  shouldRun: boolean;
  /** Human-readable evidence for the decision. */
  reason: string;
  /** New fingerprint to persist back onto the job, when applicable. */
  fingerprint?: string;
  /** Structured evidence for logs/telemetry. */
  evidence: Record<string, unknown>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_FINGERPRINT_BYTES = 1_048_576; // 1 MiB cap per file when hashing
const MAX_STDOUT_BYTES = 1_048_576;

const DEFAULT_ALLOWED_EXECUTABLES = new Set([
  'bash',
  'git',
  'git.exe',
  'node',
  'node.exe',
  'npm',
  'npm.cmd',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'sh',
]);

/**
 * Evaluate a pre-check. Read-only against the filesystem; the only side effect
 * is spawning the configured guard command (without a shell).
 *
 * The caller is responsible for persisting `result.fingerprint` back onto the
 * job's pre-check config so the next run can compare against it.
 */
export async function evaluateCronPreCheck(preCheck: CronPreCheck): Promise<CronPreCheckResult> {
  if (!preCheck || typeof preCheck !== 'object') {
    return runAnyway('pre-check config missing or invalid', { error: 'invalid_config' });
  }

  switch (preCheck.type) {
    case 'file_changed':
      return evaluateFileChanged(preCheck);
    case 'command':
      return evaluateCommand(preCheck);
    default:
      return runAnyway(`unknown pre-check type: ${String((preCheck as { type?: unknown }).type)}`, {
        error: 'unknown_type',
      });
  }
}

function evaluateFileChanged(preCheck: CronPreCheck): CronPreCheckResult {
  const paths = (preCheck.paths ?? []).filter((p) => typeof p === 'string' && p.length > 0);
  if (paths.length === 0) {
    return runAnyway('file_changed pre-check has no paths', { error: 'no_paths' });
  }

  let fingerprint: string;
  try {
    fingerprint = fingerprintPaths(paths);
  } catch (err) {
    return runAnyway(`file_changed fingerprint failed: ${errMsg(err)}`, {
      error: 'fingerprint_failed',
      paths,
    });
  }

  if (!preCheck.lastFingerprint) {
    return {
      shouldRun: true,
      reason: `first run — no prior fingerprint for ${paths.length} path(s)`,
      fingerprint,
      evidence: { type: 'file_changed', paths, firstRun: true },
    };
  }

  const changed = fingerprint !== preCheck.lastFingerprint;
  return {
    shouldRun: changed,
    reason: changed
      ? `watched path(s) changed since last run`
      : `watched path(s) unchanged since last run — skipping`,
    fingerprint,
    evidence: { type: 'file_changed', paths, changed },
  };
}

async function evaluateCommand(preCheck: CronPreCheck): Promise<CronPreCheckResult> {
  // Ordinary probe errors fail open. A policy refusal must skip the job.
  const refusal = importedHostRefusal();
  if (refusal) return { shouldRun: false, reason: refusal.error, evidence: { type: 'command', error: 'host_refused' } };
  const command = preCheck.command;
  if (!command || typeof command.executable !== 'string' || command.executable.length === 0) {
    return runAnyway('command pre-check has no executable', { error: 'no_executable' });
  }

  try {
    assertExecutableAllowed(command.executable, preCheck.allowedExecutables);
  } catch (err) {
    return runAnyway(`command pre-check executable rejected: ${errMsg(err)}`, {
      error: 'executable_not_allowed',
      executable: command.executable,
    });
  }

  const runWhen: CronPreCheckRunWhen = preCheck.runWhen ?? 'exit_zero';
  const timeoutMs = normalizeTimeout(preCheck.timeoutMs);

  let outcome: { exitCode: number | null; stdout: string; timedOut: boolean; signal: NodeJS.Signals | null };
  try {
    outcome = await spawnPreCheck(command, timeoutMs);
  } catch (err) {
    return runAnyway(`command pre-check spawn failed: ${errMsg(err)}`, {
      error: 'spawn_failed',
      executable: command.executable,
    });
  }

  if (outcome.timedOut) {
    return runAnyway(`command pre-check timed out after ${timeoutMs}ms`, {
      error: 'timed_out',
      executable: command.executable,
      timeoutMs,
    });
  }

  const baseEvidence = {
    type: 'command',
    executable: command.executable,
    exitCode: outcome.exitCode,
    runWhen,
  };

  if (runWhen === 'stdout_changed') {
    const fingerprint = hashString(outcome.stdout.slice(0, MAX_STDOUT_BYTES));
    if (!preCheck.lastFingerprint) {
      return {
        shouldRun: true,
        reason: 'first run — no prior stdout fingerprint',
        fingerprint,
        evidence: { ...baseEvidence, firstRun: true },
      };
    }
    const changed = fingerprint !== preCheck.lastFingerprint;
    return {
      shouldRun: changed,
      reason: changed ? 'command stdout changed since last run' : 'command stdout unchanged — skipping',
      fingerprint,
      evidence: { ...baseEvidence, changed },
    };
  }

  const exitedZero = outcome.exitCode === 0;
  const shouldRun = runWhen === 'exit_nonzero' ? !exitedZero : exitedZero;
  return {
    shouldRun,
    reason: shouldRun
      ? `command guard satisfied (${runWhen}, exit=${outcome.exitCode})`
      : `command guard not satisfied (${runWhen}, exit=${outcome.exitCode}) — skipping`,
    evidence: { ...baseEvidence, shouldRun },
  };
}

/**
 * Combine the listed paths into a single deterministic fingerprint. Files are
 * hashed by content (capped); directories by a sorted listing of relative
 * entry + size + mtime; missing paths contribute a stable `missing` marker so
 * that appearance/disappearance counts as a change.
 */
function fingerprintPaths(paths: string[]): string {
  const hash = createHash('sha256');
  for (const p of [...paths].sort()) {
    hash.update(`\u0000path:${p}\u0000`);
    hash.update(fingerprintSinglePath(p));
  }
  return hash.digest('hex');
}

function fingerprintSinglePath(target: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return 'missing';
  }

  if (stat.isDirectory()) {
    const parts: string[] = [];
    walkDir(target, target, parts);
    parts.sort();
    return hashString(parts.join('\n'));
  }

  if (stat.isFile()) {
    try {
      const fd = fs.openSync(target, 'r');
      try {
        const length = Math.min(stat.size, MAX_FINGERPRINT_BYTES);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, 0);
        return createHash('sha256')
          .update(buffer)
          .update(`:size=${stat.size}`)
          .digest('hex');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Fall back to metadata if the file can't be read.
      return `meta:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    }
  }

  // Sockets, FIFOs, etc. — use metadata.
  return `meta:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}

function walkDir(root: string, dir: string, out: string[], depth = 0): void {
  if (depth > 12) return; // guard against pathological trees / symlink loops
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    if (entry.isDirectory()) {
      walkDir(root, full, out, depth + 1);
    } else {
      try {
        const stat = fs.statSync(full);
        out.push(`${rel}:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
      } catch {
        out.push(`${rel}:missing`);
      }
    }
  }
}

function spawnPreCheck(
  command: CronPreCheckCommand,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; timedOut: boolean; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    assertHostLaunch();
    const child = spawnTimed(command.executable, command.args ?? [], {
      cwd: command.cwd,
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let timedOut = false;
    const timer = setTimeout(async () => {
      timedOut = true;
      await stopTimedOutChild(child);
      resolve({ exitCode: null, stdout, timedOut, signal: null });
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_STDOUT_BYTES) {
        stdout += chunk;
      }
    });
    // Drain stderr to avoid back-pressure; we don't gate on it.
    child.stderr.on('data', () => {});
    child.on('error', (error) => {
      if (timedOut) return;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (exitCode, signal) => {
      if (timedOut) return;
      clearTimeout(timer);
      resolve({ exitCode, stdout, timedOut, signal });
    });
  });
}

function assertExecutableAllowed(executable: string, extra: string[] | undefined): void {
  const allowed = new Set([
    ...DEFAULT_ALLOWED_EXECUTABLES,
    ...(extra ?? []).map((value) => value.toLowerCase()),
  ]);
  const name = path.basename(executable).toLowerCase();
  if (!allowed.has(name) && !allowed.has(executable.toLowerCase())) {
    throw new Error(`pre-check executable not allowed: ${executable}`);
  }
}

function normalizeTimeout(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  return Math.min(600_000, Math.max(100, Math.trunc(value)));
}

function hashString(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function runAnyway(reason: string, evidence: Record<string, unknown>): CronPreCheckResult {
  return {
    shouldRun: true,
    reason: `pre-check inconclusive (${reason}) — running to be safe`,
    evidence: { ...evidence, failOpen: true },
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
