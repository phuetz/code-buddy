/**
 * Result › Preview (plan Cowork 2.4, step E8): the file, artifact or app preview of THIS thread.
 *
 * The target lives in the thread's Result state (`resultPanels[sessionId].preview`), not in the global
 * store slots: switching threads shows each thread's own preview, and a slow file read started for
 * one target is discarded by `FilePreviewPane` when the target changes.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AppWindow } from 'lucide-react';
import { useAppStore } from '../../store';
import { resultPanelOf } from '../../store/result-panel';
import { ArtifactPanel } from '../ArtifactPanel';
import { FilePreviewPane } from '../FilePreviewPane';

interface ResultPreviewProps {
  sessionId: string;
  appPreview: ReactNode;
  appAvailable: boolean;
}

export function ResultPreview({ sessionId, appPreview, appAvailable }: ResultPreviewProps) {
  const { t } = useTranslation();
  const preview = useAppStore((s) => resultPanelOf(s.resultPanels, sessionId).preview);
  const patchResultPanel = useAppStore((s) => s.patchResultPanel);
  const clear = () => patchResultPanel(sessionId, { preview: null });

  if (preview?.kind === 'file') {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="result-preview-file" data-path={preview.path}>
        <FilePreviewPane inline path={preview.path} onClose={clear} />
      </div>
    );
  }
  if (preview?.kind === 'artifact') {
    return (
      <div className="flex h-full min-h-0 flex-col" data-testid="result-preview-artifact">
        <ArtifactPanel inline artifact={preview.artifact} onClose={clear} />
      </div>
    );
  }
  if (preview?.kind === 'app' && appAvailable) {
    return (
      <div className="h-full min-h-0" data-testid="result-preview-app">
        {appPreview}
      </div>
    );
  }
  return (
    <div className="space-y-3 p-4 text-center" data-testid="result-preview-empty">
      <p className="text-xs text-muted-foreground">{t('result.preview.empty')}</p>
      {appAvailable ? (
        <button
          type="button"
          onClick={() => patchResultPanel(sessionId, { preview: { kind: 'app' } })}
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-foreground hover:bg-surface-hover"
          data-testid="result-preview-show-app"
        >
          <AppWindow className="h-3.5 w-3.5" aria-hidden="true" />
          {t('result.preview.showApp')}
        </button>
      ) : null}
    </div>
  );
}
