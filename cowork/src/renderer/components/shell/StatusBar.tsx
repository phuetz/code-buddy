import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../store';
import { LiveBudgetMeter } from '../LiveBudgetMeter';

/** Passive projection of the same live fleet store used by Mission Control. */
export function StatusBar() {
  const { t } = useTranslation();
  const running = useAppStore((s) => Object.values(s.fleetPeers).reduce((total, peer) =>
    total + (peer.status === 'authenticated' || peer.status === 'connected'
      ? Math.max(0, peer.capability?.activeRequests ?? 0) : 0), 0));
  const peers = useAppStore((s) => Object.keys(s.fleetPeers).length);
  const folder = useAppStore((s) => s.sessions.find((session) => session.id === s.activeSessionId)?.cwd || s.workingDir);

  return (
    <div role="status" aria-label={t('shell.status.label')} aria-atomic="true" data-testid="shell-statusbar" className="flex h-8 shrink-0 items-center gap-4 border-t border-border bg-background-secondary px-3 text-xs text-text-secondary">
      <span className="shrink-0 tabular-nums">{t('shell.status.tasks', { count: running })}</span>
      <span className="min-w-0 flex-1 truncate" title={folder ?? undefined}>{folder || t('shell.status.noFolder')}</span>
      <span className="flex shrink-0 items-center gap-1">
        {t('shell.status.budget')} <LiveBudgetMeter showUnavailable />
      </span>
      <span className="shrink-0 tabular-nums">{t('shell.status.peers', { count: peers })}</span>
    </div>
  );
}
