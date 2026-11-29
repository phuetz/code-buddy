/**
 * Erreurs de la barre d'état d'App Studio (échec d'installation, de démarrage de l'aperçu…).
 *
 * Le hook retient un CAS, ses paramètres et le diagnostic d'origine (`raw`), jamais une phrase : la
 * phrase est écrite ici, au rendu, dans la langue active, et suit donc un changement de langue. Le
 * diagnostic d'origine (message d'un service, souvent en anglais) reste intact pour le bloc
 * « Détails techniques » ; il n'est jamais affiché dans le corps.
 */
import type { TFunction } from 'i18next';
import type { PreviewProblemKind } from './preview-health-model.js';

export type BuildFailure =
  /** Squelette demandé sans dossier cible. */
  | { kind: 'noTarget' }
  /** Démarrage demandé sans dossier de projet. */
  | { kind: 'noProject' }
  /** `npm install` s'est terminé avec un code non nul. */
  | { kind: 'installExit'; code: number | null }
  /** `npm install` n'a pas pu être lancé (le pont de commande a échoué). */
  | { kind: 'installFailed'; raw: string }
  | { kind: 'scaffoldFailed'; raw: string }
  | { kind: 'startFailed'; raw: string }
  | { kind: 'listFailed'; raw: string }
  | { kind: 'stopFailed'; raw: string }
  | { kind: 'commandFailed'; raw: string };

/** Phrase de l'erreur, dans la langue active. */
export function describeBuildFailure(failure: BuildFailure, t: TFunction): string {
  switch (failure.kind) {
    case 'noTarget':
      return t('studio.iterate.log.noTarget', 'No target directory for the scaffold.');
    case 'noProject':
      return t('studio.iterate.log.noProject', 'No project directory to start the server.');
    case 'installExit':
      return t('studio.iterate.log.installExit', { code: failure.code ?? 'null', defaultValue: 'npm install exited with code {{code}}' });
    case 'installFailed':
      return t('studio.build.failure.installFailed', 'Dependency installation failed.');
    case 'scaffoldFailed':
      return t('studio.build.failure.scaffoldFailed', 'The project could not be created.');
    case 'startFailed':
      return t('studio.build.failure.startFailed', 'The preview server could not start.');
    case 'listFailed':
      return t('studio.build.failure.listFailed', 'The project files could not be read.');
    case 'stopFailed':
      return t('studio.build.failure.stopFailed', 'The preview server could not be stopped.');
    case 'commandFailed':
      return t('studio.build.failure.commandFailed', 'The command could not be run.');
  }
}

/** Diagnostic d'origine, pour « Détails techniques » (null si le cas n'en a pas). */
export function buildFailureDetails(failure: BuildFailure | null | undefined): string | null {
  return failure && typeof failure === 'object' && 'raw' in failure && failure.raw ? failure.raw : null;
}

/**
 * Texte de l'échec pour le modèle (invite de correction automatique) : le diagnostic d'origine, ou une
 * forme technique fixe. Ce texte n'est pas de l'interface ; il ne dépend pas de la langue de l'écran.
 */
export function buildFailureDiagnostic(failure: BuildFailure): string {
  switch (failure.kind) {
    case 'noTarget':
      return 'no target directory for the scaffold';
    case 'noProject':
      return 'no project directory to start the server';
    case 'installExit':
      return `npm install exited with code ${failure.code ?? 'null'}`;
    default:
      return failure.raw;
  }
}

/**
 * Aperçu cassé détecté après une construction : les genres de problème (traduits au rendu) et le
 * diagnostic d'origine (sonde ou serveur) pour « Détails techniques ».
 */
export interface PreviewProblemCase {
  kinds: Array<PreviewProblemKind | 'start'>;
  raw: string;
}

/** Résumé du problème, dans la langue active (« erreur d'exécution, page vide »). */
export function describePreviewProblem(problem: PreviewProblemCase, t: TFunction): string {
  const labels: Record<PreviewProblemKind | 'start', string> = {
    build: t('studio.build.problemKind.build', 'build error'),
    runtime: t('studio.build.problemKind.runtime', 'runtime error'),
    overlay: t('studio.build.problemKind.overlay', 'error overlay'),
    blank: t('studio.build.problemKind.blank', 'blank page'),
    placeholder: t('studio.build.problemKind.placeholder', 'app not written yet'),
    navigation: t('studio.build.problemKind.navigation', 'page unreachable'),
    start: t('studio.build.problemKind.start', 'server did not start'),
  };
  const kinds = [...new Set(problem.kinds)].map((kind) => labels[kind]);
  return t('studio.build.problem', {
    problem: kinds.join(t('studio.build.problemKindSeparator', ', ')),
    defaultValue: 'Broken preview: {{problem}}',
  });
}
