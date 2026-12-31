/**
 * Result › Changes (plan Cowork 2.4, step E8): the files the engine reported as changed, grouped by
 * turn, each expandable to its diff — and « Undo this turn » / « Redo » for THIS thread.
 *
 * The undo targets the identified last undoable turn of the thread (its timeline comes from the main
 * process); the message shown is the outcome actually returned, never announced in advance.
 *
 * Two sources, shown separately: the thread's TURNS as recorded by the snapshot engine (files each
 * turn changed, undone or not — the ground truth of « Undo this turn »), and the DIFFS the agent
 * engine reported while working (with excerpts). They do not share a numbering.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Redo2, Undo2 } from 'lucide-react';
import { useAppStore } from '../../store';
import { useSessionCheckpointTimeline } from '../../store/selectors';
import type { DiffEntry, DiffPreview } from '../../types';
import { DiffViewer } from '../DiffViewer';
import {
  describeCheckpointResult,
  describeUndoTarget,
  refreshSessionCheckpoints,
  runCheckpointOp,
  type CheckpointOp,
} from '../../commands/checkpoint-actions';
import { changesByTurn } from './result-model';

const EMPTY_PREVIEWS: DiffPreview[] = [];

const ACTION_TONE: Record<DiffEntry['action'], string> = {
  create: 'text-success',
  modify: 'text-warning',
  delete: 'text-danger',
  rename: 'text-accent',
};

export function ResultChanges({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const previews = useAppStore((s) => s.diffPreviews[sessionId] ?? EMPTY_PREVIEWS);
  const timeline = useSessionCheckpointTimeline(sessionId);
  const turns = useMemo(() => changesByTurn(previews), [previews]);
  // Most recent first; a turn that changed nothing is noise, unless it was undone.
  const recorded = useMemo(
    () => (timeline?.turns ?? []).filter((turn) => turn.state !== 'running' && (turn.files.length > 0 || turn.state === 'undone')).slice().reverse(),
    [timeline],
  );
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<CheckpointOp | null>(null);
  const [notice, setNotice] = useState<{ tone: 'success' | 'info' | 'error'; text: string } | null>(null);

  // The component is keyed by thread: a result arriving after a thread switch lands on an unmounted
  // instance and is dropped, never shown in the other thread.
  useEffect(() => {
    void refreshSessionCheckpoints(sessionId);
  }, [sessionId]);

  const run = async (op: CheckpointOp) => {
    setBusy(op);
    setNotice(null);
    const result = await runCheckpointOp(op, sessionId);
    setNotice(describeCheckpointResult(result));
    setBusy(null);
  };

  // A blocked target says WHY (another thread at the same time, turn still running…), not just which
  // turn it is: a disabled button titled « Undo turn 2 » explained nothing (E8, reprise 1).
  const blocked = (reason: string | null | undefined) =>
    reason ? t(`checkpoints.session.reason.${reason}`, { files: '', message: reason }) : null;
  const undoTitle =
    blocked(timeline?.undoBlockedBy) ??
    describeUndoTarget(timeline ?? undefined, 'undo') ??
    t(timeline?.tracked === false ? 'checkpoints.session.reason.not-git' : 'checkpoints.session.reason.nothing-to-undo');
  const redoTitle =
    blocked(timeline?.redoBlockedBy) ??
    describeUndoTarget(timeline ?? undefined, 'redo') ??
    t('checkpoints.session.reason.nothing-to-redo');

  return (
    <div className="space-y-3 p-3" data-testid="result-changes">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => void run('undo')}
            disabled={busy !== null || !timeline?.canUndo}
            title={undoTitle}
            aria-label={`${t('checkpoints.session.undoTurn')} — ${undoTitle}`}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50"
            data-testid="result-undo"
          >
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
            {busy === 'undo' ? t('checkpoints.session.working') : t('checkpoints.session.undoTurn')}
          </button>
          <button
            type="button"
            onClick={() => void run('redo')}
            disabled={busy !== null || !timeline?.canRedo}
            title={redoTitle}
            aria-label={`${t('checkpoints.session.redoTurn')} — ${redoTitle}`}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground transition-colors hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-50"
            data-testid="result-redo"
          >
            <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
            {busy === 'redo' ? t('checkpoints.session.working') : t('checkpoints.session.redoTurn')}
          </button>
        </div>
        {!timeline?.canUndo && !notice ? (
          <p className="text-[11px] text-muted-foreground" data-testid="result-undo-hint">{undoTitle}</p>
        ) : null}
        <p
          role="status"
          aria-live="polite"
          className={`text-[11px] ${notice?.tone === 'error' ? 'text-danger' : notice?.tone === 'success' ? 'text-success' : 'text-muted-foreground'}`}
          data-testid="result-notice"
        >
          {notice?.text ?? ''}
        </p>
      </div>

      {recorded.length > 0 ? (
        <section className="rounded-md border border-border" aria-label={t('result.changes.turns')} data-testid="result-turns">
          <h3 className="border-b border-border px-3 py-1.5 text-xs font-medium text-foreground">{t('result.changes.turns')}</h3>
          <ol className="divide-y divide-border">
            {recorded.map((turn) => (
              <li key={turn.id} className="px-3 py-1.5" data-testid={`result-turn-${turn.turn}`} data-state={turn.state}>
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-medium text-foreground">{t('result.changes.turn', { turn: turn.turn })}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={turn.description}>
                    {turn.description.replace(/^Turn:\s*/, '')}
                  </span>
                  <span className={`shrink-0 text-[10px] ${turn.state === 'undone' ? 'text-warning' : 'text-muted-foreground'}`}>
                    {turn.state === 'undone' ? t('result.changes.undoneBadge') : t('result.changes.fileCount', { count: turn.files.length })}
                  </span>
                </div>
                {turn.files.length > 0 ? (
                  <ul className="mt-0.5 space-y-0.5 pl-2">
                    {turn.files.map((file) => (
                      <li key={file} className={`truncate font-mono text-[11px] ${turn.state === 'undone' ? 'text-muted-foreground line-through' : 'text-foreground'}`}>
                        {file}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {turns.length > 0 && recorded.length > 0 ? (
        <h3 className="px-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('result.changes.diffs')}</h3>
      ) : null}
      {turns.length === 0 && recorded.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
          {t('result.changes.empty')}
        </p>
      ) : (
        turns.map((turn) => (
          <section key={turn.turnId} className="rounded-md border border-border" aria-label={t('result.changes.diffGroup', { turn: turn.turnId })}>
            <h3 className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs font-medium text-foreground">
              {t('result.changes.diffGroup', { turn: turn.turnId })}
              <span className="text-[11px] font-normal text-muted-foreground">
                {t('result.changes.fileCount', { count: turn.diffs.length })}
              </span>
            </h3>
            <ul className="space-y-0.5 p-1.5">
              {turn.diffs.map((diff) => {
                const id = `${turn.turnId}:${diff.path}`;
                const open = expanded === id;
                return (
                  <li key={diff.path} className="text-sm">
                    <button
                      type="button"
                      onClick={() => setExpanded(open ? null : id)}
                      aria-expanded={open}
                      title={t('result.changes.toggleDiff', { path: diff.path })}
                      className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-surface-hover"
                      data-testid={`result-change-${diff.path}`}
                    >
                      <span className="w-3 shrink-0 text-center text-[10px] text-muted-foreground" aria-hidden="true">
                        {open ? '▾' : '▸'}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{diff.path}</span>
                      <span className={`shrink-0 text-[10px] ${ACTION_TONE[diff.action]}`}>{t(`result.changes.action.${diff.action}`)}</span>
                      <span className="shrink-0 text-[11px] tabular-nums text-success">+{diff.linesAdded}</span>
                      <span className="shrink-0 text-[11px] tabular-nums text-danger">−{diff.linesRemoved}</span>
                    </button>
                    {open ? (
                      <div className="mt-1 overflow-hidden rounded border border-border">
                        <DiffViewer diff={diff} readOnly />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
