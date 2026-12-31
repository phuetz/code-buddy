/**
 * SessionPruneDialog — bulk-archive old sessions (Hermes `sessions prune`
 * parity): filter by age and title, PREVIEW the matches with their age span,
 * then archive in one pass. Pinned/archived/active sessions never match.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatAppDate } from '../utils/i18n-format';
import { Archive, Loader2, Search, X } from 'lucide-react';

import { useAppStore } from '../store';

interface PreviewState {
  revision: number;
  matches: Array<{ id: string; title: string; updatedAt: number }>;
  ageSpan: { oldest: number; newest: number } | null;
}

export function SessionPruneDialog() {
  const show = useAppStore((s) => s.showSessionPrune);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  return show ? <PruneForm key={activeSessionId} activeSessionId={activeSessionId} /> : null;
}

function PruneForm({ activeSessionId }: { activeSessionId: string | null }) {
  const { t } = useTranslation();
  const setShow = useAppStore((s) => s.setShowSessionPrune);
  const sessions = useAppStore((s) => s.sessions);

  const [age, setAge] = useState('7');
  const olderThanDays = age.trim() ? Number(age) : NaN;
  const validAge = Number.isFinite(olderThanDays) && olderThanDays >= 0;
  const [titleMatch, setTitleMatch] = useState('');
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<number | null>(null);

  const [error, setError] = useState<'previewError' | 'archiveError' | null>(null);
  useEffect(() => { setPreview(null); }, [sessions]);

  const runPreview = async () => {
    if (!validAge) return;
    setBusy(true);
    setDone(null);
    setError(null);
    setPreview(null);
    try {
      const result = await window.electronAPI?.sessionPrune?.preview({
        olderThanDays, titleMatch: titleMatch || undefined, excludeId: activeSessionId ?? undefined,
      });
      if (!result || sessions !== useAppStore.getState().sessions) setError('previewError');
      else setPreview(result);
    } catch { setError('previewError'); }
    finally { setBusy(false); }
  };

  const applyPrune = async () => {
    if (!preview?.matches.length) return;
    setBusy(true);
    setPreview(null);
    setError(null);
    try {
      const result = await window.electronAPI?.sessionPrune?.apply(preview.revision);
      const archived = new Set(result?.archivedIds ?? []);
      // Main also emits session.update while the request is in flight.
      if (archived.size) useAppStore.setState(state => ({
        sessions: state.sessions.map(s => archived.has(s.id) ? { ...s, archived: true } : s),
      }));
      if (!result?.ok || result.archived !== preview.matches.length ||
        !preview.matches.every(s => archived.has(s.id))) setError('archiveError');
      else setDone(result.archived);
    } catch { setError('archiveError'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" data-testid="session-prune-dialog">
      <div className="w-full max-w-lg rounded-xl border border-border bg-surface p-4 shadow-xl">
        <div className="mb-3 flex items-center gap-2">
          <Archive className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-foreground">{t('prune.title')}</h2>
          <button type="button" onClick={() => setShow(false)} className="ml-auto rounded p-1 text-muted-foreground hover:text-foreground" aria-label={t('common.close')}>
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex items-end gap-3">
          <label className="flex-1 text-xs text-muted-foreground">
            {t('prune.age')}
            <input
              type="number"
              min={0}
              value={age}
              disabled={busy}
              aria-invalid={!validAge}
              onChange={(e) => {
                setAge(e.target.value);
                setPreview(null);
              }}
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground focus:border-accent focus:outline-none"
              data-testid="prune-days"
            />
          </label>
          <label className="flex-[2] text-xs text-muted-foreground">
            {t('prune.filter')}
            <input
              type="text"
              value={titleMatch}
              disabled={busy}
              onChange={(e) => {
                setTitleMatch(e.target.value);
                setPreview(null);
              }}
              placeholder={t('prune.placeholder')}
              className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground focus:border-accent focus:outline-none"
              data-testid="prune-match"
            />
          </label>
          <button
            type="button"
            onClick={runPreview}
            disabled={busy || !validAge}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border px-3 text-xs text-foreground hover:bg-background disabled:opacity-50"
            data-testid="prune-preview"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Search className="h-3.5 w-3.5" aria-hidden="true" />}
            {t('prune.preview')}
          </button>
        </div>

        <p className="mt-2 text-[11px] text-muted-foreground">
          {t('prune.hint')}
        </p>

        {preview ? (
          <div className="mt-3 rounded-lg border border-border bg-background p-3" data-testid="prune-result">
            {preview.matches.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('prune.empty')}</p>
            ) : (
              <>
                <p className="text-xs text-foreground">
                  {t('prune.matches', { count: preview.matches.length })}
                  {preview.ageSpan && t('prune.span', {
                    oldest: formatAppDate(preview.ageSpan.oldest), newest: formatAppDate(preview.ageSpan.newest),
                  })}
                </p>
                <ul className="mt-2 max-h-40 space-y-0.5 overflow-y-auto">
                  {preview.matches.map((m) => (
                    <li key={m.id} className="truncate text-xs text-muted-foreground">
                      {formatAppDate(m.updatedAt)} · {m.title || t('prune.untitled')}
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  onClick={applyPrune}
                  disabled={busy}
                  className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-background hover:bg-accent-hover disabled:opacity-50"
                  data-testid="prune-apply"
                >
                  <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                  {t('prune.apply', { count: preview.matches.length })}
                </button>
              </>
            )}
          </div>
        ) : null}

        {error && <p role="alert" className="mt-3 text-xs text-error">{t(`prune.${error}`)}</p>}
        {done !== null ? (
          <p className="mt-3 text-xs text-success" data-testid="prune-done">
            {t('prune.done', { count: done })}
          </p>
        ) : null}
      </div>
    </div>
  );
}
