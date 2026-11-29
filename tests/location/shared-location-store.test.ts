import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOCATION_MAX_LIVE_MS,
  LOCATION_ONCE_TTL_MS,
  SharedLocationStore,
  formatLocationContext,
  validateLocationUpdate,
} from '../../src/location/shared-location-store.js';

// Fictitious position: Place Bellecour, Lyon. Never a real user position.
const LYON = { lat: 45.757814, lon: 4.832011 };
const NOW = Date.parse('2026-10-26T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function liveUpdate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lat: LYON.lat,
    lon: LYON.lon,
    accuracyM: 25,
    capturedAt: iso(NOW - 60_000),
    mode: 'live',
    expiresAt: iso(NOW + 60 * 60_000),
    ...overrides,
  };
}

describe('validateLocationUpdate', () => {
  it('accepts a live update and keeps the client expiry', () => {
    const result = validateLocationUpdate(liveUpdate(), NOW);
    expect(result).toEqual({
      ok: true,
      location: {
        lat: LYON.lat,
        lon: LYON.lon,
        accuracyM: 25,
        capturedAt: NOW - 60_000,
        expiresAt: NOW + 60 * 60_000,
        mode: 'live',
      },
    });
  });

  it('gives a once update a short server-side lifetime counted from capture', () => {
    const result = validateLocationUpdate(
      { lat: LYON.lat, lon: LYON.lon, accuracyM: 10, capturedAt: iso(NOW - 120_000), mode: 'once' },
      NOW,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.location.expiresAt).toBe(NOW - 120_000 + LOCATION_ONCE_TTL_MS);
  });

  it.each([
    ['not an object', 'nope', 'invalid_payload'],
    ['array', [], 'invalid_payload'],
    ['latitude out of range', liveUpdate({ lat: 91 }), 'invalid_coordinates'],
    ['longitude out of range', liveUpdate({ lon: -181 }), 'invalid_coordinates'],
    ['latitude as string', liveUpdate({ lat: '45.7' }), 'invalid_coordinates'],
    ['NaN longitude', liveUpdate({ lon: Number.NaN }), 'invalid_coordinates'],
    ['negative accuracy', liveUpdate({ accuracyM: -1 }), 'invalid_accuracy'],
    ['missing accuracy', liveUpdate({ accuracyM: undefined }), 'invalid_accuracy'],
    ['accuracy above 5 km', liveUpdate({ accuracyM: 5_001 }), 'accuracy_too_low'],
    ['unknown mode', liveUpdate({ mode: 'forever' }), 'invalid_mode'],
    ['unparsable capturedAt', liveUpdate({ capturedAt: 'hier' }), 'invalid_captured_at'],
    ['capturedAt in the future', liveUpdate({ capturedAt: iso(NOW + 5 * 60_000) }), 'captured_at_in_future'],
    ['capturedAt older than 10 min', liveUpdate({ capturedAt: iso(NOW - 11 * 60_000) }), 'captured_at_too_old'],
    ['live without expiresAt', liveUpdate({ expiresAt: undefined }), 'expires_at_required'],
    ['live with unparsable expiresAt', liveUpdate({ expiresAt: 'demain' }), 'invalid_expires_at'],
    ['live already expired', liveUpdate({ expiresAt: iso(NOW - 1) }), 'expires_at_past'],
    ['live longer than 4 h', liveUpdate({ expiresAt: iso(NOW + LOCATION_MAX_LIVE_MS + 5 * 60_000) }), 'expires_at_too_far'],
  ])('rejects %s', (_label, payload, reason) => {
    expect(validateLocationUpdate(payload, NOW)).toEqual({ ok: false, reason });
  });

  it('accepts exactly 5 km and exactly 4 h', () => {
    expect(
      validateLocationUpdate(liveUpdate({ accuracyM: 5_000, expiresAt: iso(NOW + LOCATION_MAX_LIVE_MS) }), NOW).ok,
    ).toBe(true);
  });
});

describe('SharedLocationStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function stored(store: SharedLocationStore, identity: string, now = NOW) {
    const result = validateLocationUpdate(liveUpdate(), now);
    if (!result.ok) throw new Error(result.reason);
    store.set(identity, result.location);
    return result.location;
  }

  it('keeps one position per identity and isolates identities', () => {
    let now = NOW;
    const store = new SharedLocationStore({ now: () => now });
    stored(store, 'user:patrice');
    expect(store.get('user:patrice')?.lat).toBe(LYON.lat);
    expect(store.get('user:other')).toBeUndefined();

    const newer = validateLocationUpdate(liveUpdate({ lat: 45.76, capturedAt: iso(NOW) }), now);
    if (!newer.ok) throw new Error(newer.reason);
    store.set('user:patrice', newer.location);
    expect(store.get('user:patrice')?.lat).toBe(45.76);
    expect(store.size).toBe(1);
    now += 1;
    store.clearAll();
  });

  it('clears on demand', () => {
    const store = new SharedLocationStore({ now: () => NOW });
    stored(store, 'device:lisa');
    expect(store.clear('device:lisa')).toBe(true);
    expect(store.get('device:lisa')).toBeUndefined();
    expect(store.clear('device:lisa')).toBe(false);
  });

  it('refuses an expired entry at read time even before any timer fires', () => {
    let now = NOW;
    const store = new SharedLocationStore({ now: () => now, scheduleExpiry: () => () => undefined });
    stored(store, 'user:patrice');
    now = NOW + 60 * 60_000; // exactly expiresAt
    expect(store.get('user:patrice')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('erases the entry and notifies when the expiry timer fires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const onExpire = vi.fn();
    const store = new SharedLocationStore({ onExpire });
    stored(store, 'user:patrice');
    vi.advanceTimersByTime(60 * 60_000);
    expect(onExpire).toHaveBeenCalledWith('user:patrice');
    expect(store.size).toBe(0);
  });

  it('does not notify an expiry for a position replaced or cleared before its timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const onExpire = vi.fn();
    const store = new SharedLocationStore({ onExpire });
    stored(store, 'user:patrice');
    store.clear('user:patrice');
    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(onExpire).not.toHaveBeenCalled();
  });
});

describe('formatLocationContext', () => {
  it('rounds to 3 decimals and reports accuracy and age in minutes', () => {
    const text = formatLocationContext(
      {
        lat: LYON.lat,
        lon: LYON.lon,
        accuracyM: 24.6,
        capturedAt: NOW - 3 * 60_000 - 20_000,
        expiresAt: NOW + 57 * 60_000,
        mode: 'live',
      },
      NOW,
    );
    expect(text.startsWith('<location_context ephemeral="true">')).toBe(true);
    expect(text.endsWith('</location_context>')).toBe(true);
    expect(text).toContain('lat: 45.758');
    expect(text).toContain('lon: 4.832');
    expect(text).toContain('accuracy_m: 25');
    expect(text).toContain('age_min: 3');
    expect(text).toContain('mode: live');
    expect(text).not.toContain('45.7578');
    expect(text).not.toContain('4.8320');
  });
});
