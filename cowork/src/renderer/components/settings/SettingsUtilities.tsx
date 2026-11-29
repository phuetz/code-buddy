import { useTranslation } from 'react-i18next';
import { RunnerBadge } from '../RunnerBadge';
import { ClipboardSummaryLauncher } from './ClipboardSummaryLauncher';
import { SettingsContentSection } from './shared';

export function SettingsUtilities() {
  const { t } = useTranslation();
  return (
    <SettingsContentSection title={t('shell.settings.utilities')}>
      <div className="flex items-center gap-3 p-4 rounded-lg border border-border bg-background">
        <span className="text-sm text-text-secondary">{t('shell.settings.engine')}</span>
        <div className="h-10"><RunnerBadge /></div>
        <ClipboardSummaryLauncher />
      </div>
    </SettingsContentSection>
  );
}
