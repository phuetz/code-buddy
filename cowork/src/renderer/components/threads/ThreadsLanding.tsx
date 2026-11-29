/**
 * ThreadsLanding — Fils without a selected thread (plan Cowork 2.4, step E8): the thread list with an
 * invitation to choose one. No composer here — Home owns the only empty-chat composer; « New
 * thread » goes there.
 */
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { useAppStore } from '../../store';
import { ConversationList } from './ConversationList';

export function ThreadsLanding() {
  const { t } = useTranslation();
  const startNewSession = useAppStore((s) => s.startNewSession);
  return (
    <div className="flex h-full min-h-0 justify-center overflow-hidden bg-background p-6" data-testid="threads-landing">
      <div className="flex w-full max-w-xl min-h-0 flex-col rounded-xl border border-border bg-surface">
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">{t('threads.title')}</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('threads.choose')}</p>
          </div>
          <button
            type="button"
            onClick={() => startNewSession()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-foreground hover:opacity-90"
            data-testid="threads-landing-new"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t('threads.newThread')}
          </button>
        </div>
        <ConversationList testId="threads-landing-list" />
      </div>
    </div>
  );
}
