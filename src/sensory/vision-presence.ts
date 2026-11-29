/**
 * Vision presence — who is in front of the camera, as told by the anonymous
 * person detector of `buddy-vision` (`person_entered` / `person_observed` /
 * `people_observed` / `person_lost`), plus the policy that decides whether a
 * camera alert may leave for Telegram.
 *
 * Why here and not `readPresenceContext()` / `FaceIdentityState`: the first
 * reads a file only Cowork writes, the second only flips on an enrolled face.
 * On a robot without Cowork and without face enrolment both always say
 * "nobody", while the detector events do arrive on the bus.
 *
 * Pure state + pure decisions, injectable clock, never-throws.
 *
 * @module sensory/vision-presence
 */
import { logger } from '../utils/logger.js';
import { resolveHouseholdClock } from '../companion/household-time.js';
import { isCompanionAway } from '../companion/away-mode.js';

export const DEFAULT_SENSORY_REGREET_MIN_MS = 300_000;

/** Same-episode window: a reappearance (or a loss) within it is detector flicker,
 *  not a new arrival. Shared by the arrival greeting and the alert gate. */
export function resolveSensoryRegreetMinMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CODEBUDDY_SENSORY_REGREET_MIN_MS?.trim();
  if (!raw) return DEFAULT_SENSORY_REGREET_MIN_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? Math.min(86_400_000, Math.floor(value))
    : DEFAULT_SENSORY_REGREET_MIN_MS;
}

/** While present, the eye refreshes `person_observed` about every second. Two
 *  minutes without any evidence means the eye stopped talking: fail towards
 *  surveillance (treat as absent) rather than muting alerts forever. */
export const VISION_PRESENCE_STALE_MS = 120_000;

const PRESENT_KINDS = new Set([
  'person_entered',
  'person_observed',
  'people_observed',
  'person_identified',
]);
const LOST_KINDS = new Set(['person_lost', 'person_left']);

function countOf(payload: Record<string, unknown>): number | undefined {
  const raw = payload.occupancyCount ?? payload.visiblePersonCount;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 100
    ? raw
    : undefined;
}

export interface VisionPresenceSnapshot {
  /** Someone is in front of the camera, or left less than `graceMs` ago. */
  present: boolean;
  /** People the detector currently sees (0 when unknown or stale). */
  occupancy: number;
  /** Last instant someone was seen (null if never). */
  lastPresentAt: number | null;
}

export class VisionPresenceTracker {
  private present = false;
  private occupancy = 0;
  private lastEvidenceAt: number | null = null;
  private lastLossAt: number | null = null;
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly staleMs: number;

  constructor(options: { now?: () => number; graceMs?: number; staleMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.graceMs = options.graceMs ?? resolveSensoryRegreetMinMs();
    this.staleMs = options.staleMs ?? VISION_PRESENCE_STALE_MS;
  }

  /** Feed one vision perception (any kind; unrelated kinds are ignored). */
  observe(kind: string | undefined, payload: unknown): void {
    if (!kind) return;
    const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const count = countOf(p);
    const t = this.now();
    if (LOST_KINDS.has(kind)) {
      if (this.present || this.lastEvidenceAt !== null) this.lastEvidenceAt = t;
      this.present = false;
      this.occupancy = 0;
      this.lastLossAt = t;
      return;
    }
    if (kind === 'person_track_lost') {
      if (count !== undefined) this.occupancy = count;
      return;
    }
    if (!PRESENT_KINDS.has(kind)) return;
    if (kind === 'person_entered') {
      this.present = true;
      this.lastEvidenceAt = t;
      this.occupancy = count ?? Math.max(1, this.occupancy);
      return;
    }
    // Refreshes: a positive count is evidence; a zero count only updates the
    // headcount (the eye keeps its own short absence grace before `person_lost`).
    if (count !== undefined) this.occupancy = count;
    if (count !== undefined && count > 0) {
      this.present = true;
      this.lastEvidenceAt = t;
    }
  }

  snapshot(): VisionPresenceSnapshot {
    const t = this.now();
    const stale =
      this.present && this.lastEvidenceAt !== null && t - this.lastEvidenceAt > this.staleMs;
    const seenNow = this.present && !stale;
    // Grace runs from the loss, or from the last evidence when the eye went silent.
    const goneAt = stale ? this.lastEvidenceAt : this.lastLossAt;
    const inGrace = !seenNow && goneAt !== null && t - goneAt < this.graceMs;
    return {
      present: seenNow || inGrace,
      occupancy: seenNow ? this.occupancy : 0,
      lastPresentAt: this.lastEvidenceAt,
    };
  }
}

export type VisionAlertWhen = 'away' | 'always';

/** `CODEBUDDY_VISION_ALERT_WHEN`: `away` (default) or `always`. */
export function resolveVisionAlertWhen(env: NodeJS.ProcessEnv = process.env): VisionAlertWhen {
  const raw = env.CODEBUDDY_VISION_ALERT_WHEN?.trim().toLowerCase();
  if (!raw || raw === 'away') return 'away';
  if (raw === 'always') return 'always';
  logger.warn(`[vision] invalid CODEBUDDY_VISION_ALERT_WHEN ${JSON.stringify(raw)}; using away`);
  return 'away';
}

export const DEFAULT_VISION_NIGHT_HOURS = '23-7';

/** `CODEBUDDY_VISION_NIGHT_HOURS` as `H-H` (local household time, end excluded,
 *  may wrap midnight). Invalid → default 23-7; `off` → never night. */
export function isVisionNightHour(hour: number, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CODEBUDDY_VISION_NIGHT_HOURS?.trim().toLowerCase() || DEFAULT_VISION_NIGHT_HOURS;
  if (raw === 'off') return false;
  let m = raw.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 24) {
    logger.warn(
      `[vision] invalid CODEBUDDY_VISION_NIGHT_HOURS ${JSON.stringify(raw)}; using ${DEFAULT_VISION_NIGHT_HOURS}`
    );
    m = DEFAULT_VISION_NIGHT_HOURS.match(/^(\d{1,2})-(\d{1,2})$/)!;
  }
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export interface VisionAlertDecision {
  send: boolean;
  reason: string;
}

/**
 * May a camera alert leave? Night + someone present → never (even `always`).
 * `away` → only when nobody is present, or the companion is away (which, by
 * the companion's own definition, is never the case while someone is in
 * front of the camera: the `CODEBUDDY_COMPANION_AWAY` flag alone does not
 * mean the user left).
 */
export function decideVisionAlert(input: {
  presence: VisionPresenceSnapshot;
  now: number;
  when?: VisionAlertWhen;
  env?: NodeJS.ProcessEnv;
  timeZone?: string;
}): VisionAlertDecision {
  const env = input.env ?? process.env;
  const when = input.when ?? resolveVisionAlertWhen(env);
  const hour = resolveHouseholdClock(new Date(input.now), input.timeZone).hour;
  const night = isVisionNightHour(hour, env);
  const { present, lastPresentAt } = input.presence;
  if (present && night) return { send: false, reason: 'nuit et présence devant la caméra' };
  if (when === 'always') return { send: true, reason: 'mode always' };
  if (!present) return { send: true, reason: 'personne de présent' };
  if (isCompanionAway({ now: input.now, lastPresentAt, present, env })) {
    return { send: true, reason: 'mode absent du compagnon' };
  }
  return { send: false, reason: 'présence devant la caméra' };
}
