/**
 * Last position shared from the user's phone (BMP `bmp.location.*` contract).
 *
 * Privacy invariants — this module is the only place the position lives:
 * - one position per server-derived identity, in memory only (no file, no
 *   history: a new update replaces the previous one);
 * - expiry is enforced at read time, the timer only frees memory early;
 * - nothing here logs, persists, geocodes or calls the network.
 *
 * Deliberately independent from `src/location/index.ts` (LocationService),
 * which caches, emits events and can fetch over the network.
 */

export const LOCATION_MAX_ACCURACY_M = 5_000;
export const LOCATION_MAX_CAPTURE_AGE_MS = 10 * 60_000;
export const LOCATION_MAX_LIVE_MS = 4 * 60 * 60_000;
/** Lifetime of a `once` position, counted from its capture time. */
export const LOCATION_ONCE_TTL_MS = 10 * 60_000;
/** Tolerated phone/server clock difference on capturedAt and expiresAt. */
export const LOCATION_CLOCK_SKEW_MS = 60_000;

export type SharedLocationMode = 'once' | 'live';

export interface SharedLocation {
  lat: number;
  lon: number;
  accuracyM: number;
  /** Epoch ms. */
  capturedAt: number;
  /** Epoch ms. */
  expiresAt: number;
  mode: SharedLocationMode;
}

export type LocationRejectReason =
  | 'invalid_payload'
  | 'invalid_coordinates'
  | 'invalid_accuracy'
  | 'accuracy_too_low'
  | 'invalid_mode'
  | 'invalid_captured_at'
  | 'captured_at_in_future'
  | 'captured_at_too_old'
  | 'expires_at_required'
  | 'invalid_expires_at'
  | 'expires_at_past'
  | 'expires_at_too_far';

export type LocationUpdateValidation =
  | { ok: true; location: SharedLocation }
  | { ok: false; reason: LocationRejectReason };

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Validate a `bmp.location.update` payload against the shared contract. */
export function validateLocationUpdate(payload: unknown, now: number): LocationUpdateValidation {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'invalid_payload' };
  }
  const raw = payload as Record<string, unknown>;
  const { lat, lon, accuracyM, mode } = raw;

  if (!isFiniteNumber(lat) || !isFiniteNumber(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return { ok: false, reason: 'invalid_coordinates' };
  }
  if (!isFiniteNumber(accuracyM) || accuracyM < 0) {
    return { ok: false, reason: 'invalid_accuracy' };
  }
  if (accuracyM > LOCATION_MAX_ACCURACY_M) {
    return { ok: false, reason: 'accuracy_too_low' };
  }
  if (mode !== 'once' && mode !== 'live') {
    return { ok: false, reason: 'invalid_mode' };
  }

  const capturedAt = parseIsoMs(raw.capturedAt);
  if (capturedAt === undefined) return { ok: false, reason: 'invalid_captured_at' };
  if (capturedAt > now + LOCATION_CLOCK_SKEW_MS) {
    return { ok: false, reason: 'captured_at_in_future' };
  }
  if (now - capturedAt > LOCATION_MAX_CAPTURE_AGE_MS) {
    return { ok: false, reason: 'captured_at_too_old' };
  }

  let expiresAt: number;
  if (mode === 'live') {
    if (raw.expiresAt === undefined || raw.expiresAt === null) {
      return { ok: false, reason: 'expires_at_required' };
    }
    const parsed = parseIsoMs(raw.expiresAt);
    if (parsed === undefined) return { ok: false, reason: 'invalid_expires_at' };
    if (parsed <= now) return { ok: false, reason: 'expires_at_past' };
    if (parsed > now + LOCATION_MAX_LIVE_MS + LOCATION_CLOCK_SKEW_MS) {
      return { ok: false, reason: 'expires_at_too_far' };
    }
    // Never keep a live share longer than 4 h from now, even within the skew.
    expiresAt = Math.min(parsed, now + LOCATION_MAX_LIVE_MS);
  } else {
    // A one-shot position answers "where am I now": it only stays usable for a
    // few minutes after capture, whatever the client sent.
    expiresAt = capturedAt + LOCATION_ONCE_TTL_MS;
    if (expiresAt <= now) return { ok: false, reason: 'captured_at_too_old' };
  }

  return {
    ok: true,
    location: { lat, lon, accuracyM, capturedAt, expiresAt, mode },
  };
}

export interface SharedLocationStoreOptions {
  now?: () => number;
  /** Called once when a stored position expires by itself (not on clear/replace). */
  onExpire?: (identity: string) => void;
  /** Test seam; production uses an unref'd setTimeout. */
  scheduleExpiry?: (callback: () => void, delayMs: number) => () => void;
}

interface StoredEntry {
  location: SharedLocation;
  cancelTimer: () => void;
}

function defaultScheduleExpiry(callback: () => void, delayMs: number): () => void {
  // setTimeout caps at ~24.8 days; live shares are capped at 4 h.
  const timer = setTimeout(callback, Math.max(0, delayMs));
  timer.unref?.();
  return () => clearTimeout(timer);
}

export class SharedLocationStore {
  private readonly entries = new Map<string, StoredEntry>();
  private readonly now: () => number;
  private readonly scheduleExpiry: (callback: () => void, delayMs: number) => () => void;
  onExpire: ((identity: string) => void) | undefined;

  constructor(options: SharedLocationStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onExpire = options.onExpire;
    this.scheduleExpiry = options.scheduleExpiry ?? defaultScheduleExpiry;
  }

  get size(): number {
    return this.entries.size;
  }

  set(identity: string, location: SharedLocation): void {
    this.entries.get(identity)?.cancelTimer();
    const entry: StoredEntry = { location: { ...location }, cancelTimer: () => undefined };
    entry.cancelTimer = this.scheduleExpiry(() => {
      if (this.entries.get(identity) !== entry) return;
      this.entries.delete(identity);
      this.onExpire?.(identity);
    }, location.expiresAt - this.now());
    this.entries.set(identity, entry);
  }

  /** The valid, unexpired position for this identity, or undefined. */
  get(identity: string): SharedLocation | undefined {
    const entry = this.entries.get(identity);
    if (!entry) return undefined;
    if (this.now() >= entry.location.expiresAt) {
      entry.cancelTimer();
      this.entries.delete(identity);
      return undefined;
    }
    return { ...entry.location };
  }

  clear(identity: string): boolean {
    const entry = this.entries.get(identity);
    if (!entry) return false;
    entry.cancelTimer();
    this.entries.delete(identity);
    return true;
  }

  clearAll(): void {
    for (const entry of this.entries.values()) entry.cancelTimer();
    this.entries.clear();
  }
}

let defaultStore: SharedLocationStore | undefined;

export function getSharedLocationStore(): SharedLocationStore {
  defaultStore ??= new SharedLocationStore();
  return defaultStore;
}

export function resetSharedLocationStoreForTests(): void {
  defaultStore?.clearAll();
  defaultStore = undefined;
}

/**
 * The per-turn block given to the model. Coordinates are rounded to 3 decimals
 * (~100 m); the raw fix never leaves this module.
 */
export function formatLocationContext(location: SharedLocation, now: number): string {
  const ageMin = Math.max(0, Math.floor((now - location.capturedAt) / 60_000));
  const expiresInMin = Math.max(0, Math.ceil((location.expiresAt - now) / 60_000));
  return [
    '<location_context ephemeral="true">',
    'Approximate position the user chose to share from their phone (rounded to about 100 m).',
    'Use it only when the request depends on where they are; do not repeat the coordinates unless asked.',
    `lat: ${location.lat.toFixed(3)}`,
    `lon: ${location.lon.toFixed(3)}`,
    `accuracy_m: ${Math.round(location.accuracyM)}`,
    `age_min: ${ageMin}`,
    `mode: ${location.mode}`,
    `expires_in_min: ${expiresInMin}`,
    '</location_context>',
  ].join('\n');
}
