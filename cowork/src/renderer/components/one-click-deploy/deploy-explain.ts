/**
 * Hébergeur — transforme ce que dit le moteur (anglais, technique) en phrases de l'interface.
 *
 * Le cas connu se lit sur la STRUCTURE du rapport — l'étape en échec (`tool`, `token`, `upload`…)
 * et la cible — jamais sur le texte anglais de `report.error`, qui peut changer sans que ce
 * fichier le sache. Le texte d'origine n'est pas perdu : le dialogue le garde tel quel dans le
 * bloc « Détails techniques ».
 */
import type { TFunction } from 'i18next';
import type { OneClickReport, OneClickStep, OneClickTarget } from '../../../../../src/deploy/one-click-types';

/** Nom de l'outil en ligne de commande de chaque cible : un identifiant, pas une phrase. */
const TOOL_NAME: Record<OneClickTarget, string> = {
  'cloudflare-pages': 'wrangler',
  netlify: 'netlify CLI',
};

const TARGET_NAME: Record<OneClickTarget, string> = {
  'cloudflare-pages': 'Cloudflare Pages',
  netlify: 'Netlify',
};

const STEP_IDS: ReadonlyArray<OneClickStep['id']> = ['config', 'tool', 'token', 'build', 'output', 'upload'];
const STEP_STATUSES: ReadonlyArray<OneClickStep['status']> = ['ok', 'planned', 'skipped', 'error'];

export function failedStep(report: OneClickReport): OneClickStep | undefined {
  return report.steps.find((step) => step.status === 'error');
}

/** Phrase d'interface pour un rapport en échec (`ok: false`). */
export function explainDeployFailure(report: OneClickReport, t: TFunction): string {
  const step = failedStep(report);
  switch (step?.id) {
    case 'tool':
      return t('studio.deployDialog.errors.toolMissing', {
        tool: report.target ? TOOL_NAME[report.target] : 'wrangler / netlify CLI',
        defaultValue:
          'The publishing tool ({{tool}}) is not installed in the project. Install it there, then try again — Code Buddy never downloads or installs it for you.',
      });
    case 'token':
      return t('studio.deployDialog.errors.tokenMissing', {
        target: report.target ? TARGET_NAME[report.target] : 'the host',
        defaultValue: 'No access token was found for {{target}}. Provide it in the environment, then try again.',
      });
    case 'upload': {
      // Le code de sortie est la seule donnée du message d'origine que la phrase reprend ; absent, on s'en passe.
      const code = /\(exit (-?\d+)\)/.exec(report.error ?? '')?.[1];
      return code
        ? t('studio.deployDialog.errors.uploadFailedCode', {
            code,
            defaultValue: 'The upload failed (exit code {{code}}). See the technical details.',
          })
        : t('studio.deployDialog.errors.uploadFailed', 'The upload failed. See the technical details.');
    }
    case 'config':
      return t(
        'studio.deployDialog.errors.configInvalid',
        'The publishing target is missing or invalid. Create or fix .codebuddy/deploy.json in the site folder, then try again. Nothing was sent.',
      );
    case 'build':
      return t('studio.deployDialog.errors.buildFailed', 'The site build failed. See the technical details.');
    case 'output':
      return t('studio.deployDialog.errors.outputInvalid', 'The output folder is missing or leaves the project. See the technical details.');
    default:
      return t('studio.deployDialog.errors.generic', 'Publishing did not complete. See the technical details.');
  }
}

export function stepName(id: string, t: TFunction): string {
  return (STEP_IDS as readonly string[]).includes(id) ? t(`studio.deployDialog.stepNames.${id}`, id) : id;
}

export function stepStatusLabel(status: string, t: TFunction): string {
  return (STEP_STATUSES as readonly string[]).includes(status) ? t(`studio.deployDialog.stepStatus.${status}`, status) : status;
}
