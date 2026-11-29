/**
 * Presence — is the user at home? `home` / `away` / `inconnu`.
 *
 * Only the LAST value is kept (state, since, source, validity), never a
 * coordinate and never a history. Missing or stale signal ⇒ `inconnu`, which
 * every consumer treats as "not at home" (no sound on the speakers).
 *
 * Hysteresis has two parts so the state does not flap at the boundary:
 *  - a distance band: "inside" needs distance ≤ radius, "outside" needs
 *    distance > radius + exitMarginM; a reading in between confirms the
 *    current state without moving it;
 *  - a dwell time: leaving `home` for `away` (or back) needs the opposite
 *    reading to hold for `dwellMs`. From `inconnu` the first confident reading
 *    is adopted at once (nothing to flap with).
 */
import { distanceM, type HomeZone } from './home-zone.js';

export type PresenceState = 'home' | 'away' | 'inconnu';
export type PresenceSource = 'location' | 'phone' | 'lan';

/** Field names match `SharedLocation` of the position lot (bmp.location.*). */
export interface PresencePositionInput {
  lat: number;
  lon: number;
  accuracyM: number;
  capturedAt: number;
  expiresAt?: number;
}

export interface PresenceServiceOptions {
  zone?: HomeZone;
  /** Opposite readings must hold this long before home ⇄ away (default 2 min). */
  dwellMs?: number;
  /** A state without a confirming reading for this long becomes `inconnu` (default 20 min). */
  staleMs?: number;
  /** Exit band beyond the radius (default 100 m). */
  exitMarginM?: number;
  /** Readings less precise than this are ignored (default 250 m). */
  maxAccuracyM?: number;
}

export interface PresenceSnapshot {
  state: PresenceState;
  since: number | null;
  source: PresenceSource | null;
  validUntil: number | null;
  pending: { state: 'home' | 'away'; since: number } | null;
}

export class PresenceService {
  private zone: HomeZone | undefined;
  private readonly dwellMs: number;
  private readonly staleMs: number;
  private readonly exitMarginM: number;
  private readonly maxAccuracyM: number;
  private current: PresenceSnapshot = {
    state: 'inconnu',
    since: null,
    source: null,
    validUntil: null,
    pending: null,
  };

  constructor(options: PresenceServiceOptions = {}) {
    this.zone = options.zone;
    this.dwellMs = options.dwellMs ?? 2 * 60_000;
    this.staleMs = options.staleMs ?? 20 * 60_000;
    this.exitMarginM = options.exitMarginM ?? 100;
    this.maxAccuracyM = options.maxAccuracyM ?? 250;
  }

  setZone(zone: HomeZone | undefined): void {
    this.zone = zone;
  }

  /** A shared position (bmp.location). Compared to the zone, then forgotten. */
  observePosition(p: PresencePositionInput, now: number): void {
    if (!this.zone) return;
    if (!Number.isFinite(p.accuracyM) || p.accuracyM > this.maxAccuracyM) return;
    const d = distanceM(this.zone, p);
    const validUntil = Math.min(
      p.capturedAt + this.staleMs,
      p.expiresAt ?? Number.POSITIVE_INFINITY
    );
    if (d <= this.zone.radiusM) this.apply('home', 'location', now, validUntil);
    else if (d > this.zone.radiusM + this.exitMarginM)
      this.apply('away', 'location', now, validUntil);
    else this.confirmCurrent('location', validUntil);
  }

  /** A presence word computed elsewhere (phone `bmp.presence`, local network check). */
  observeSignal(
    state: 'home' | 'away',
    source: PresenceSource,
    capturedAt: number,
    now: number
  ): void {
    this.apply(state, source, now, capturedAt + this.staleMs);
  }

  /** The source stopped (sharing stopped, phone said stop): forget it. */
  clearSource(source: PresenceSource, _now: number): void {
    if (this.current.source === source) this.reset();
  }

  getState(now: number): PresenceSnapshot {
    if (this.current.validUntil !== null && now > this.current.validUntil) this.reset();
    return { ...this.current, pending: this.current.pending ? { ...this.current.pending } : null };
  }

  snapshot(): PresenceSnapshot {
    return { ...this.current, pending: this.current.pending ? { ...this.current.pending } : null };
  }

  private reset(): void {
    this.current = { state: 'inconnu', since: null, source: null, validUntil: null, pending: null };
  }

  private confirmCurrent(source: PresenceSource, validUntil: number): void {
    if (this.current.state === 'inconnu') return;
    this.current = { ...this.current, source, validUntil, pending: null };
  }

  private apply(
    candidate: 'home' | 'away',
    source: PresenceSource,
    now: number,
    validUntil: number
  ): void {
    if (this.current.validUntil !== null && now > this.current.validUntil) this.reset();
    const cur = this.current;
    if (cur.state === 'inconnu' || cur.state === candidate) {
      const since = cur.state === candidate ? cur.since : now;
      this.current = { state: candidate, since, source, validUntil, pending: null };
      return;
    }
    // Opposite reading: start or continue the dwell; the old state stays valid meanwhile.
    const pendingSince = cur.pending?.state === candidate ? cur.pending.since : now;
    if (now - pendingSince >= this.dwellMs) {
      this.current = { state: candidate, since: now, source, validUntil, pending: null };
    } else {
      this.current = { ...cur, pending: { state: candidate, since: pendingSince } };
    }
  }
}
