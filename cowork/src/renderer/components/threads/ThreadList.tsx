/**
 * ThreadList — the left column of Fils (plan Cowork 2.4, step E8): the conversations of the shared
 * {@link ConversationList}, a « New thread » action, and the sessions found in the terminal (CLI) that
 * can be imported and resumed here — the « resume » entry the universal rail used to carry.
 *
 * Narrow workspace: the column folds to a strip whose button opens the History drawer, so the
 * conversation and its composer keep their width. Wide: the user's choice (folded or not) persists.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelLeftClose, PanelLeftOpen, Plus, Terminal } from 'lucide-react';
import { useAppStore } from '../../store';
import { runGuardedNavigation } from '../../store/navigation-guards';
import { ConversationList } from './ConversationList';

/** Below this workspace width the list folds so the conversation keeps a usable column. */
export const THREAD_LIST_MIN_WORKSPACE_PX = 1080;
const COLLAPSED_KEY = 'cowork.threads.listCollapsed';

interface ExternalSession {
  id: string;
  name: string;
  model: string;
  messageCount: number;
  lastAccessedAt: string;
  origin?: 'cli' | 'cowork' | 'mobile';
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** Width of the element's parent (the threads workspace), tracked with a ResizeObserver. */
function useParentNarrow(threshold: number) {
  const ref = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent || typeof ResizeObserver === 'undefined') return;
    const update = () => setNarrow(parent.clientWidth > 0 && parent.clientWidth < threshold);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [threshold]);
  return { ref, narrow };
}

export function ThreadList() {
  const { t } = useTranslation();
  const sessions = useAppStore((s) => s.sessions);
  const startNewSession = useAppStore((s) => s.startNewSession);
  const setShowConversationHistory = useAppStore((s) => s.setShowConversationHistory);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [external, setExternal] = useState<ExternalSession[]>([]);
  const [importError, setImportError] = useState(false);
  const { ref, narrow } = useParentNarrow(THREAD_LIST_MIN_WORKSPACE_PX);

  useEffect(() => {
    // A late answer must not touch an unmounted list (E8, reprise 3).
    let alive = true;
    void window.electronAPI?.session?.externalList?.()
      .then((list) => { if (alive) setExternal(Array.isArray(list) ? list : []); })
      .catch(() => { if (alive) setExternal([]); });
    return () => { alive = false; };
  }, []);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      if (next) localStorage.setItem(COLLAPSED_KEY, '1');
      else localStorage.removeItem(COLLAPSED_KEY);
    } catch {
      /* la préférence n'est qu'un confort */
    }
  };

  if (collapsed || narrow) {
    return (
      <aside
        ref={ref}
        className="flex w-9 shrink-0 flex-col items-center gap-2 border-r border-border bg-surface pt-3"
        aria-label={t('threads.listLabel')}
        data-testid="thread-list-collapsed"
      >
        <button
          type="button"
          onClick={() => (narrow ? setShowConversationHistory(true) : toggle())}
          title={t('threads.expand')}
          aria-label={t('threads.expand')}
          className="rounded p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          data-testid="thread-list-expand"
        >
          <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
        </button>
      </aside>
    );
  }

  const imported = new Set(sessions.map((item) => item.id));
  const importable = external.filter((item) => !imported.has(item.id) && !imported.has(`cli-import:${item.id}`)).slice(0, 8);

  const importAndOpen = async (id: string) => {
    setImportError(false);
    const session = await window.electronAPI?.session?.externalImport?.(id);
    if (!session) {
      setImportError(true);
      return;
    }
    runGuardedNavigation(() => {
      const store = useAppStore.getState();
      if (!store.sessions.some((candidate) => candidate.id === session.id)) store.addSession(session);
      store.openSession(session.id);
    });
  };

  return (
    <aside
      ref={ref}
      className="flex w-64 shrink-0 flex-col border-r border-border bg-surface"
      aria-label={t('threads.listLabel')}
      data-testid="thread-list"
    >
      <div className="flex items-center gap-1 border-b border-border px-2 py-2">
        <h2 className="flex-1 px-1 text-xs font-semibold text-foreground">{t('threads.title')}</h2>
        <button
          type="button"
          onClick={() => startNewSession()}
          title={t('threads.newThread')}
          aria-label={t('threads.newThread')}
          className="rounded p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          data-testid="thread-list-new"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={toggle}
          title={t('threads.collapse')}
          aria-label={t('threads.collapse')}
          className="rounded p-1 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          data-testid="thread-list-collapse"
        >
          <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <ConversationList testId="thread-list-conversations" compact />
      {importable.length > 0 ? (
        <section className="max-h-48 shrink-0 overflow-y-auto border-t border-border p-2" aria-label={t('threads.fromTerminal')} data-testid="thread-list-external">
          <h3 className="flex items-center gap-1 px-1 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            <Terminal className="h-3 w-3" aria-hidden="true" />
            {t('threads.fromTerminal')}
          </h3>
          {importError ? <p className="px-1 text-[11px] text-danger">{t('threads.importFailed')}</p> : null}
          <ul>
            {importable.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => void importAndOpen(item.id)}
                  className="w-full truncate rounded px-1.5 py-1 text-left text-xs text-foreground hover:bg-background"
                  title={item.name}
                >
                  {item.name}
                  <span className="ml-1 text-[10px] text-muted-foreground">{item.origin ?? 'cli'}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}
