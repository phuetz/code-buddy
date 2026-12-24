/**
 * Transactional apply — an ACCEPTED diff lands all-or-nothing.
 *
 * Reuses the primary CheckpointManager (two-phase atomic `rewindTo`): every
 * touched path is snapshotted BEFORE the first write; any write failure rolls
 * the whole batch back (in per-file mode too — a partially-applied invocation
 * is never left on disk). Conflicts are re-checked at apply time (TOCTOU):
 * a base that changed between review and apply aborts before any write.
 *
 * Verdict contract:
 *  - `accept`   → apply everything.
 *  - `annotate` → atomic mode applies NOTHING; per-file mode applies only the
 *                 files carrying no blocker/warning annotation (partial apply,
 *                 explicit and reported).
 *  - `reject`   → applies nothing, ever.
 *
 * @module review/apply-transaction
 */

import { isTurnCancelled, TURN_CANCELLED_FEEDBACK } from '../utils/turn-cancellation.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getCheckpointManager, type Checkpoint } from '../checkpoints/checkpoint-manager.js';
import { recordAgentFileModification } from '../checkpoints/agent-write-ledger.js';
import { detectConflicts } from './diff-model.js';
import type { ApplyMode, ApplyReport, ProposedDiff, ReviewVerdict } from './types.js';

/** Structural slice of CheckpointManager the transaction needs — injectable in tests. */
export interface ApplyCheckpointHost {
  createCheckpoint(description: string, files?: string[]): Checkpoint;
  rewindTo(checkpointId: string): { success: boolean; restored: string[]; errors: string[] };
}

export interface ApplyOptions {
  mode?: ApplyMode;
  checkpoints?: ApplyCheckpointHost;
}

export function applyReviewedDiff(
  diff: ProposedDiff,
  verdict: ReviewVerdict,
  opts: ApplyOptions = {},
): ApplyReport {
  if (verdict.diffId !== diff.id) {
    throw new Error(`verdict ${verdict.diffId} does not match diff ${diff.id}`);
  }
  const mode = opts.mode ?? 'atomic';
  const report: ApplyReport = {
    diffId: diff.id,
    applied: false,
    appliedFiles: [],
    skippedFiles: [],
    checkpointId: null,
    rolledBack: false,
    conflicts: [],
    errors: [],
  };

  if (verdict.decision === 'reject') {
    report.errors.push('verdict is reject — nothing applied');
    report.skippedFiles = diff.files.map((f) => f.path);
    return report;
  }

  // Which files may land under this verdict?
  const annotatedPaths = new Set(
    verdict.annotations.filter((a) => a.severity !== 'suggestion').map((a) => a.path),
  );
  let candidates = diff.files;
  if (verdict.decision === 'annotate') {
    if (mode === 'atomic') {
      report.errors.push('verdict is annotate — atomic mode applies nothing until the diff is revised');
      report.skippedFiles = diff.files.map((f) => f.path);
      return report;
    }
    candidates = diff.files.filter((f) => !annotatedPaths.has(f.path));
    report.skippedFiles = diff.files.filter((f) => annotatedPaths.has(f.path)).map((f) => f.path);
    if (candidates.length === 0) {
      report.errors.push('every file carries blocking annotations — nothing to apply');
      return report;
    }
  }

  // TOCTOU: the tree may have moved since the review — re-check now.
  const conflicts = detectConflicts({ ...diff, files: candidates });
  if (conflicts.length > 0) {
    if (mode === 'atomic') {
      report.conflicts = conflicts;
      report.errors.push('conflicts detected at apply time — nothing applied (re-propose on the current base)');
      report.skippedFiles = diff.files.map((f) => f.path);
      return report;
    }
    const conflicted = new Set(conflicts.map((c) => c.path));
    report.conflicts = conflicts;
    report.skippedFiles.push(...candidates.filter((f) => conflicted.has(f.path)).map((f) => f.path));
    candidates = candidates.filter((f) => !conflicted.has(f.path));
    if (candidates.length === 0) {
      report.errors.push('every remaining file conflicts — nothing applied');
      return report;
    }
  }

  if (isTurnCancelled()) {
    report.errors.push(TURN_CANCELLED_FEEDBACK);
    report.skippedFiles = diff.files.map((f) => f.path);
    return report;
  }

  // Snapshot BEFORE the first write, then all-or-nothing.
  const checkpoints = opts.checkpoints ?? getCheckpointManager();
  const absolutePaths = candidates.map((f) => path.join(diff.workDir, f.path));
  const checkpoint = checkpoints.createCheckpoint(`diff-review apply ${diff.id}`, absolutePaths);
  report.checkpointId = checkpoint.id;

  try {
    for (const file of candidates) {
      const abs = path.join(diff.workDir, file.path);
      if (file.newContent === null) {
        fs.rmSync(abs);
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, file.newContent, 'utf-8');
      }
      report.appliedFiles.push(file.path);
      recordAgentFileModification(abs);
    }
    report.applied = true;
    return report;
  } catch (err) {
    const rollback = checkpoints.rewindTo(checkpoint.id);
    report.rolledBack = rollback.success;
    report.applied = false;
    report.appliedFiles = [];
    report.skippedFiles = diff.files.map((f) => f.path);
    report.errors.push(
      `apply failed (${err instanceof Error ? err.message : String(err)}) — ` +
        (rollback.success ? 'rolled back cleanly' : `ROLLBACK INCOMPLETE: ${rollback.errors.join('; ')}`),
    );
    return report;
  }
}

/** Undo a previously applied diff (two-phase atomic restore via the checkpoint). */
export function rollbackAppliedDiff(
  checkpointId: string,
  checkpoints: ApplyCheckpointHost = getCheckpointManager(),
): { success: boolean; restored: string[]; errors: string[] } {
  return checkpoints.rewindTo(checkpointId);
}
