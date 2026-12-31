/**
 * Cowork « Hébergeur » — simulation by default, live upload only on explicit confirm.
 * Deux étapes visibles dans le corps : 1. essai (simulation), 2. envoi réel.
 */
import { useMemo, useCallback, useEffect, useState } from 'react';
import { Loader2, Rocket, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { OneClickReport } from '../../../../../src/deploy/one-click-types';
import { explainDeployFailure, stepName, stepStatusLabel } from './deploy-explain';

/**
 * Ce que l'écran retient d'un échec : un CAS (et, pour une exception, son message brut), jamais
 * une phrase déjà traduite. La phrase est calculée au rendu, dans la langue active : si l'utilisateur
 * change de langue pendant que la modale est ouverte, elle suit. Le brut ne s'affiche que dans le
 * bloc « Détails techniques ».
 */
type DeployProblem =
  | { kind: 'noProject' }
  | { kind: 'bridgeUnavailable' }
  /** Le moteur a répondu `ok: false` : la phrase se lit sur l'étape en échec du rapport affiché. */
  | { kind: 'report' }
  | { kind: 'unexpected'; raw: string };

/** Le pont de déploiement est absent : cas connu, pas une exception inattendue. */
class BridgeUnavailableError extends Error {}

export interface OneClickDeployDialogProps {
  isOpen: boolean;
  onClose: () => void;
  projectRoot?: string | null;
  run?: (input: { projectRoot: string; apply?: boolean; dryRun?: boolean }) => Promise<OneClickReport>;
  resolveRoot?: () => Promise<string | null>;
}

export function OneClickDeployDialog({
  isOpen,
  onClose,
  projectRoot,
  run,
  resolveRoot,
}: OneClickDeployDialogProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<OneClickReport | null>(null);
  const [error, setError] = useState<DeployProblem | null>(null);
  const [root, setRoot] = useState<string | null>(projectRoot ?? null);

  /*
   * Mémorisé : recréée à chaque rendu, cette fonction changeait l'identité des
   * dépendances de runPlan et faisait passer React Hook pour incomplet. Ce
   * n'est pas qu'un avertissement de style — un appel en vol pourrait viser une
   * version périmée du pont.
   */
  const invoke = useMemo(
    () =>
      run ??
      ((input: { projectRoot: string; apply?: boolean; dryRun?: boolean }) => {
        const fn = window.electronAPI?.oneClickDeploy?.run;
        if (!fn) return Promise.reject(new BridgeUnavailableError('Deployment bridge unavailable.'));
        return fn(input);
      }),
    [run],
  );

  const runPlan = useCallback(
    async (apply: boolean) => {
      const dir =
        projectRoot ||
        root ||
        (resolveRoot ? await resolveRoot() : (await window.electronAPI?.project?.getActive())?.workspacePath) ||
        null;
      if (!dir) {
        setError({ kind: 'noProject' });
        return;
      }
      setRoot(dir);
      if (!invoke) {
        setError({ kind: 'bridgeUnavailable' });
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const next = await invoke({ projectRoot: dir, apply, dryRun: !apply });
        setReport(next);
        if (!next.ok) setError({ kind: 'report' });
      } catch (err) {
        // Pont absent : cas connu. Toute autre exception (message libre, souvent en anglais) :
        // phrase générique dans le corps, message d'origine dans les détails techniques.
        setError(err instanceof BridgeUnavailableError ? { kind: 'bridgeUnavailable' } : { kind: 'unexpected', raw: err instanceof Error ? err.message : String(err) });
      } finally {
        setBusy(false);
      }
    },
    [invoke, projectRoot, resolveRoot, root],
  );

  useEffect(() => {
    if (!isOpen) return;
    setReport(null);
    setError(null);
    void runPlan(false);
  }, [isOpen, projectRoot]); // eslint-disable-line react-hooks/exhaustive-deps -- open/root only

  if (!isOpen) return null;

  // Le texte d'origine du moteur (erreur, détail et commande de chaque étape, résumé du retour
  // arrière, journal) n'est volontairement pas traduit : on le garde intact, replié.
  const technicalLines: string[] = [];
  if (error?.kind === 'unexpected') technicalLines.push(error.raw);
  if (report?.error) technicalLines.push(report.error);
  for (const step of report?.steps ?? []) {
    technicalLines.push(`${step.status} ${step.id}: ${step.detail}`);
    if (step.command) technicalLines.push(`  $ ${step.command}`);
  }
  if (report?.rollback.summary) technicalLines.push(report.rollback.summary);
  if (report?.log) technicalLines.push(report.log);
  const technicalDetails =
    technicalLines.length > 0 ? (
      <details className="mt-3 rounded border border-border bg-background" data-testid="one-click-deploy-technical-details">
        <summary className="cursor-pointer px-2 py-1.5 text-xs font-medium text-muted-foreground">
          {t('studio.deployDialog.technicalDetails', 'Technical details')}
        </summary>
        <div className="border-t border-border px-2 py-1.5">
          <p className="mb-1 text-[11px] text-muted-foreground">
            {t('studio.deployDialog.technicalHint', 'Original text from the publishing engine, kept untranslated.')}
          </p>
          <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[11px]">{technicalLines.join('\n')}</pre>
        </div>
      </details>
    ) : null;

  const errorMessage = !error
    ? null
    : error.kind === 'noProject'
      ? t('studio.deployDialog.noProject', 'No project is open. Configure .codebuddy/deploy.json in the site folder.')
      : error.kind === 'bridgeUnavailable'
        ? t('studio.deployDialog.bridgeUnavailable', 'Deployment bridge unavailable.')
        : error.kind === 'report' && report
          ? explainDeployFailure(report, t)
          : t('studio.deployDialog.errors.unexpected', 'Publishing could not be run. See the technical details.');

  // Étape 1 : l'essai (simulation) ; étape 2 : l'envoi réel, une fois l'essai réussi et confirmé.
  const sent = Boolean(report && !report.dryRun);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      data-testid="one-click-deploy-dialog"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="one-click-deploy-title"
        className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-lg border border-border bg-surface shadow-lg"
      >
        <header className="flex items-center justify-between border-b border-border px-4 py-3">
          <h2 id="one-click-deploy-title" className="flex items-center gap-2 text-sm font-semibold">
            <Rocket className="h-4 w-4" aria-hidden="true" />
            {t('studio.deployDialog.title', 'Publish to a host')}
          </h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-muted-foreground hover:text-foreground" aria-label={t('studio.deployDialog.close', 'Close')}>
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-4 py-3 text-sm" data-testid="one-click-deploy-body">
          <p className="mb-1 text-xs font-medium text-foreground">{sent ? t('studio.deployDialog.step2', 'Step 2 of 2 · Real upload') : t('studio.deployDialog.step1', 'Step 1 of 2 · Trial run')}</p>
          <p className="mb-3 text-xs text-muted-foreground">
            {t('studio.deployDialog.simulation', {
              file: '.codebuddy/deploy.json',
              defaultValue: 'Simulation by default: nothing is sent. Target read from {{file}} (cloudflare-pages or netlify).',
            })}
          </p>
          {busy ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('studio.deployDialog.preparing', 'Preparing the plan…')}
            </div>
          ) : null}
          {error ? (
            <p className="mb-2 text-destructive" data-testid="one-click-deploy-error">
              {errorMessage}
            </p>
          ) : null}
          {report ? (
            <div data-testid="one-click-deploy-report" className="space-y-2">
              <p>
                {t('studio.deployDialog.mode', 'Mode:')}{' '}
                <strong>{report.dryRun ? t('studio.deployDialog.modeSimulation', 'simulation') : t('studio.deployDialog.modeSend', 'upload')}</strong>
                {report.target ? ` · ${report.target}` : ''} · {report.durationMs} ms
              </p>
              <ol className="list-decimal space-y-1 pl-5 text-xs">
                {report.steps.map((step) => (
                  <li key={step.id}>
                    <span className="font-mono">{stepStatusLabel(step.status, t)}</span> {stepName(step.id, t)}
                  </li>
                ))}
              </ol>
              {report.url ? (
                <p>
                  {t('studio.deployDialog.url', 'URL:')}{' '}
                  <a href={report.url} className="text-primary underline" onClick={(e) => { e.preventDefault(); void window.electronAPI?.openExternal?.(report.url ?? ''); }}>
                    {report.url}
                  </a>
                </p>
              ) : null}
              {report.deployId ? <p>{t('studio.deployDialog.deployId', 'Identifier:')} {report.deployId}</p> : null}
              <div>
                <div className="font-medium">{t('studio.deployDialog.rollback', 'Rollback')}</div>
                <p className="text-xs text-muted-foreground">
                  {report.rollback.supported
                    ? t('studio.deployDialog.rollbackAvailable', 'You can go back to a previous version of the site with the commands below.')
                    : t('studio.deployDialog.rollbackUnavailable', 'No rollback is available until a publishing target is configured.')}
                </p>
                {report.rollback.commands.length > 0 ? (
                  <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-background p-2 font-mono text-[11px]">
                    {report.rollback.commands.join('\n')}
                  </pre>
                ) : null}
              </div>
              {technicalDetails}
            </div>
          ) : (
            technicalDetails
          )}
        </div>
        <footer className="flex justify-end gap-2 border-t border-border px-4 py-3">
          <button type="button" onClick={onClose} className="rounded-md border border-border px-3 py-1.5 text-xs">
            {t('studio.deployDialog.close', 'Close')}
          </button>
          <button
            type="button"
            data-testid="one-click-deploy-apply"
            disabled={busy || !report?.ok || !report.dryRun}
            onClick={() => void runPlan(true)}
            className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('studio.deployDialog.apply', 'Upload for real')}
          </button>
        </footer>
      </section>
    </div>
  );
}

export default OneClickDeployDialog;
