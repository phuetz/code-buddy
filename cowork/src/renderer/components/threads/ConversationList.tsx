/**
 * ConversationList — the body shared by the History drawer and the thread list of Fils (plan Cowork
 * 2.4, step E8): every conversation, pinned first then grouped by date, searchable, with rename / pin
 * / export / archive. Mutations go through the REAL `session.updateSettings` IPC (the local store is
 * patched optimistically). Opening a thread is one guarded navigation gesture: refused, nothing
 * changes; accepted, the conversation is shown in Fils.
 *
 * Row actions show on hover AND on keyboard focus (they were hover-only).
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, Check, FileDown, FileText, Pencil, Pin, PinOff, Search } from 'lucide-react';

import { useAppStore } from '../../store';
import { runGuardedNavigation } from '../../store/navigation-guards';
import { groupSessions } from '../conversation-history-model';

interface ConversationListProps {
  /** Called after a thread was opened (the drawer closes itself). Runs inside the guarded gesture. */
  onOpened?: () => void;
  autoFocusSearch?: boolean;
  /** Test id of the root, distinct for the drawer and the inline list. */
  testId: string;
  compact?: boolean;
}

export function ConversationList({ onOpened, autoFocusSearch = false, testId, compact = false }: ConversationListProps) {
  const { t } = useTranslation();
  const sessions = useAppStore((s) => s.sessions);
  const setSessions = useAppStore((s) => s.setSessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const setActiveSession = useAppStore((s) => s.setActiveSession);
  const setPrimaryView = useAppStore((s) => s.setPrimaryView);

  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');

  const sections = useMemo(() => groupSessions(sessions, query, Date.now()), [sessions, query]);

  const patchLocal = (id: string, patch: Partial<(typeof sessions)[number]>) => {
    setSessions(sessions.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  // Geste confirmé une fois, avant toute mutation : refusé, la session et le panneau d'origine restent.
  const open = (id: string) => {
    runGuardedNavigation(() => {
      setActiveSession(id);
      setPrimaryView('threads', 'chat');
      onOpened?.();
    });
  };

  const togglePin = (id: string, pinned: boolean) => {
    patchLocal(id, { pinned: !pinned });
    void window.electronAPI?.session?.updateSettings?.(id, { pinned: !pinned });
  };

  const archive = (id: string) => {
    patchLocal(id, { archived: true });
    void window.electronAPI?.session?.updateSettings?.(id, { archived: true });
  };

  const commitRename = (id: string) => {
    const title = draftTitle.trim();
    setRenaming(null);
    if (!title) return;
    patchLocal(id, { title });
    void window.electronAPI?.session?.updateSettings?.(id, { title });
  };

  const actionClass = 'rounded p-1 text-muted-foreground hover:text-foreground focus-visible:text-foreground';

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid={testId}>
      <div className="border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <input
            autoFocus={autoFocusSearch}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('threads.search')}
            aria-label={t('threads.search')}
            className="w-full rounded-md border border-border bg-background py-1.5 pl-7 pr-2 text-xs text-foreground focus:border-accent focus:outline-none"
            data-testid="history-search"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {sections.length === 0 ? (
          <p className="px-1 py-4 text-xs text-muted-foreground">{t('threads.empty')}</p>
        ) : (
          sections.map((section) => (
            <div key={section.key} className="mb-3">
              <h3 className="px-1 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                {t(`threads.groups.${section.key}`)}
              </h3>
              <ul aria-label={t(`threads.groups.${section.key}`)}>
                {section.sessions.map((session) => {
                  const title = session.title || t('threads.untitled');
                  const active = session.id === activeSessionId;
                  return (
                    <li
                      key={session.id}
                      className={`group flex items-center gap-1 rounded-md px-1.5 py-1 ${active ? 'bg-accent/15' : 'hover:bg-background'}`}
                    >
                      {renaming === session.id ? (
                        <>
                          <input
                            autoFocus
                            type="text"
                            value={draftTitle}
                            onChange={(e) => setDraftTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') commitRename(session.id);
                              if (e.key === 'Escape') {
                                e.stopPropagation();
                                setRenaming(null);
                              }
                            }}
                            aria-label={t('threads.rename')}
                            className="min-w-0 flex-1 rounded border border-accent bg-background px-1 py-0.5 text-xs text-foreground focus:outline-none"
                            data-testid="history-rename-input"
                          />
                          <button type="button" onClick={() => commitRename(session.id)} className="rounded p-1 text-success" aria-label={t('threads.confirmRename')}>
                            <Check className="h-3 w-3" aria-hidden="true" />
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => open(session.id)}
                            aria-current={active ? 'true' : undefined}
                            className={`min-w-0 flex-1 truncate text-left ${compact ? 'text-xs' : 'text-xs'} text-foreground`}
                            title={title}
                          >
                            {session.pinned ? <Pin className="mr-1 inline h-3 w-3 text-accent" aria-hidden="true" /> : null}
                            {title}
                          </button>
                          <div className="hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
                            <button
                              type="button"
                              title={t('threads.rename')}
                              aria-label={`${t('threads.rename')} — ${title}`}
                              onClick={() => {
                                setRenaming(session.id);
                                setDraftTitle(session.title || '');
                              }}
                              className={actionClass}
                            >
                              <Pencil className="h-3 w-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title={session.pinned ? t('threads.unpin') : t('threads.pin')}
                              aria-label={`${session.pinned ? t('threads.unpin') : t('threads.pin')} — ${title}`}
                              onClick={() => togglePin(session.id, Boolean(session.pinned))}
                              className={actionClass}
                            >
                              {session.pinned ? <PinOff className="h-3 w-3" aria-hidden="true" /> : <Pin className="h-3 w-3" aria-hidden="true" />}
                            </button>
                            <button
                              type="button"
                              title={t('threads.exportMarkdown')}
                              aria-label={`${t('threads.exportMarkdown')} — ${title}`}
                              onClick={() => void window.electronAPI?.session?.exportToFile?.(session.id, { format: 'markdown', redactSecrets: true })}
                              className={actionClass}
                              data-testid="history-export-md"
                            >
                              <FileText className="h-3 w-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title={t('threads.exportPdf')}
                              aria-label={`${t('threads.exportPdf')} — ${title}`}
                              onClick={() => void window.electronAPI?.session?.exportPdf?.(session.id)}
                              className={actionClass}
                              data-testid="history-export-pdf"
                            >
                              <FileDown className="h-3 w-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title={t('threads.archive')}
                              aria-label={`${t('threads.archive')} — ${title}`}
                              onClick={() => archive(session.id)}
                              className="rounded p-1 text-muted-foreground hover:text-destructive focus-visible:text-destructive"
                            >
                              <Archive className="h-3 w-3" aria-hidden="true" />
                            </button>
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
