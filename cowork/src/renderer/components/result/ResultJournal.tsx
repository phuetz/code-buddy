/**
 * Result › Journal (plan Cowork 2.4, step E8): the calm work-log of THIS thread (tool calls,
 * reasoning, results), then — secondary, folded — what the old universal rail carried: active runs,
 * « Continue in the terminal », queued messages and approvals, declared resources (read-only), the
 * runtime observatory and the session proofs. Nothing is dropped, only moved here.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../store';
import { useActiveQueuedIntents } from '../../store/selectors';
import type { DiffPreview, TraceStep } from '../../types';
import { summarizeLatencyHistory } from '../../../shared/session-latency';
import { formatHandoffNotice } from '../../commands/terminal-handoff';
import { formatResourceDetail, resourceStateLabel, resourceStateTone, type ResourceRowView } from '../../commands/resources-view';
import { activityStatus, traceStepToLine, type Translate } from '../activity-pane-helpers';

const EMPTY_STEPS: TraceStep[] = [];
const EMPTY_PREVIEWS: DiffPreview[] = [];

function formatLatency(value?: number): string {
  if (value === undefined) return '—';
  return value < 1_000 ? `${Math.round(value)}ms` : `${(value / 1_000).toFixed(1)}s`;
}

type Resources = { status: 'ok'; resources: ResourceRowView[] } | { status: 'empty'; hint: string } | { status: 'error'; message: string } | null;

export function ResultJournal({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const tr = t as unknown as Translate;
  const steps = useAppStore((s) => s.sessionStates[sessionId]?.traceSteps ?? EMPTY_STEPS);
  const activeTurn = useAppStore((s) => s.sessionStates[sessionId]?.activeTurn ?? null);
  const previews = useAppStore((s) => s.diffPreviews[sessionId] ?? EMPTY_PREVIEWS);
  const sessions = useAppStore((s) => s.sessions);
  const approvals = useAppStore((s) => s.pendingApprovals);
  const setPrimaryView = useAppStore((s) => s.setPrimaryView);
  const setShowActivityFeed = useAppStore((s) => s.setShowActivityFeed);
  const queued = useActiveQueuedIntents();
  const [handoff, setHandoff] = useState<{ state: 'idle' | 'working' | 'done' | 'error'; text?: string }>({ state: 'idle' });
  const [resources, setResources] = useState<Resources>(null);

  useEffect(() => {
    // Read-only: the main process lists the catalog file; it never probes. A late answer (panel
    // closed, thread switched) must not touch an unmounted component.
    let alive = true;
    void window.electronAPI?.tools?.resourceCatalog?.list?.()
      .then((value) => { if (alive) setResources(value); })
      .catch(() => { if (alive) setResources(null); });
    return () => { alive = false; };
  }, []);

  const status = activityStatus(steps, activeTurn, tr);
  const lines = useMemo(() => steps.map((step) => traceStepToLine(step, tr)), [steps, tr]);
  const running = useMemo(() => sessions.filter((item) => item.status === 'running'), [sessions]);
  const recent = useMemo(() => [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6), [sessions]);

  const exportToTerminal = async () => {
    setHandoff({ state: 'working' });
    try {
      const result = await window.electronAPI?.session?.exportToCli?.(sessionId);
      if (!result) throw new Error(t('result.journal.apiUnavailable'));
      let copied = false;
      try {
        await navigator.clipboard.writeText(result.command);
        copied = true;
      } catch {
        copied = false;
      }
      setHandoff({ state: 'done', text: formatHandoffNotice(result, copied) });
    } catch (error) {
      setHandoff({ state: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div className="space-y-3 p-3" data-testid="result-journal">
      <div className="flex items-center gap-2">
        <span
          className={`rounded-full px-2 py-0.5 text-xs ${status.busy ? 'bg-accent text-accent-foreground' : 'bg-muted text-muted-foreground'}`}
          data-testid="result-journal-status"
        >
          {status.busy ? <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" /> : null}
          {status.text}
        </span>
      </div>

      {lines.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">{t('result.journal.empty')}</p>
      ) : (
        <ol className="space-y-0.5" data-testid="result-journal-lines">
          {lines.map((line) => (
            <li
              key={line.id}
              className={`flex items-start gap-2 rounded-md px-2 py-1 text-sm ${line.error ? 'text-danger' : line.running ? 'text-foreground' : 'text-muted-foreground'}`}
            >
              <span className="mt-0.5 w-4 shrink-0 text-center" aria-hidden="true">
                {line.running ? <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-current" /> : line.glyph}
              </span>
              <span className="min-w-0 flex-1">
                <span className="font-medium text-foreground">{line.label}</span>
                {line.detail ? <span className="text-muted-foreground"> — {line.detail}</span> : null}
              </span>
              {typeof line.durationMs === 'number' && line.durationMs > 0 ? (
                <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                  {line.durationMs < 1000 ? `${line.durationMs}ms` : `${(line.durationMs / 1000).toFixed(1)}s`}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      )}

      <details className="rounded-md border border-border" data-testid="result-journal-continuity">
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-foreground">{t('result.journal.continuity')}</summary>
        <div className="space-y-3 border-t border-border p-3">
          <div className="space-y-1" data-testid="continue-in-terminal">
            <button
              type="button"
              onClick={() => void exportToTerminal()}
              disabled={handoff.state === 'working'}
              className="rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-surface-hover disabled:opacity-50"
            >
              {t('result.journal.continueInTerminal')}
            </button>
            {handoff.text ? (
              <p className={`break-all text-[11px] ${handoff.state === 'error' ? 'text-danger' : 'text-muted-foreground'}`}>{handoff.text}</p>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-border p-2">
              <div className="text-base font-semibold text-foreground">{queued.length}</div>
              <div className="text-[11px] text-muted-foreground">{t('result.journal.queued')}</div>
            </div>
            <div className="rounded-lg border border-border p-2">
              <div className="text-base font-semibold text-foreground">{approvals.length}</div>
              <div className="text-[11px] text-muted-foreground">{t('result.journal.approvals')}</div>
            </div>
          </div>

          <section className="space-y-1" aria-label={t('result.journal.running')}>
            <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('result.journal.running')}</h4>
            {running.length === 0 ? <p className="text-[11px] text-muted-foreground">{t('result.journal.noRunning')}</p> : null}
            {running.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => useAppStore.getState().openSession(item.id)}
                className="flex w-full items-center gap-2 rounded border border-border px-2 py-1 text-left text-xs text-foreground hover:bg-surface-hover"
              >
                <span className="h-2 w-2 animate-pulse rounded-full bg-success" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
              </button>
            ))}
          </section>

          {resources ? (
            <section className="space-y-1" data-testid="resource-catalog-view" aria-label={t('result.journal.resources')}>
              <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('result.journal.resources')}</h4>
              {resources.status === 'ok'
                ? resources.resources.map((item) => {
                    const tone = resourceStateTone(item.state);
                    return (
                      <div key={item.id} className="rounded border border-border px-2 py-1">
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-xs text-foreground">{item.id}</span>
                          <span className={`text-[10px] font-medium ${tone === 'success' ? 'text-success' : tone === 'danger' ? 'text-danger' : tone === 'warning' ? 'text-warning' : 'text-muted-foreground'}`}>
                            {resourceStateLabel(item.state)}
                          </span>
                        </div>
                        <div className="truncate text-[10px] text-muted-foreground" title={formatResourceDetail(item)}>{formatResourceDetail(item)}</div>
                      </div>
                    );
                  })
                : null}
              {resources.status === 'empty' ? <p className="text-[11px] text-muted-foreground">{resources.hint}</p> : null}
              {resources.status === 'error' ? <p className="text-[11px] text-danger">{resources.message}</p> : null}
            </section>
          ) : null}

          {recent.length > 0 ? (
            <section className="space-y-1" data-testid="runtime-observatory" aria-label={t('result.journal.observatory')}>
              <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('result.journal.observatory')}</h4>
              {recent.map((item) => {
                const summary = item.intelligence
                  ? summarizeLatencyHistory(item.intelligence, { configSetId: item.intelligence.configSetId, model: item.model })
                  : null;
                const p95 = summary?.p95Ms;
                const overBudget = p95 !== undefined && p95 > (item.intelligence?.latencyBudgetMs ?? 900);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => useAppStore.getState().openSession(item.id)}
                    className="grid w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 rounded border border-border px-2 py-1 text-left hover:bg-surface-hover"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-xs text-foreground">{item.title}</span>
                      <span className="block truncate text-[10px] text-muted-foreground">
                        {item.model ?? t('result.journal.defaultModel')} · {item.intelligence?.executionLocation ?? 'local'}
                      </span>
                    </span>
                    <span className={`text-[10px] font-medium ${overBudget ? 'text-warning' : 'text-success'}`}>p95 {formatLatency(p95)}</span>
                    <span
                      className={`h-2 w-2 rounded-full ${item.status === 'running' ? 'animate-pulse bg-success' : item.status === 'error' ? 'bg-danger' : 'bg-muted-foreground/30'}`}
                      title={item.status}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </section>
          ) : null}

          <section className="space-y-1" data-testid="proof-aware-preview" aria-label={t('result.journal.proofs')}>
            <h4 className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{t('result.journal.proofs')}</h4>
            {previews.length === 0 ? <p className="text-[11px] text-muted-foreground">{t('result.journal.noProofs')}</p> : null}
            {previews.map((preview) => (
              <div key={`${preview.turnId}:${preview.timestamp}`} className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground">
                {t('result.journal.proofTurn', { turn: preview.turnId, count: preview.diffs.length })}
              </div>
            ))}
            <div className="flex flex-wrap gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => setPrimaryView('fleet')}
                className="rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-surface-hover"
              >
                {t('result.journal.openCapsules')}
              </button>
              <button
                type="button"
                onClick={() => setShowActivityFeed(true)}
                className="rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-surface-hover"
                data-testid="result-journal-global-activity"
              >
                {t('result.journal.globalActivity')}
              </button>
            </div>
          </section>
        </div>
      </details>
    </div>
  );
}
