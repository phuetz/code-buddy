/**
 * « Undo this turn » from the renderer (plan Cowork 2.4, step E8).
 *
 * One client for every caller — the Result panel, the `/undo` `/redo` slash commands and the old
 * shell's Context panel: the call always names the thread, the thread's timeline is refreshed from
 * the main process afterwards, and the message shown is built from the RESULT received — never a
 * success announced before or without it.
 *
 * @module renderer/commands/checkpoint-actions
 */

import i18n from '../i18n/config';
import { useAppStore } from '../store';
import type { CheckpointListResult, CheckpointOpResult, SessionCheckpointTimeline } from '../types';

export type CheckpointOp = 'undo' | 'redo';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Reads the thread's turn timeline and stores it under that thread. */
export async function refreshSessionCheckpoints(sessionId: string | null): Promise<CheckpointListResult> {
  if (!sessionId) return { ok: false, reason: 'invalid-session' };
  const list = window.electronAPI?.checkpoint?.list;
  if (!list) return { ok: false, reason: 'engine-unavailable' };
  try {
    const result = await list(sessionId);
    if (!isObject(result) || typeof result.ok !== 'boolean') return { ok: false, reason: 'error' };
    if (result.ok) useAppStore.getState().setSessionCheckpointTimeline(sessionId, result.timeline);
    return result;
  } catch {
    return { ok: false, reason: 'error' };
  }
}

/** Undo or redo the identified turn of `sessionId`; the timeline is refreshed whatever the outcome. */
export async function runCheckpointOp(op: CheckpointOp, sessionId: string | null): Promise<CheckpointOpResult> {
  if (!sessionId) return { ok: false, op, reason: 'invalid-session' };
  const fn = window.electronAPI?.checkpoint?.[op];
  if (!fn) return { ok: false, op, reason: 'engine-unavailable' };
  let result: CheckpointOpResult;
  try {
    const raw = await fn(sessionId);
    result = isObject(raw) && typeof raw.ok === 'boolean' ? raw : { ok: false, op, reason: 'error' };
  } catch (err) {
    result = { ok: false, op, reason: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  await refreshSessionCheckpoints(sessionId);
  return result;
}

/** Plain-language, translated outcome of an undo/redo. */
export function describeCheckpointResult(result: CheckpointOpResult): { tone: 'success' | 'info' | 'error'; text: string } {
  if (result.ok) {
    const key = result.op === 'undo' ? 'checkpoints.session.undone' : 'checkpoints.session.redone';
    return { tone: 'success', text: i18n.t(key, { turn: result.turn.turn, count: result.files.length }) };
  }
  const files = (result.files ?? []).slice(0, 3).join(', ') + ((result.files?.length ?? 0) > 3 ? '…' : '');
  const text = i18n.t(`checkpoints.session.reason.${result.reason}`, {
    files,
    message: result.message ?? result.reason,
  });
  const benign = result.reason === 'nothing-to-undo' || result.reason === 'nothing-to-redo' || result.reason === 'turn-running';
  return { tone: benign ? 'info' : 'error', text };
}

/** Turn label for a button title: which turn « Undo this turn » targets. */
export function describeUndoTarget(timeline: SessionCheckpointTimeline | undefined, op: CheckpointOp): string | null {
  const target = op === 'undo' ? timeline?.undoTarget : timeline?.redoTarget;
  if (!target) return null;
  const key = op === 'undo' ? 'checkpoints.session.undoTurnTitle' : 'checkpoints.session.redoTurnTitle';
  return i18n.t(key, {
    turn: target.turn,
    count: target.files.length,
    description: target.description.replace(/^Turn:\s*/, ''),
  });
}
