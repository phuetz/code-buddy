/**
 * ConversationHistoryDrawer — the ChatGPT-style conversation history as a left drawer over any view
 * (rail 🕘 or ⌘K); selecting a conversation activates it and shows it in Fils. Its body is the shared
 * {@link ConversationList}, also inlined as the thread list of Fils (E8).
 */
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { History, X } from 'lucide-react';

import { useAppStore } from '../store';
import { ConversationList } from './threads/ConversationList';

export function ConversationHistoryDrawer() {
  const { t } = useTranslation();
  const show = useAppStore((s) => s.showConversationHistory);
  const setShow = useAppStore((s) => s.setShowConversationHistory);

  // Full-window overlay: Escape closes it like every other shell overlay. An inline
  // rename stops propagation of its own Escape, so it never reaches this listener.
  useEffect(() => {
    if (!show) return undefined;
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setShow(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [show, setShow]);

  if (!show) return null;

  return (
    <div className="fixed inset-0 z-40 flex" data-testid="conversation-history">
      {/* Backdrop */}
      <button
        type="button"
        aria-label={t('threads.closeHistory')}
        onClick={() => setShow(false)}
        className="absolute inset-0 bg-black/40"
      />
      {/* Drawer */}
      <aside className="relative z-10 flex h-full w-80 flex-col border-r border-border bg-surface shadow-xl" aria-label={t('threads.historyTitle')}>
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <History className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">{t('threads.historyTitle')}</h2>
          <button
            type="button"
            onClick={() => setShow(false)}
            className="ml-auto rounded p-1 text-muted-foreground hover:text-foreground"
            aria-label={t('threads.closeHistory')}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <ConversationList testId="conversation-history-list" autoFocusSearch onOpened={() => setShow(false)} />
      </aside>
    </div>
  );
}
