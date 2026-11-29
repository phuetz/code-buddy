import { StopCircle, Wrench } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Pill } from '../ui/Pill.js';
import type { UiTone } from '../../utils/ui-tone.js';
import { buildFailureDetails, describeBuildFailure, describePreviewProblem, type BuildFailure, type PreviewProblemCase } from './build-errors.js';
import { TechnicalDetails } from './TechnicalDetails.js';

export type BuildPhase = 'idle' | 'scaffolding' | 'installing' | 'starting' | 'running' | 'error';

export interface BuildStatusStripProps {
  phase: BuildPhase;
  /** Temps écoulé depuis le début de la phase courante (pour `running` : depuis la mise en ligne). */
  elapsedMs: number;
  /** Cas d'erreur : phrase écrite au rendu ; le diagnostic d'origine va dans « Détails techniques ». */
  error?: BuildFailure | null;
  /** Extra status shown alongside the phase (e.g. auto-fix "Fixing… 2/3"), already in the active language. */
  note?: string | null;
  /** Diagnostic d'origine de la note (ex. refus du masquage des secrets), replié sous la note. */
  noteDetails?: string | null;
  /** Aperçu cassé détecté par la sonde, budget automatique épuisé : genres traduits au rendu + diagnostic. */
  problem?: PreviewProblemCase | null;
  /** « Corriger » : une tentative de correction à la demande (bolt.new « Attempt fix »). */
  onFix?: () => void;
  /** Arrête le serveur d'aperçu local — jamais l'agent (son arrêt est dans le champ de saisie). */
  onStop: () => void;
}

const PHASE_DEFAULTS: Record<BuildPhase, { label: string; message: string }> = {
  idle: { label: 'Ready', message: 'No active build.' },
  scaffolding: { label: 'Scaffold', message: 'Creating the project files.' },
  installing: { label: 'Install', message: 'Installing dependencies.' },
  starting: { label: 'Starting', message: 'Starting the local server.' },
  running: { label: 'Online', message: 'Local preview available.' },
  error: { label: 'Error', message: 'An error occurred.' },
};

function toneForPhase(phase: BuildPhase): UiTone {
  if (phase === 'running') return 'success';
  if (phase === 'error') return 'danger';
  if (phase === 'idle') return 'default';
  return 'info';
}

export function BuildStatusStrip({ phase, elapsedMs, error, note, noteDetails, problem, onFix, onStop }: BuildStatusStripProps) {
  const { t } = useTranslation();
  // Pendant `starting`, le processus n'a pas encore de PID : rien à arrêter avant la mise en ligne.
  const canStop = phase === 'running';
  const defaults = PHASE_DEFAULTS[phase];

  const seconds = Math.floor(Math.max(0, elapsedMs) / 1000);
  const minutes = Math.floor(seconds / 60);
  const duration =
    minutes === 0
      ? t('studio.build.durationSeconds', { seconds, defaultValue: '{{seconds}} s' })
      : t('studio.build.durationMinutes', {
          minutes,
          seconds: String(seconds % 60).padStart(2, '0'),
          defaultValue: '{{minutes}} min {{seconds}} s',
        });
  const elapsedText =
    phase === 'running'
      ? t('studio.build.onlineSince', { duration, defaultValue: 'Server online for {{duration}}' })
      : phase === 'idle' || phase === 'error'
        ? null
        : t('studio.build.inProgressSince', { duration, defaultValue: 'In progress for {{duration}}' });

  return (
    <section
      className="flex flex-wrap items-center gap-3 border-b border-border bg-background px-3 py-2"
      aria-label={t('studio.build.region', 'Build status')}
      data-testid="build-status-strip"
    >
      <div role="status" className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
        <Pill tone={toneForPhase(phase)}>{t(`studio.build.phase.${phase}`, defaults.label)}</Pill>
        {note ? (
          <span data-testid="build-note">
            <Pill tone="info">{note}</Pill>
          </span>
        ) : null}
        {note ? <TechnicalDetails raw={noteDetails} testId="build-note-details" className="text-[11px] text-muted-foreground" /> : null}
        <div className="min-w-0 flex-1 text-xs text-muted-foreground">
          <span data-testid="build-message">
            {phase === 'error' && error ? describeBuildFailure(error, t) : t(`studio.build.message.${phase}`, defaults.message)}
          </span>
          {phase === 'error' ? <TechnicalDetails raw={buildFailureDetails(error)} testId="build-error-details" /> : null}
        </div>
      </div>
      {elapsedText ? (
        <span className="text-xs font-medium text-foreground" data-testid="build-elapsed">
          {elapsedText}
        </span>
      ) : null}
      {problem ? (
        <span className="inline-flex items-center gap-2" data-testid="build-problem">
          <Pill tone="danger">{describePreviewProblem(problem, t)}</Pill>
          <TechnicalDetails raw={problem.raw} testId="build-problem-details" className="text-[11px] text-muted-foreground" />
          {onFix ? (
            <button
              type="button"
              onClick={onFix}
              data-testid="build-fix"
              title={t('studio.build.fixTitle', 'Send the detected error to the agent for another fix attempt')}
              className="inline-flex h-8 items-center gap-2 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground hover:bg-accent/90"
            >
              <Wrench className="h-4 w-4" aria-hidden="true" />
              {t('studio.build.fix', 'Fix')}
            </button>
          ) : null}
        </span>
      ) : null}
      <button
        type="button"
        onClick={onStop}
        disabled={!canStop}
        title={t('studio.build.stopServerTitle', 'Stops the local preview server. The agent is not stopped.')}
        data-testid="build-stop-server"
        className="inline-flex h-8 items-center gap-2 rounded-md border border-border px-3 text-xs text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
      >
        <StopCircle className="h-4 w-4" aria-hidden="true" />
        {t('studio.build.stopServer', 'Stop server')}
      </button>
    </section>
  );
}
