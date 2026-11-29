/**
 * ResultPanel — the right column of Fils (plan Cowork 2.4, step E8), replacing the universal preview
 * rail, the Activity section and the Files overlay in the new shell.
 *
 * Four tabs — Changes / Files / Preview / Journal — for ONE thread (`sessionId`). It stays folded
 * while the thread has produced nothing. A production of THIS thread (a diff, or a write/edit that
 * completed without error) unfolds it live, without any navigation; thinking, reads, errors and other
 * threads' events never do. A manual close holds for the rest of the user turn; a later productive
 * turn may unfold it again. Opening an existing thread does not unfold it by itself.
 *
 * Width: like the rail it replaces, an open panel that would leave the conversation narrower than
 * {@link MIN_CHAT_COLUMN_WITH_RESULT_PX} overlays the messages — below the thread header and above
 * the composer, both of which stay visible and usable (Electron recette at 1440×900: an overlay from
 * the top covered the header's « More » and « Result » controls).
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import { useAppStore } from '../../store';
import { RESULT_TABS, resultPanelOf, userTurnCount, type ResultTab } from '../../store/result-panel';
import type { DiffPreview, Message, TraceStep } from '../../types';
import { preferredResultTab, productionCount } from './result-model';
import { ResultChanges } from './ResultChanges';
import { ResultFiles } from './ResultFiles';
import { ResultPreview } from './ResultPreview';
import { ResultJournal } from './ResultJournal';

const EMPTY_STEPS: TraceStep[] = [];
const EMPTY_PREVIEWS: DiffPreview[] = [];
const EMPTY_MESSAGES: Message[] = [];

/** Width of the open panel. */
export const RESULT_PANEL_WIDTH_PX = 420;
/** Narrowest conversation column kept beside an inline Result panel. */
export const MIN_CHAT_COLUMN_WITH_RESULT_PX = 380;

/** Measure the panel's real parent (the chat pane, not the window) and decide inline vs overlay. */
function useResultOverlay(open: boolean) {
  const panelRef = useRef<HTMLElement>(null);
  const [overlay, setOverlay] = useState<{ active: boolean; top: number; bottom: number }>({ active: false, top: 0, bottom: 0 });
  useEffect(() => {
    const panel = panelRef.current;
    const pane = panel?.parentElement;
    if (!open || !panel || !pane || typeof ResizeObserver === 'undefined') {
      setOverlay({ active: false, top: 0, bottom: 0 });
      return;
    }
    const composer = pane.querySelector<HTMLElement>('[data-testid="message-composer"]');
    const header = pane.querySelector<HTMLElement>('[data-testid="thread-header"]');
    const update = () =>
      setOverlay({
        active: pane.clientWidth - RESULT_PANEL_WIDTH_PX < MIN_CHAT_COLUMN_WITH_RESULT_PX,
        top: header?.offsetHeight ?? 0,
        bottom: composer?.offsetHeight ?? 0,
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(pane);
    if (composer) observer.observe(composer);
    if (header) observer.observe(header);
    return () => observer.disconnect();
  }, [open]);
  return { panelRef, overlay };
}

/**
 * Auto-open rule of one thread. Production is compared with what the thread's panel already saw:
 * the first sight only records it, growth unfolds the panel unless it was closed by hand during the
 * current user turn.
 */
function useResultAutoOpen(sessionId: string, production: number, turn: number, previews: readonly DiffPreview[]) {
  useEffect(() => {
    const store = useAppStore.getState();
    const panel = resultPanelOf(store.resultPanels, sessionId);
    if (panel.seenProduction === null || production < panel.seenProduction) {
      store.patchResultPanel(sessionId, { seenProduction: production });
      return;
    }
    if (production === panel.seenProduction) return;
    const unfold = !panel.open && panel.closedForTurn !== turn;
    store.patchResultPanel(sessionId, {
      seenProduction: production,
      ...(unfold ? { open: true, tab: preferredResultTab(previews) } : {}),
    });
  }, [sessionId, production, turn, previews]);
}

interface ResultPanelProps {
  sessionId: string;
  cwd?: string;
  appPreview: ReactNode;
  appAvailable: boolean;
}

export function ResultPanel({ sessionId, cwd, appPreview, appAvailable }: ResultPanelProps) {
  const { t } = useTranslation();
  const panel = useAppStore((s) => resultPanelOf(s.resultPanels, sessionId));
  const steps = useAppStore((s) => s.sessionStates[sessionId]?.traceSteps ?? EMPTY_STEPS);
  const previews = useAppStore((s) => s.diffPreviews[sessionId] ?? EMPTY_PREVIEWS);
  const messages = useAppStore((s) => s.sessionStates[sessionId]?.messages ?? EMPTY_MESSAGES);
  const patchResultPanel = useAppStore((s) => s.patchResultPanel);
  const openResultPanel = useAppStore((s) => s.openResultPanel);
  const closeResultPanel = useAppStore((s) => s.closeResultPanel);
  const production = useMemo(() => productionCount(steps, previews), [steps, previews]);
  const turn = useMemo(() => userTurnCount(messages), [messages]);
  useResultAutoOpen(sessionId, production, turn, previews);
  const { panelRef, overlay } = useResultOverlay(panel.open);
  const tabRefs = useRef<Partial<Record<ResultTab, HTMLButtonElement | null>>>({});
  const panelId = `result-panel-${sessionId}`;

  if (!panel.open) {
    return (
      <aside
        className="flex w-9 shrink-0 flex-col items-center gap-2 border-l border-border bg-surface pt-3"
        data-testid="result-panel-collapsed"
        aria-label={t('result.title')}
      >
        <button
          type="button"
          onClick={() => openResultPanel(sessionId)}
          title={t('result.open')}
          aria-label={t('result.open')}
          aria-expanded={false}
          aria-controls={panelId}
          className="rounded p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          data-testid="result-open"
        >
          <PanelRightOpen size={16} aria-hidden="true" />
        </button>
        {production > 0 ? (
          <span
            className="rounded-full bg-accent px-1.5 text-[10px] font-medium leading-4 text-accent-foreground"
            title={t('result.produced', { count: production })}
            data-testid="result-produced-badge"
          >
            {production}
          </span>
        ) : null}
      </aside>
    );
  }

  const selectTab = (tab: ResultTab, focus = false) => {
    patchResultPanel(sessionId, { tab });
    if (focus) tabRefs.current[tab]?.focus();
  };
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = RESULT_TABS.indexOf(panel.tab);
    const next =
      event.key === 'ArrowRight' ? RESULT_TABS[(index + 1) % RESULT_TABS.length]
        : event.key === 'ArrowLeft' ? RESULT_TABS[(index - 1 + RESULT_TABS.length) % RESULT_TABS.length]
          : event.key === 'Home' ? RESULT_TABS[0]
            : event.key === 'End' ? RESULT_TABS[RESULT_TABS.length - 1]
              : undefined;
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  };

  return (
    <aside
      ref={panelRef}
      id={panelId}
      className={
        overlay.active
          ? 'absolute right-0 z-30 flex w-[min(420px,100%)] flex-col border-l border-border bg-surface shadow-2xl'
          : 'flex w-[420px] shrink-0 flex-col border-l border-border bg-surface'
      }
      style={overlay.active ? { top: overlay.top, bottom: overlay.bottom } : undefined}
      aria-label={t('result.title')}
      data-testid="result-panel"
      data-session-id={sessionId}
      data-layout={overlay.active ? 'overlay' : 'inline'}
    >
      <header className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <span className="px-1 text-xs font-semibold text-foreground">{t('result.title')}</span>
        <div
          role="tablist"
          aria-label={t('result.tablist')}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
          onKeyDown={onTabKeyDown}
        >
          {RESULT_TABS.map((tab) => {
            const selected = panel.tab === tab;
            return (
              <button
                key={tab}
                ref={(el) => {
                  tabRefs.current[tab] = el;
                }}
                type="button"
                role="tab"
                id={`${panelId}-tab-${tab}`}
                aria-selected={selected}
                aria-controls={`${panelId}-tabpanel`}
                tabIndex={selected ? 0 : -1}
                onClick={() => selectTab(tab)}
                className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  selected ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground'
                }`}
                data-testid={`result-tab-${tab}`}
              >
                {t(`result.tabs.${tab}`)}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => closeResultPanel(sessionId)}
          title={t('result.close')}
          aria-label={t('result.close')}
          aria-expanded
          aria-controls={panelId}
          className="rounded p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          data-testid="result-close"
        >
          <PanelRightClose size={14} aria-hidden="true" />
        </button>
      </header>
      <div
        role="tabpanel"
        id={`${panelId}-tabpanel`}
        aria-labelledby={`${panelId}-tab-${panel.tab}`}
        className="min-h-0 flex-1 overflow-auto"
        data-testid={`result-tabpanel-${panel.tab}`}
      >
        {panel.tab === 'changes' ? <ResultChanges key={sessionId} sessionId={sessionId} /> : null}
        {panel.tab === 'files' ? <ResultFiles key={sessionId} sessionId={sessionId} cwd={cwd} /> : null}
        {panel.tab === 'preview' ? (
          <ResultPreview key={sessionId} sessionId={sessionId} appPreview={appPreview} appAvailable={appAvailable} />
        ) : null}
        {panel.tab === 'journal' ? <ResultJournal key={sessionId} sessionId={sessionId} /> : null}
      </div>
    </aside>
  );
}
