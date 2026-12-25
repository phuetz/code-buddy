/**
 * Consignes fabriquées par App Studio et envoyées dans la conversation (boutons Verify, « Implémenter
 * le plan », corrections automatiques, suite du plan, correction depuis la console, génération) :
 * leur IDENTITÉ, indépendante de la langue.
 *
 * Le texte envoyé au modèle est stocké tel quel dans la session (persisté, rechargé) : c'est lui qui
 * porte l'identité, sous la forme d'une première ligne neutre `[App Studio · <action> <paramètre>]`.
 * Aucun champ supplémentaire ne traverse l'IPC (un champ inconnu sur un bloc `text` peut être refusé
 * par un fournisseur). La bulle du chat n'affiche jamais ce texte : elle écrit, au rendu et dans la
 * langue active, le libellé de l'action ; le texte envoyé reste consultable, replié, dans les détails.
 *
 * Les enveloppes d'itération (`build` / `discuss`) portent la demande TAPÉE par l'utilisateur après la
 * ligne-sentinelle `[App Studio · request]` : la bulle affiche cette demande, telle quelle.
 *
 * Les textes envoyés par les versions précédentes (consignes françaises, sans en-tête) sont reconnus
 * aussi : une session rechargée s'affiche comme une session neuve.
 */
import type { TFunction } from 'i18next';

export type ChatActionKey =
  | 'verifyWebTest'
  | 'planContinue'
  | 'implementPlan'
  | 'autoFix'
  | 'fixRequested'
  | 'consoleFix'
  | 'generation';

export type ChatAction =
  | { key: Exclude<ChatActionKey, 'autoFix' | 'consoleFix'> }
  /** `attempt` absent : texte d'une version précédente, sans numéro de tentative. */
  | { key: 'autoFix'; attempt?: number }
  | { key: 'consoleFix'; source: 'browser' | 'server' };

export type EnvelopeMode = 'build' | 'discuss';

const PREFIX = '[App Studio · ';
/** Ligne qui précède la demande de l'utilisateur dans une enveloppe (et dans l'invite de génération). */
export const REQUEST_SENTINEL = `${PREFIX}request]`;

/** Première ligne d'une consigne fabriquée : identité neutre, jamais traduite. */
export function actionHeader(action: ChatAction | { key: EnvelopeMode }): string {
  const param =
    action.key === 'autoFix' && 'attempt' in action && action.attempt !== undefined
      ? ` ${action.attempt}`
      : action.key === 'consoleFix' && 'source' in action
        ? ` ${action.source}`
        : '';
  return `${PREFIX}${action.key}${param}]`;
}

/** Ce que la bulle d'un message utilisateur doit montrer. */
export type UserTextView =
  /** Texte libre, tel quel. */
  | { kind: 'plain'; text: string }
  /** Demande tapée par l'utilisateur, extraite de son enveloppe d'itération. */
  | { kind: 'request'; mode: EnvelopeMode; request: string }
  /** Consigne fabriquée : libellé traduit au rendu + texte envoyé dans les détails (+ demande éventuelle). */
  | { kind: 'action'; action: ChatAction; request?: string; details: string };

const ACTION_KEYS: readonly ChatActionKey[] = [
  'verifyWebTest',
  'planContinue',
  'implementPlan',
  'autoFix',
  'fixRequested',
  'consoleFix',
  'generation',
];

const HEADER_RE = /^\[App Studio · ([A-Za-z]+)(?: ([A-Za-z0-9]+))?\]\r?\n/;

function requestAfterSentinel(text: string): string | undefined {
  const marker = `\n${REQUEST_SENTINEL}\n`;
  const at = text.indexOf(marker);
  return at < 0 ? undefined : text.slice(at + marker.length).trim();
}

function parseAction(key: string, param: string | undefined): ChatAction | null {
  if (!(ACTION_KEYS as readonly string[]).includes(key)) return null;
  if (key === 'autoFix') {
    const attempt = param !== undefined && /^\d+$/.test(param) ? Number(param) : undefined;
    return attempt !== undefined ? { key: 'autoFix', attempt } : { key: 'autoFix' };
  }
  if (key === 'consoleFix') return { key: 'consoleFix', source: param === 'server' ? 'server' : 'browser' };
  return { key } as ChatAction;
}

// --- Textes des versions précédentes (consignes françaises sans en-tête) -------------------------------

const LEGACY_ENVELOPE_RE = /^\[App Studio — (mode discussion|modification ciblée)\][\s\S]*?\nDemande :\n([\s\S]*)$/;
const LEGACY_IMPLEMENT = 'Implémente maintenant le plan que tu viens de proposer, étape par étape.';
const LEGACY_CONSOLE_BROWSER = 'Corrige les erreurs de la console du navigateur jointes ci-dessus (cause racine, modification ciblée).';
const LEGACY_CONSOLE_SERVER = 'Corrige les erreurs du serveur de dev jointes ci-dessus (cause racine, modification ciblée).';
const LEGACY_GENERATION_RE =
  /^Génère une application complète et fonctionnelle \([^)\n]*\) : ([\s\S]*?)\n\nCOMMENCE ta réponse par un plan/;
const LEGACY_PREFIXES: Array<[string, ChatAction]> = [
  ["Vérifie l'application web sur ", { key: 'verifyWebTest' }],
  ['Continue la construction : enchaine', { key: 'planContinue' }],
  ["The app failed to install, build, or start its dev server", { key: 'autoFix' }],
  ["L'application démarre mais son aperçu est cassé", { key: 'autoFix' }],
];

function legacyView(text: string): UserTextView | null {
  const envelope = LEGACY_ENVELOPE_RE.exec(text);
  if (envelope) {
    const request = (envelope[2] ?? '').trim();
    if (request === LEGACY_IMPLEMENT) return { kind: 'action', action: { key: 'implementPlan' }, details: text };
    if (request === LEGACY_CONSOLE_BROWSER) return { kind: 'action', action: { key: 'consoleFix', source: 'browser' }, details: text };
    if (request === LEGACY_CONSOLE_SERVER) return { kind: 'action', action: { key: 'consoleFix', source: 'server' }, details: text };
    return { kind: 'request', mode: envelope[1] === 'mode discussion' ? 'discuss' : 'build', request };
  }
  const generation = LEGACY_GENERATION_RE.exec(text);
  if (generation) return { kind: 'action', action: { key: 'generation' }, request: (generation[1] ?? '').trim(), details: text };
  for (const [prefix, action] of LEGACY_PREFIXES) {
    if (text.startsWith(prefix)) return { kind: 'action', action, details: text };
  }
  return null;
}

/** Reconnaît une consigne fabriquée ou une enveloppe d'itération ; sinon le texte reste tel quel. */
export function describeUserText(text: string): UserTextView {
  const header = HEADER_RE.exec(text);
  if (header) {
    const key = header[1] ?? '';
    if (key === 'build' || key === 'discuss') {
      return { kind: 'request', mode: key, request: requestAfterSentinel(text) ?? text.slice(header[0].length).trim() };
    }
    const action = parseAction(key, header[2]);
    if (action) {
      // Seule la génération porte une demande TAPÉE par l'utilisateur ; ailleurs (Implémenter le plan,
      // correction depuis la console) le texte après la sentinelle est lui aussi fabriqué : jamais affiché.
      const request = action.key === 'generation' ? requestAfterSentinel(text) : undefined;
      return { kind: 'action', action, ...(request ? { request } : {}), details: text };
    }
  }
  return legacyView(text) ?? { kind: 'plain', text };
}

/** Libellé de l'action, dans la langue active (clés statiques : le contrôle de parité des locales les voit). */
export function describeChatAction(action: ChatAction, t: TFunction): string {
  switch (action.key) {
    case 'verifyWebTest':
      return t('studioChat.action.verifyWebTest', 'Verify the app with web_test');
    case 'planContinue':
      return t('studioChat.action.planContinue', 'Continue building the plan');
    case 'implementPlan':
      return t('studioChat.action.implementPlan', 'Implement the proposed plan');
    case 'autoFix':
      return action.attempt !== undefined
        ? t('studioChat.action.autoFix', { attempt: action.attempt, defaultValue: 'Automatic fix, attempt {{attempt}}' })
        : t('studioChat.action.autoFixLegacy', 'Automatic fix');
    case 'fixRequested':
      return t('studioChat.action.fixRequested', 'Fix the broken preview');
    case 'consoleFix':
      return action.source === 'server'
        ? t('studioChat.action.consoleFixServer', 'Fix the dev server errors')
        : t('studioChat.action.consoleFixBrowser', 'Fix the browser console errors');
    case 'generation':
      return t('studioChat.action.generation', 'Generate the app');
  }
}
