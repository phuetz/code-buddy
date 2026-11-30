export type MaisonDayKind = 'workday' | 'weekend' | 'holiday' | 'unknown';
export type MaisonPresenceState = 'present' | 'away' | 'unknown';
export type MaisonMode =
  | 'normal'
  | 'free-day'
  | 'focus'
  | 'rest'
  | 'cooking'
  | 'guests'
  | 'away'
  | 'silent';
export type MaisonDataStatus = 'ready' | 'loading' | 'offline' | 'unknown';
export type MaisonProvenanceKind =
  | 'manual'
  | 'calendar'
  | 'presence'
  | 'companion'
  | 'sensor'
  | 'derived'
  | 'unknown';

export interface MaisonDayContext {
  kind: MaisonDayKind;
  label?: string;
  holidayName?: string;
}

export interface MaisonPresence {
  state: MaisonPresenceState;
  displayName?: string;
  /** Texte libre (repli) ; `detailCode` est préféré par l'interface, qui le traduit. */
  detail?: string;
  detailCode?: 'confirmed-masked' | 'camera' | 'camera-confidence' | 'unidentified' | 'none-recent';
  /** Confiance de la reconnaissance, 0..1, avec `detailCode: 'camera-confidence'`. */
  confidence?: number;
}

export interface MaisonProvenance {
  kind: MaisonProvenanceKind;
  /** Texte libre (repli) ; `basis` + `source` sont préférés par l'interface, qui les traduit. */
  label?: string;
  basis?: 'clock' | 'calendar' | 'calendar-presence';
  /** Origine du calendrier officiel (`network`, `cache`…), non traduite. */
  source?: string;
  observedAt?: number | string | null;
}

export type MaisonMealOrigin = 'manual' | 'leftovers' | 'recipe' | 'calendar' | 'unknown';

export interface MaisonMealPlan {
  title: string;
  private?: boolean;
  slot?: 'breakfast' | 'lunch' | 'dinner' | 'snack';
  localDate?: string;
  localTime?: string;
  timeZone?: string;
  detailCode?: 'gap-forward' | 'local-plan' | 'private';
  whenLabel?: string;
  detail?: string;
  origin?: MaisonMealOrigin;
  state?: 'suggested' | 'planned';
}

export interface MaisonSnapshot {
  day?: MaisonDayContext;
  presence?: MaisonPresence;
  mode?: MaisonMode;
  provenance?: MaisonProvenance;
  nextMeal?: MaisonMealPlan | null;
}

export interface MaisonTimerSummary {
  privateLabelIndex?: number;
  id: string;
  label: string;
  dueAt: string;
  state: 'running' | 'due';
  remainingMs: number;
}

export interface MaisonSnapshotPayload {
  status: MaisonDataStatus;
  snapshot: MaisonSnapshot;
  activeTimers: MaisonTimerSummary[];
  foodProfile: {
    configured: boolean;
    constraintCount: number;
    unknownCount: number;
  };
  warnings: string[];
}

export interface MaisonModeInput {
  mode: MaisonMode;
  durationMs?: number;
}

export interface MaisonTimerStartInput {
  label: string;
  durationMs: number;
}

export interface MaisonRendererApi {
  snapshot: () => Promise<MaisonSnapshotPayload>;
  setMode: (input: MaisonModeInput) => Promise<MaisonSnapshotPayload>;
  timerStart: (input: MaisonTimerStartInput) => Promise<MaisonSnapshotPayload>;
  timerAcknowledge: (id: string) => Promise<MaisonSnapshotPayload>;
  timerCancel: (id: string) => Promise<MaisonSnapshotPayload>;
}
