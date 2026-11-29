/**
 * Result › Files (plan Cowork 2.4, step E8): files the agent edited, wrote or read in THIS thread,
 * derived from its trace steps (`utils/file-activity.ts`). A click previews the file in this thread's
 * Result › Preview; produced files keep their explicit « Show in folder » action. A read is listed,
 * but it is not a production: it never unfolds the panel by itself.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FilePen, FilePlus, FileText, FolderOpen, type LucideIcon } from 'lucide-react';
import { useAppStore } from '../../store';
import type { TraceStep } from '../../types';
import { formatAppTime } from '../../utils/i18n-format';
import { deriveFileActivity, groupFileActivityByOp, type FileActivityOp } from '../../utils/file-activity';
import { resolveForPreview } from './result-model';

const EMPTY_STEPS: TraceStep[] = [];
const OP_ICONS: Record<FileActivityOp, LucideIcon> = { read: FileText, write: FilePlus, edit: FilePen };
const OP_ORDER: FileActivityOp[] = ['edit', 'write', 'read'];

export function ResultFiles({ sessionId, cwd }: { sessionId: string; cwd?: string }) {
  const { t } = useTranslation();
  const steps = useAppStore((s) => s.sessionStates[sessionId]?.traceSteps ?? EMPTY_STEPS);
  const patchResultPanel = useAppStore((s) => s.patchResultPanel);
  const entries = useMemo(() => deriveFileActivity(steps), [steps]);
  const groups = useMemo(() => groupFileActivityByOp(entries), [entries]);

  if (entries.length === 0) {
    return (
      <p className="m-3 rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground" data-testid="result-files-empty">
        {t('fileActivity.empty')}
      </p>
    );
  }

  return (
    <div data-testid="result-files">
      {OP_ORDER.map((op) => {
        const list = groups[op];
        if (list.length === 0) return null;
        const Icon = OP_ICONS[op];
        return (
          <section key={op} className="border-b border-border last:border-b-0" aria-label={t(`fileActivity.${op}`)}>
            <h3 className="sticky top-0 flex items-center gap-2 bg-surface px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              <Icon className="h-3 w-3" aria-hidden="true" />
              {t(`fileActivity.${op}`)}
              <span className="font-normal">{list.length}</span>
            </h3>
            <ul>
              {list.map((entry) => {
                const target = resolveForPreview(entry.path, cwd);
                return (
                  <li key={`${op}:${entry.path}`} className="flex items-center gap-1 px-2 hover:bg-surface-hover">
                    <button
                      type="button"
                      onClick={() => patchResultPanel(sessionId, { preview: { kind: 'file', path: target }, open: true, tab: 'preview' })}
                      title={t('result.files.openPreview', { path: entry.path })}
                      className="flex min-w-0 flex-1 items-start gap-2 px-1 py-2 text-left"
                      data-testid={`result-file-${entry.path}`}
                    >
                      <Icon className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-foreground">{entry.path}</span>
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {entry.tool}
                          {entry.count > 1 ? ` · ${t('fileActivity.times', { count: entry.count })}` : ''}
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">{formatAppTime(entry.at)}</span>
                    </button>
                    {op !== 'read' ? (
                      <button
                        type="button"
                        onClick={() => void window.electronAPI?.showItemInFolder?.(entry.path, cwd)}
                        title={t('result.files.showInFolder')}
                        aria-label={`${t('result.files.showInFolder')} — ${entry.path}`}
                        className="shrink-0 rounded p-1 text-muted-foreground hover:text-foreground"
                      >
                        <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
