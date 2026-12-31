import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardCopy, Loader2 } from 'lucide-react';
import { useAppStore } from '../../store';
import { Tooltip } from '../Tooltip';
import { ClipboardSummaryPanel } from '../ClipboardSummaryPanel';

/**
 * Clipboard summariser button (Lisa-derived). Click opens the
 * ClipboardSummaryPanel overlay. Shows a small indicator dot when
 * auto-monitoring is on so the user knows the watcher is running.
 */
export function ClipboardSummaryLauncher({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const monitoringEnabled = useAppStore((s) => s.clipboardMonitoringEnabled);
  const summarising = useAppStore((s) => s.clipboardSummarising);

  // "Send as prompt" routes the summary into the system clipboard so
  // the user just pastes it into the composer. Avoids tight coupling
  // with ChatView's local prompt state.
  const handleSendToChat = (prompt: string) => {
    try {
      void navigator.clipboard.writeText(prompt);
    } catch {
      /* clipboard might be locked — silent fail */
    }
  };

  return (
    <>
      <Tooltip label={t('clipboardSummary.button', 'Clipboard summariser')} side="bottom" className="h-full">
        <button
          onClick={() => setOpen(true)}
          className={`relative flex items-center justify-center gap-2 rounded hover:bg-surface transition-colors ${compact ? 'w-10 h-full titlebar-no-drag' : 'px-3 py-2 text-sm text-text-secondary border border-border'}`}
          aria-label={t('clipboardSummary.button')}
          data-testid="clipboard-summary-button"
        >
          {summarising ? (
            <Loader2 className="w-4 h-4 text-text-secondary animate-spin" />
          ) : (
            <ClipboardCopy className="w-4 h-4 text-text-secondary" />
          )}
          {!compact && <span>{t('clipboardSummary.button')}</span>}
          {monitoringEnabled && !summarising && (
            <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-success animate-pulse" />
          )}
        </button>
      </Tooltip>
      <ClipboardSummaryPanel
        isOpen={open}
        onClose={() => setOpen(false)}
        onSendToChat={handleSendToChat}
      />
    </>
  );
}
