/**
 * Pure derivations behind the Result panel of Fils (plan Cowork 2.4, step E8).
 *
 * What counts as « produced » — and therefore may unfold the panel — is decided here, deterministic
 * and unit-tested: a diff the engine reported for the thread, or a file write/edit tool call that
 * COMPLETED without error. Thinking, text, reads, failed calls and anything from another thread do
 * not count.
 */
import type { DiffEntry, DiffPreview, TraceStep } from '../../types';
import { fileOpOf } from '../../utils/file-activity';
import type { ResultTab } from '../../store/result-panel';

/** A write or edit that actually happened (completed, not an error). */
export function isProductiveStep(step: TraceStep): boolean {
  if (step.status !== 'completed' || step.isError) return false;
  const fileOp = fileOpOf(step);
  return fileOp !== null && fileOp.op !== 'read';
}

/** Monotonic production counter of one thread: diff entries + successful writes/edits. */
export function productionCount(steps: readonly TraceStep[] | undefined, previews: readonly DiffPreview[] | undefined): number {
  let count = 0;
  for (const step of steps ?? []) if (isProductiveStep(step)) count += 1;
  for (const preview of previews ?? []) count += preview.diffs?.length ?? 0;
  return count;
}

/** Tab to show when production unfolds the panel: the diffs when there are some, else the files. */
export function preferredResultTab(previews: readonly DiffPreview[] | undefined): ResultTab {
  return (previews ?? []).some((preview) => (preview.diffs?.length ?? 0) > 0) ? 'changes' : 'files';
}

export interface TurnChanges {
  turnId: number;
  timestamp: number;
  diffs: DiffEntry[];
}

/**
 * Diffs grouped by the turn the engine reported them for, newest turn first. Within a turn the latest
 * entry per path wins. Turns without any diff are dropped.
 */
export function changesByTurn(previews: readonly DiffPreview[] | undefined): TurnChanges[] {
  const byTurn = new Map<number, { timestamp: number; byPath: Map<string, DiffEntry> }>();
  for (const preview of previews ?? []) {
    const bucket = byTurn.get(preview.turnId) ?? { timestamp: preview.timestamp, byPath: new Map<string, DiffEntry>() };
    bucket.timestamp = Math.max(bucket.timestamp, preview.timestamp);
    for (const entry of preview.diffs ?? []) if (entry?.path) bucket.byPath.set(entry.path, entry);
    byTurn.set(preview.turnId, bucket);
  }
  return [...byTurn.entries()]
    .map(([turnId, bucket]) => ({ turnId, timestamp: bucket.timestamp, diffs: [...bucket.byPath.values()] }))
    .filter((turn) => turn.diffs.length > 0)
    .sort((a, b) => b.timestamp - a.timestamp || b.turnId - a.turnId);
}

/**
 * Resolve a (possibly relative) trace path against the thread's working directory so the preview can
 * load it. Absolute POSIX, Windows (`C:/` or `C:\`) and `~`-rooted paths pass through.
 */
export function resolveForPreview(path: string, cwd?: string): string {
  if (!cwd) return path;
  const isAbsolute = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('~') || path.startsWith('\\\\');
  if (isAbsolute) return path;
  const windows = /^[A-Za-z]:[\\/]/.test(cwd) || cwd.includes('\\');
  const base = cwd.replace(/[\\/]+$/, '');
  return windows ? `${base}\\${path.replace(/\//g, '\\')}` : `${base}/${path}`;
}
