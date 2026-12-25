/**
 * Noms des versions d'App Studio — enregistrés dans l'historique git du projet (message de commit),
 * donc écrits UNE fois, alors que l'écran peut être lu dans n'importe quelle langue.
 *
 * Les versions prises automatiquement portent un identifiant neutre (`auto/…`), jamais une phrase
 * dans la langue de l'instant : l'écran traduit au rendu. Les versions enregistrées par les builds
 * précédents (phrases françaises : « Tour : … », « Modifications manuelles »…) sont reconnues aussi.
 * Tout le reste (nom donné par l'utilisateur, demande tapée par l'utilisateur) reste tel quel.
 *
 * Le processus principal (`studio-versions-service.ts`) écrit `auto/before-restore` et
 * `auto/restore/<id>` : ces deux littéraux sont verrouillés par un test.
 */
import type { TFunction } from 'i18next';
import i18n from 'i18next';

export const VERSION_MANUAL = 'auto/manual';
export const VERSION_BASELINE = 'auto/baseline';
export const VERSION_BEFORE_RESTORE = 'auto/before-restore';
export const VERSION_RESTORE_PREFIX = 'auto/restore/';
const TURN_PREFIX = 'auto/turn';

/** Libellés de tour fixes : la clé sert d'identifiant, le texte vient de `studio.turnLabels.<clé>`. */
export const TURN_LABEL_KEYS = ['consoleFix', 'planContinue', 'autoFix', 'fixRequested', 'generation', 'verifyWebTest', 'implementPlan'] as const;
export type TurnLabelKey = (typeof TURN_LABEL_KEYS)[number];

export interface TurnLabel {
  /** Libellé fixe, traduit à l'affichage. */
  key?: TurnLabelKey;
  /** Paramètre numérique du libellé fixe (`autoFix` : numéro de la tentative). */
  attempt?: number;
  /** Texte libre (la demande de l'utilisateur, déjà expurgée des secrets). */
  text?: string;
}

/** Nom persisté d'une version « tour ». */
export function encodeTurnVersion(turn: TurnLabel): string {
  if (turn.key) return `${TURN_PREFIX}/${turn.key}${turn.attempt !== undefined ? `/${turn.attempt}` : ''}`;
  const text = (turn.text ?? '').trim();
  return text ? `${TURN_PREFIX}: ${text}` : TURN_PREFIX;
}

type Parsed =
  | { kind: 'manual' | 'baseline' | 'beforeRestore' }
  | { kind: 'restore'; id: string }
  | { kind: 'turn'; turn: TurnLabel }
  | { kind: 'plain'; text: string };

const isTurnKey = (value: string): value is TurnLabelKey => (TURN_LABEL_KEYS as readonly string[]).includes(value);

/** Retrouve la clé d'un libellé de tour écrit en toutes lettres par un build précédent (dans n'importe quelle langue). */
function legacyTurnKey(text: string): TurnLabel | null {
  for (const key of TURN_LABEL_KEYS) {
    for (const lng of ['en', 'fr', 'zh']) {
      const template = i18n.getResource(lng, 'translation', `studio.turnLabels.${key}`);
      if (typeof template !== 'string') continue;
      const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('\\{\\{attempt\\}\\}', '(\\d+)');
      const match = new RegExp(`^${escaped}$`).exec(text);
      if (match) return match[1] !== undefined ? { key, attempt: Number(match[1]) } : { key };
    }
  }
  return null;
}

export function parseVersionLabel(raw: string): Parsed {
  if (raw === VERSION_MANUAL || raw === 'Modifications manuelles') return { kind: 'manual' };
  if (raw === VERSION_BASELINE || raw === 'État de départ') return { kind: 'baseline' };
  if (raw === VERSION_BEFORE_RESTORE || raw === 'Avant restauration') return { kind: 'beforeRestore' };
  if (raw.startsWith(VERSION_RESTORE_PREFIX)) return { kind: 'restore', id: raw.slice(VERSION_RESTORE_PREFIX.length) };
  const legacyRestore = /^Restauration de ([0-9a-f]{7})$/i.exec(raw);
  if (legacyRestore) return { kind: 'restore', id: legacyRestore[1]! };
  if (raw === TURN_PREFIX) return { kind: 'turn', turn: {} };
  if (raw.startsWith(`${TURN_PREFIX}: `)) return { kind: 'turn', turn: { text: raw.slice(TURN_PREFIX.length + 2) } };
  if (raw.startsWith(`${TURN_PREFIX}/`)) {
    const [key, attempt] = raw.slice(TURN_PREFIX.length + 1).split('/');
    if (key && isTurnKey(key)) return { kind: 'turn', turn: attempt !== undefined && /^\d+$/.test(attempt) ? { key, attempt: Number(attempt) } : { key } };
  }
  if (raw.startsWith('Tour : ')) {
    const text = raw.slice('Tour : '.length);
    return { kind: 'turn', turn: legacyTurnKey(text) ?? { text } };
  }
  return { kind: 'plain', text: raw };
}

/** Nom lisible d'une version, dans la langue active. Un nom que l'utilisateur a choisi est rendu tel quel. */
export function describeVersionLabel(raw: string, t: TFunction): string {
  const parsed = parseVersionLabel(raw);
  switch (parsed.kind) {
    case 'manual':
      return t('studio.versions.auto.manual', 'Manual changes');
    case 'baseline':
      return t('studio.versions.auto.baseline', 'Starting state');
    case 'beforeRestore':
      return t('studio.versions.auto.beforeRestore', 'Before restore');
    case 'restore':
      return t('studio.versions.auto.restore', { id: parsed.id, defaultValue: 'Restore of {{id}}' });
    case 'turn': {
      const { key, attempt, text } = parsed.turn;
      if (key) {
        const label = t(`studio.turnLabels.${key}`, { attempt, defaultValue: key });
        return t('studio.versions.auto.turn', { label, defaultValue: 'Turn: {{label}}' });
      }
      return text
        ? t('studio.versions.auto.turn', { label: text, defaultValue: 'Turn: {{label}}' })
        : t('studio.versions.auto.turnBare', 'Turn');
    }
    default:
      return parsed.text;
  }
}
