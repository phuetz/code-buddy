import type {
  MaisonDataStatus,
  MaisonDayContext,
  MaisonDayKind,
  MaisonMealPlan,
  MaisonMode,
  MaisonPresence,
  MaisonPresenceState,
  MaisonProvenance,
  MaisonProvenanceKind,
  MaisonSnapshot,
} from './maison-types.js';

export const DEFAULT_MAISON_MODES: readonly MaisonMode[] = [
  'normal',
  'free-day',
  'focus',
  'rest',
  'cooking',
  'guests',
  'away',
  'silent',
];

export type MaisonTone = 'accent' | 'success' | 'warning' | 'muted';

/**
 * Traducteur injecté (recette du 11/10, DEF-05 : la carte restait en français dans l'interface
 * anglaise). `fallback` est le texte français historique, rendu tel quel sans traducteur : les
 * clés `maison.*` existent en en/fr/zh et la carte passe le `t` d'i18next.
 */
export type MaisonTranslate = (key: string, fallback: string, params?: Record<string, string | number>) => string;

function interpolate(text: string, params?: Record<string, string | number>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match));
}

export const frenchMaisonText: MaisonTranslate = (_key, fallback, params) => interpolate(fallback, params);

/**
 * Adapte le `t` d'i18next au traducteur du modèle. Sans instance initialisée, react-i18next rend
 * le texte de repli sans l'interpoler : on complète donc les paramètres restants.
 */
export function maisonTranslateFrom(t: (key: string, options: Record<string, unknown>) => string): MaisonTranslate {
  return (key, fallback, params) => interpolate(t(key, { defaultValue: fallback, ...(params ?? {}) }), params);
}
export type MaisonFreshness = 'fresh' | 'recent' | 'stale' | 'unknown';

export interface MaisonContextPresentation {
  label: string;
  detail: string;
  tone: MaisonTone;
}

export interface MaisonMealPresentation {
  title: string;
  whenLabel: string;
  detail: string;
  originLabel: string;
  planned: boolean;
}

export interface MaisonModePresentation extends MaisonContextPresentation {
  mode: MaisonMode | 'unknown';
}

export interface MaisonCardModel {
  status: MaisonDataStatus;
  headline: string;
  summary: string;
  day: MaisonContextPresentation;
  presence: MaisonContextPresentation;
  mode: MaisonModePresentation;
  provenance: {
    sourceLabel: string;
    ageLabel: string;
    freshness: MaisonFreshness;
    combinedLabel: string;
  };
  meal: MaisonMealPresentation | null;
  actionsDisabled: boolean;
  stateMessage: string | null;
}

const DAY_PRESENTATION: Record<MaisonDayKind, MaisonContextPresentation> = {
  workday: {
    label: 'Journée de travail',
    detail: 'Le rythme habituel reste disponible.',
    tone: 'muted',
  },
  weekend: {
    label: 'Week-end',
    detail: 'Un rythme plus léger, sans urgence ajoutée.',
    tone: 'accent',
  },
  holiday: {
    label: 'Jour férié',
    detail: 'La maison privilégie le calme et le temps libre.',
    tone: 'accent',
  },
  unknown: {
    label: 'Jour à confirmer',
    detail: 'Aucun rythme n’est supposé sans source fiable.',
    tone: 'muted',
  },
};

const PRESENCE_PRESENTATION: Record<MaisonPresenceState, MaisonContextPresentation> = {
  present: {
    label: 'Présence confirmée',
    detail: 'Les interactions locales peuvent être proposées.',
    tone: 'success',
  },
  away: {
    label: 'Maison inoccupée',
    detail: 'Aucune prise de parole personnelle.',
    tone: 'muted',
  },
  unknown: {
    label: 'Présence inconnue',
    detail: 'Code Buddy reste discret par défaut.',
    tone: 'muted',
  },
};

/** Textes français de référence ; `maisonModePresentation` les traduit. */
export const MAISON_MODE_PRESENTATION: Record<MaisonMode, MaisonModePresentation> = {
  normal: {
    mode: 'normal',
    label: 'Normal',
    detail: 'Disponible, avec une proactivité mesurée.',
    tone: 'success',
  },
  'free-day': {
    mode: 'free-day',
    label: 'Journée libre',
    detail: 'Des idées douces, sans transformer la journée en tâches.',
    tone: 'accent',
  },
  focus: {
    mode: 'focus',
    label: 'Concentration',
    detail: 'Les interruptions non essentielles sont retenues.',
    tone: 'accent',
  },
  rest: {
    mode: 'rest',
    label: 'Repos',
    detail: 'Aucune suggestion spontanée pendant ce moment.',
    tone: 'accent',
  },
  cooking: {
    mode: 'cooking',
    label: 'Cuisine',
    detail: 'Étapes, minuteurs et réponses mains libres.',
    tone: 'success',
  },
  guests: {
    mode: 'guests',
    label: 'Invités',
    detail: 'Les souvenirs et notifications privés restent masqués.',
    tone: 'accent',
  },
  away: {
    mode: 'away',
    label: 'Absent',
    detail: 'La maison observe uniquement les routines autorisées.',
    tone: 'muted',
  },
  silent: {
    mode: 'silent',
    label: 'Silence',
    detail: 'Aucune initiative sonore jusqu’à réactivation.',
    tone: 'warning',
  },
};

const UNKNOWN_MODE: MaisonModePresentation = {
  mode: 'unknown',
  label: 'Mode inconnu',
  detail: 'Le contexte n’a pas encore été confirmé.',
  tone: 'muted',
};

const SOURCE_LABELS: Record<MaisonProvenanceKind, string> = {
  manual: 'Réglage manuel',
  calendar: 'Calendrier local',
  presence: 'Présence locale',
  companion: 'Companion local',
  sensor: 'Capteurs locaux',
  derived: 'Contexte déduit',
  unknown: 'Source inconnue',
};

const MEAL_ORIGIN_LABELS: Record<NonNullable<MaisonMealPlan['origin']>, string> = {
  manual: 'Choisi par toi',
  leftovers: 'Avec les restes',
  recipe: 'Idée recette',
  calendar: 'Prévu au calendrier',
  unknown: 'Origine à confirmer',
};

/** Détails de présence envoyés par le processus principal sous forme de code (traduisibles). */
const PRESENCE_DETAILS: Record<NonNullable<MaisonPresence['detailCode']>, string> = {
  'confirmed-masked': 'Présence locale confirmée · identité masquée',
  camera: 'Caméra locale',
  'camera-confidence': 'Caméra locale · confiance {{confidence}} %',
  unidentified: 'Une présence non identifiée est détectée · mode discret',
  'none-recent': 'Aucune présence récente confirmée',
};

function translatePresentation<T extends MaisonContextPresentation>(
  base: T,
  prefix: string,
  tr: MaisonTranslate,
): T {
  return { ...base, label: tr(`${prefix}.label`, base.label), detail: tr(`${prefix}.detail`, base.detail) };
}

/** Présentation d'un mode dans la langue du traducteur (menu « Changer »). */
export function maisonModePresentation(mode: MaisonMode, tr: MaisonTranslate = frenchMaisonText): MaisonModePresentation {
  return translatePresentation(MAISON_MODE_PRESENTATION[mode], `maison.mode.${mode}`, tr);
}

function normalizedStatus(
  snapshot: MaisonSnapshot | null | undefined,
  status: MaisonDataStatus | undefined,
): MaisonDataStatus {
  return status ?? (snapshot ? 'ready' : 'unknown');
}

function parseObservedAt(value: MaisonProvenance['observedAt']): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function describeFreshness(
  observedAt: MaisonProvenance['observedAt'],
  now: number,
  tr: MaisonTranslate = frenchMaisonText,
): { ageLabel: string; freshness: MaisonFreshness } {
  const observed = parseObservedAt(observedAt);
  if (observed === null || !Number.isFinite(now)) {
    return { ageLabel: tr('maison.freshness.unknown', 'heure inconnue'), freshness: 'unknown' };
  }

  const deltaMs = Math.max(0, now - observed);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) return { ageLabel: tr('maison.freshness.now', 'à l’instant'), freshness: 'fresh' };
  if (minutes < 60) {
    return {
      ageLabel: tr('maison.freshness.minutes', 'il y a {{count}} min', { count: minutes }),
      freshness: minutes <= 15 ? 'fresh' : 'recent',
    };
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return {
      ageLabel: tr('maison.freshness.hours', 'il y a {{count}} h', { count: hours }),
      freshness: hours <= 2 ? 'recent' : 'stale',
    };
  }
  const days = Math.floor(hours / 24);
  return { ageLabel: tr('maison.freshness.days', 'il y a {{count}} j', { count: days }), freshness: 'stale' };
}

function presentDay(day: MaisonDayContext | undefined, tr: MaisonTranslate): MaisonContextPresentation {
  const kind = day?.kind ?? 'unknown';
  const base = translatePresentation(DAY_PRESENTATION[kind], `maison.day.${kind}`, tr);
  if (day?.label?.trim()) return { ...base, label: day.label.trim() };
  if (kind === 'holiday' && day?.holidayName?.trim()) {
    return { ...base, label: tr('maison.day.holidayNamed', 'Férié · {{name}}', { name: day.holidayName.trim() }) };
  }
  return base;
}

function presentPresence(presence: MaisonPresence | undefined, tr: MaisonTranslate): MaisonContextPresentation {
  const state = presence?.state ?? 'unknown';
  const base = translatePresentation(PRESENCE_PRESENTATION[state], `maison.presence.${state}`, tr);
  const label = state === 'present' && presence?.displayName?.trim()
    ? tr('maison.presence.isHere', '{{name}} est là', { name: presence.displayName.trim() })
    : base.label;
  const coded = presence?.detailCode
    ? tr(`maison.presence.details.${presence.detailCode}`, PRESENCE_DETAILS[presence.detailCode], {
      confidence: Math.round((presence.confidence ?? 0) * 100),
    })
    : null;
  const detail = coded ?? presence?.detail?.trim();
  return {
    ...base,
    label,
    ...(detail ? { detail } : {}),
  };
}

function provenanceSource(provenance: MaisonProvenance | undefined, tr: MaisonTranslate): string {
  const source = provenance?.source?.trim() ?? '';
  switch (provenance?.basis) {
    case 'clock':
      return tr('maison.provenance.clock', 'Horloge locale · calendrier à confirmer');
    case 'calendar':
      return tr('maison.provenance.calendar', 'Calendrier officiel · {{source}}', { source });
    case 'calendar-presence':
      return tr('maison.provenance.calendarPresence', 'Calendrier officiel + présence locale · {{source}}', { source });
    default: {
      const kind = provenance?.kind ?? 'unknown';
      return provenance?.label?.trim() || tr(`maison.source.${kind}`, SOURCE_LABELS[kind]);
    }
  }
}

function presentProvenance(
  provenance: MaisonProvenance | undefined,
  now: number,
  tr: MaisonTranslate,
): MaisonCardModel['provenance'] {
  const sourceLabel = provenanceSource(provenance, tr);
  const { ageLabel, freshness } = describeFreshness(provenance?.observedAt, now, tr);
  return {
    sourceLabel,
    ageLabel,
    freshness,
    combinedLabel: `${sourceLabel} · ${ageLabel}`,
  };
}

/** Present structured main-process meal data in the current UI language. Legacy free text remains data. */
export function presentMaisonMeal(meal: MaisonMealPlan | null | undefined, tr: MaisonTranslate = frenchMaisonText): MaisonMealPresentation | null {
  if (!meal || (!meal.private && !meal.title.trim())) return null;
  const origin = meal.origin ?? 'unknown';
  const whenLabel = meal.slot && meal.localDate && meal.localTime
    ? `${tr(`maison.meal.slot.${meal.slot}`, { breakfast: 'Petit-déjeuner', lunch: 'Déjeuner', dinner: 'Dîner', snack: 'En-cas' }[meal.slot])} · ${meal.localDate} ${meal.localTime}`
    : meal.whenLabel?.trim();
  const detail = meal.detailCode === 'private'
    ? tr('maison.meal.privateDetail', 'Titre et horaire masqués pour protéger la vie privée.')
    : meal.detailCode === 'gap-forward'
      ? tr('maison.meal.gapForward', 'Heure ajustée au premier instant valide après le changement d’heure.')
      : meal.detailCode === 'local-plan'
        ? tr('maison.meal.localPlan', 'Plan local · {{zone}}', { zone: meal.timeZone ?? '' })
        : meal.detail?.trim();
  return {
    title: meal.private ? tr('maison.meal.privateTitle', 'Repas planifié') : meal.title.trim(),
    whenLabel: whenLabel || tr('maison.meal.defaultWhen', 'Prochain repas'),
    detail: detail || tr('maison.meal.defaultDetail', 'Une proposition pratique, à confirmer au moment de cuisiner.'),
    originLabel: tr(`maison.mealOrigin.${origin}`, MEAL_ORIGIN_LABELS[origin]),
    planned: meal.state === 'planned',
  };
}

const presentMeal = presentMaisonMeal;

const HEADLINES = {
  silent: {
    headline: 'La maison reste silencieuse',
    summary: 'Aucune initiative sonore. Les informations utiles peuvent attendre ici sans interrompre.',
  },
  cooking: {
    headline: 'La cuisine est prête à t’accompagner',
    summary: 'Étapes courtes, minuteurs nommés et réponses mains libres restent au premier plan.',
  },
  guests: {
    headline: 'La maison accueille sans dévoiler le privé',
    summary: 'Souvenirs, messages et projets personnels restent masqués tant que le mode invités est actif.',
  },
  rest: {
    headline: 'Un moment calme, sans sollicitation',
    summary: 'Code Buddy reste disponible si tu l’appelles et retient toutes les suggestions spontanées.',
  },
  focus: {
    headline: 'La maison protège ton attention',
    summary: 'Seules les demandes directes et les événements réellement importants passent au premier plan.',
  },
  away: {
    headline: 'La maison veille discrètement',
    summary: 'Aucune prise de parole personnelle tant que ta présence n’est pas confirmée.',
  },
  free: {
    headline: 'Le temps peut rester vraiment libre',
    summary: 'Une aide douce est disponible, sans transformer cette journée en liste de tâches.',
  },
  pending: {
    headline: 'Le contexte Maison se précise',
    summary: 'Code Buddy ne suppose ni ton rythme ni ta présence tant que les signaux ne sont pas confirmés.',
  },
  calm: {
    headline: 'Tout est calme à la maison',
    summary: 'Code Buddy reste disponible avec une proactivité mesurée et des actions toujours explicites.',
  },
} as const;

function headlineId(
  mode: MaisonMode | undefined,
  day: MaisonDayKind,
  presence: MaisonPresenceState,
): keyof typeof HEADLINES {
  if (mode === 'silent' || mode === 'cooking' || mode === 'guests' || mode === 'rest' || mode === 'focus') return mode;
  if (presence === 'away' || mode === 'away') return 'away';
  if (mode === 'free-day' || day === 'weekend' || day === 'holiday') return 'free';
  if (!mode) return 'pending';
  return 'calm';
}

function headlineFor(
  mode: MaisonMode | undefined,
  day: MaisonDayKind,
  presence: MaisonPresenceState,
  tr: MaisonTranslate,
): { headline: string; summary: string } {
  const id = headlineId(mode, day, presence);
  return {
    headline: tr(`maison.headline.${id}.title`, HEADLINES[id].headline),
    summary: tr(`maison.headline.${id}.summary`, HEADLINES[id].summary),
  };
}

function stateMessage(status: MaisonDataStatus, hasSnapshot: boolean, tr: MaisonTranslate): string | null {
  if (status === 'loading') {
    return hasSnapshot
      ? tr('maison.state.refreshing', 'Actualisation du contexte Maison…')
      : tr('maison.state.preparing', 'Préparation du contexte Maison…');
  }
  if (status === 'offline') {
    return hasSnapshot
      ? tr('maison.state.offlineKept', 'Maison est hors ligne : le dernier état connu reste visible, sans action possible.')
      : tr('maison.state.offlineEmpty', 'Maison est hors ligne et aucun état local n’est encore disponible.');
  }
  if (status === 'unknown') {
    return hasSnapshot
      ? tr('maison.state.unknownPartial', 'Certains signaux restent à confirmer avant toute initiative.')
      : tr('maison.state.unknownEmpty', 'Aucun contexte Maison n’est encore disponible. Code Buddy reste silencieux par défaut.');
  }
  return null;
}

export function buildMaisonCardModel(
  snapshot: MaisonSnapshot | null | undefined,
  status: MaisonDataStatus | undefined,
  now = Date.now(),
  tr: MaisonTranslate = frenchMaisonText,
): MaisonCardModel {
  const effectiveStatus = normalizedStatus(snapshot, status);
  const day = presentDay(snapshot?.day, tr);
  const presence = presentPresence(snapshot?.presence, tr);
  const mode = snapshot?.mode
    ? maisonModePresentation(snapshot.mode, tr)
    : translatePresentation(UNKNOWN_MODE, 'maison.mode.unknown', tr);
  const narrative = headlineFor(
    snapshot?.mode,
    snapshot?.day?.kind ?? 'unknown',
    snapshot?.presence?.state ?? 'unknown',
    tr,
  );

  return {
    status: effectiveStatus,
    ...narrative,
    day,
    presence,
    mode,
    provenance: presentProvenance(snapshot?.provenance, now, tr),
    meal: presentMeal(snapshot?.nextMeal, tr),
    actionsDisabled: effectiveStatus !== 'ready',
    stateMessage: stateMessage(effectiveStatus, Boolean(snapshot), tr),
  };
}
