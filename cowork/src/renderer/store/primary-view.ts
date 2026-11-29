/**
 * Navigation du shell : cinq destinations, et les quatorze anciennes valeurs de `PrimaryView`
 * acceptées une version encore, redirigées vers la bonne destination (plan Cowork 2.4, étape E7).
 *
 * Module pur, sans React ni store : il se teste dans l'environnement node et sert à la fois au
 * setter du store, à la relecture de l'état persisté et au rendu défensif du shell.
 *
 * E8 : Activité et Fichiers ne sont plus des sections de Fils. Leur ancienne valeur (vue ou section,
 * y compris persistée) atterrit sur la conversation du fil avec le panneau Résultat ouvert sur l'onglet
 * correspondant (Journal, Fichiers).
 */

import { LEGACY_RESULT_SECTIONS, type ResultTab } from './result-panel';

export const PRIMARY_VIEWS = ['home', 'threads', 'studio', 'atelier', 'fleet'] as const;
export type PrimaryView = (typeof PRIMARY_VIEWS)[number];

/** Les quatorze valeurs d'avant E7. Elles restent acceptées par `setPrimaryView` une version. */
export const LEGACY_PRIMARY_VIEWS = [
  'chat',
  'plan',
  'activity',
  'workspace',
  'advanced',
  'studio',
  'creations',
  'library',
  'videostudio',
  'assistant',
  'meeting',
  'capabilities',
  'os',
  'labs',
] as const;
export type LegacyPrimaryView = (typeof LEGACY_PRIMARY_VIEWS)[number];

/**
 * Sous-vues d'une destination. Elles gardent joignables les écrans qui n'ont plus d'entrée au rail
 * (Plan, Bibliothèque, Video Studio, Réunion) jusqu'à l'étape E11 qui fond les trois derniers dans
 * l'Atelier. `activity` et `workspace` restent dans le type : ce sont d'anciennes valeurs de section,
 * redirigées vers le panneau Résultat (E8).
 */
export type PrimarySection =
  | 'chat'
  | 'plan'
  | 'activity'
  | 'workspace'
  | 'creations'
  | 'library'
  | 'videostudio'
  | 'meeting'
  | 'mission'
  | 'labs'
  | 'advanced';

export const VIEW_SECTIONS: Record<PrimaryView, readonly PrimarySection[]> = {
  home: [],
  threads: ['chat', 'plan'],
  studio: [],
  atelier: ['creations', 'library', 'videostudio', 'meeting'],
  fleet: ['mission', 'labs', 'advanced'],
};

/** Sections réservées au mode développeur (étape E13 en fera un interrupteur de Réglages). */
export const DEVELOPER_SECTIONS: readonly PrimarySection[] = ['labs', 'advanced'];

export function defaultSection(view: PrimaryView): PrimarySection | null {
  return VIEW_SECTIONS[view][0] ?? null;
}

/** Résultat d'une redirection. `view: null` = ne pas quitter la destination courante. */
export interface ViewTarget {
  view: PrimaryView | null;
  section: PrimarySection | null;
  /** Ouvre Réglages sur cet onglet (anciennes vues `assistant` et `capabilities`). */
  settingsTab?: string;
  /** Active le mode développeur (anciennes vues `labs` et `advanced`). */
  developer?: boolean;
  /** Ouvre le panneau Résultat du fil sur cet onglet (anciennes valeurs `activity` et `workspace`, E8). */
  resultTab?: ResultTab;
}

export interface ResolveContext {
  /** Une session est ouverte : `chat` devient alors le fil, sinon l'accueil. */
  hasSession: boolean;
}

const LEGACY_TARGETS: Record<Exclude<LegacyPrimaryView, 'chat' | 'studio'>, ViewTarget> = {
  plan: { view: 'threads', section: 'plan' },
  activity: { view: 'threads', section: 'chat', resultTab: LEGACY_RESULT_SECTIONS.activity },
  workspace: { view: 'threads', section: 'chat', resultTab: LEGACY_RESULT_SECTIONS.workspace },
  creations: { view: 'atelier', section: 'creations' },
  library: { view: 'atelier', section: 'library' },
  videostudio: { view: 'atelier', section: 'videostudio' },
  // Décision E7 : la réunion produit des notes, elle rejoint l'Atelier (provisoire, à confirmer).
  meeting: { view: 'atelier', section: 'meeting' },
  os: { view: 'fleet', section: 'mission' },
  // Deux onglets de Réglages les hébergent (E7) ; E12 les range dans la page unique.
  assistant: { view: null, section: null, settingsTab: 'assistant' },
  capabilities: { view: null, section: null, settingsTab: 'capabilities' },
  // Mode développeur : Labs et Avancé vivent sous Flotte, visibles seulement avec l'interrupteur.
  labs: { view: 'fleet', section: 'labs', developer: true },
  advanced: { view: 'fleet', section: 'advanced', developer: true },
};

export function isPrimaryView(value: unknown): value is PrimaryView {
  return typeof value === 'string' && (PRIMARY_VIEWS as readonly string[]).includes(value);
}

export function isLegacyPrimaryView(value: unknown): value is LegacyPrimaryView {
  return typeof value === 'string' && (LEGACY_PRIMARY_VIEWS as readonly string[]).includes(value);
}

/** Ancienne section de Fils repliée dans le panneau Résultat (E8), ou null. */
function legacyResultSection(view: PrimaryView, section: unknown): ResultTab | null {
  if (view !== 'threads' || (section !== 'activity' && section !== 'workspace')) return null;
  return LEGACY_RESULT_SECTIONS[section];
}

export function isPrimarySection(value: unknown): value is PrimarySection {
  return typeof value === 'string' && Object.values(VIEW_SECTIONS).some((list) => (list as readonly string[]).includes(value));
}

/** Une section demandée n'est gardée que si elle appartient à la destination ; sinon la première. */
export function sectionFor(view: PrimaryView, requested: unknown): PrimarySection | null {
  if (isPrimarySection(requested) && VIEW_SECTIONS[view].includes(requested)) return requested;
  return defaultSection(view);
}

/**
 * Traduit n'importe quelle valeur de vue (nouvelle, ancienne, ou inconnue) en destination.
 * `null` pour une valeur inconnue : l'appelant ne change rien.
 */
export function resolvePrimaryView(
  value: unknown,
  ctx: ResolveContext,
  requestedSection?: unknown,
): ViewTarget | null {
  if (isPrimaryView(value)) {
    const resultTab = legacyResultSection(value, requestedSection);
    if (resultTab) return { view: value, section: 'chat', resultTab };
    return { view: value, section: sectionFor(value, requestedSection) };
  }
  // `studio` est à la fois ancienne et nouvelle valeur : le test précédent l'a déjà traitée.
  if (value === 'chat') {
    return ctx.hasSession
      ? { view: 'threads', section: 'chat' }
      : { view: 'home', section: null };
  }
  if (isLegacyPrimaryView(value)) {
    return LEGACY_TARGETS[value as keyof typeof LEGACY_TARGETS] ?? null;
  }
  return null;
}

/**
 * Vue effective d'un état brut (une vieille valeur peut encore s'y trouver : test, état restauré,
 * `setState` direct). Toujours une des cinq destinations.
 */
export function effectiveView(raw: unknown, ctx: ResolveContext): PrimaryView {
  return resolvePrimaryView(raw, ctx)?.view ?? 'home';
}

/**
 * Section effective, en tenant compte du mode développeur : sans l'interrupteur, `labs` et
 * `advanced` retombent sur la section par défaut.
 */
export function effectiveSection(
  raw: unknown,
  rawSection: unknown,
  ctx: ResolveContext,
  developerMode: boolean,
): PrimarySection | null {
  const target = resolvePrimaryView(raw, ctx, rawSection);
  if (!target?.view) return null;
  // Une ancienne valeur impose sa propre section ; sinon on garde celle de l'état.
  const section = isPrimaryView(raw) && !target.resultTab ? sectionFor(target.view, rawSection) : target.section;
  if (section && DEVELOPER_SECTIONS.includes(section) && !developerMode) return defaultSection(target.view);
  return section;
}

// ── Persistance ──────────────────────────────────────────────────────────────

export const PRIMARY_VIEW_STORAGE_KEY = 'cowork.primaryView';
export const DEVELOPER_MODE_STORAGE_KEY = 'cowork.developerMode';

export function readDeveloperMode(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDeveloperMode(on: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (on) localStorage.setItem(DEVELOPER_MODE_STORAGE_KEY, '1');
    else localStorage.removeItem(DEVELOPER_MODE_STORAGE_KEY);
  } catch {
    /* la persistance ne doit jamais casser la navigation */
  }
}

export function writePersistedView(view: PrimaryView, section: PrimarySection | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, JSON.stringify({ view, section }));
  } catch {
    /* idem */
  }
}

/**
 * Relit la vue persistée. Accepte le format actuel (`{"view":…,"section":…}`) et une chaîne nue,
 * c'est-à-dire une ancienne valeur : elle passe par la même table de redirection que le setter.
 * Restaurer n'allume jamais le mode développeur (`labs` et `advanced` retombent sur Flotte, section Mission
 * si le mode est éteint) ; `assistant` et `capabilities` ouvrent Réglages sur leur onglet, par-dessus l'accueil.
 */
export function readPersistedView(developerMode: boolean): {
  view: PrimaryView;
  section: PrimarySection | null;
  /** Ancienne valeur `assistant` / `capabilities` : Réglages s'ouvre sur cet onglet au démarrage. */
  settingsTab?: string;
} {
  const fallback = { view: 'home' as PrimaryView, section: null };
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(PRIMARY_VIEW_STORAGE_KEY);
    if (!raw) return fallback;
    let value: unknown = raw;
    let section: unknown;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { view?: unknown; section?: unknown };
      value = parsed.view;
      section = parsed.section;
    }
    // Pas de session au démarrage : `chat` restaure l'accueil.
    const target = resolvePrimaryView(value, { hasSession: false }, section);
    if (!target) return fallback;
    if (!target.view) return target.settingsTab ? { ...fallback, settingsTab: target.settingsTab } : fallback;
    // `threads` + `activity` / `workspace` (persistés avant E8) : la conversation du fil ; sans session
    // au démarrage, il n'y a pas encore de panneau Résultat à ouvrir.
    let resolved = isPrimaryView(value) && !target.resultTab ? sectionFor(target.view, section) : target.section;
    if (resolved && DEVELOPER_SECTIONS.includes(resolved) && !developerMode) {
      resolved = defaultSection(target.view);
    }
    return { view: target.view, section: resolved };
  } catch {
    return fallback;
  }
}
