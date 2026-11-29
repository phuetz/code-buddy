/**
 * Consignes envoyées par les boutons et automatismes d'App Studio, dans la langue de l'interface.
 * Chacune commence par son en-tête neutre (voir chat-actions.ts) : la bulle du chat affiche le libellé
 * traduit de l'action, jamais ce texte (consultable, replié, dans les détails).
 */
import { actionHeader, type ChatAction } from './chat-actions.js';
import { bodyLang, replyLanguageLine, type PromptLang } from './prompt-lang.js';

const COPY = {
  fr: {
    verify: (url: string) =>
      `Vérifie l'application web sur ${url} avec l'outil \`web_test\` : lance web_test avec cette URL, ` +
      `confirme qu'il n'y a aucune erreur console ni erreur de page et que l'interface principale s'affiche, ` +
      `puis résume le rapport (PASSED/FAILED + points clés). Corrige si tu détectes une erreur. ` +
      `Si \`web_test\` n'apparaît pas dans tes outils, appelle d'abord \`tool_search\` avec "web_test" pour le charger — ` +
      `n'écris PAS ton propre script navigateur (le rapport web_test alimente la carte de vérification de l'interface).`,
    planContinue:
      "Continue la construction : enchaîne l'étape suivante du plan et ne t'arrête pas tant que toutes les étapes ne sont pas faites. Ne demande pas de confirmation.",
    implementPlan: 'Implémente maintenant le plan que tu viens de proposer, étape par étape.',
    consoleFixBrowser:
      'Corrige les erreurs de la console du navigateur jointes ci-dessus (cause racine, modification ciblée).',
    consoleFixServer: 'Corrige les erreurs du serveur de dev jointes ci-dessus (cause racine, modification ciblée).',
  },
  en: {
    verify: (url: string) =>
      `Verify the web app at ${url} with the \`web_test\` tool: run web_test with this URL, ` +
      `confirm there is no console error and no page error and that the main interface renders, ` +
      `then summarize the report (PASSED/FAILED + key points). Fix anything wrong you detect. ` +
      `If \`web_test\` is not among your tools, first call \`tool_search\` with "web_test" to load it — ` +
      `do NOT write your own browser script (the web_test report feeds the interface's verification card).`,
    planContinue:
      'Keep building: move on to the next step of the plan and do not stop until every step is done. Do not ask for confirmation.',
    implementPlan: 'Now implement the plan you just proposed, step by step.',
    consoleFixBrowser: 'Fix the browser console errors attached above (root cause, targeted edit).',
    consoleFixServer: 'Fix the dev server errors attached above (root cause, targeted edit).',
  },
} as const;

/** En-tête + ligne de langue de réponse (chinois) + corps. */
export function withActionHeader(action: ChatAction, body: string, lang: PromptLang): string {
  return [actionHeader(action), replyLanguageLine(lang), body].filter((line): line is string => Boolean(line)).join('\n');
}

/** Bouton « Verify » : web_test sur l'aperçu. */
export function verifyPrompt(url: string, lang: PromptLang): string {
  return withActionHeader({ key: 'verifyWebTest' }, COPY[bodyLang(lang)].verify(url), lang);
}

/** Suite automatique du plan de développement. */
export function planContinuePrompt(lang: PromptLang): string {
  return withActionHeader({ key: 'planContinue' }, COPY[bodyLang(lang)].planContinue, lang);
}

/** Demande (fabriquée) de « Implémenter le plan » : enveloppée ensuite par buildIterationPrompt. */
export function implementPlanRequest(lang: PromptLang): string {
  return COPY[bodyLang(lang)].implementPlan;
}

/** Demande (fabriquée) de correction depuis la console : enveloppée ensuite par buildIterationPrompt. */
export function consoleFixRequest(source: 'browser' | 'server', lang: PromptLang): string {
  const copy = COPY[bodyLang(lang)];
  return source === 'server' ? copy.consoleFixServer : copy.consoleFixBrowser;
}
