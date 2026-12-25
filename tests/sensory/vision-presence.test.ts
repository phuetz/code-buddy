import { describe, expect, it, vi } from 'vitest';
import {
  VisionPresenceTracker,
  decideVisionAlert,
  isVisionNightHour,
  resolveVisionAlertWhen,
} from '../../src/sensory/vision-presence.js';
import { logger } from '../../src/utils/logger.js';

const TZ = 'Europe/Paris';
const NIGHT = Date.parse('2026-10-20T01:30:00Z'); // 03:30 Paris
const DAY = Date.parse('2026-10-20T12:00:00Z'); // 14:00 Paris

describe('VisionPresenceTracker', () => {
  it('follows entered → observed → lost with the flicker grace', () => {
    let t = 0;
    const tracker = new VisionPresenceTracker({ now: () => t, graceMs: 300_000, staleMs: 120_000 });
    expect(tracker.snapshot()).toEqual({ present: false, occupancy: 0, lastPresentAt: null });
    tracker.observe('person_entered', { occupancyCount: 1 });
    expect(tracker.snapshot()).toMatchObject({ present: true, occupancy: 1 });
    t = 1000;
    tracker.observe('people_observed', { occupancyCount: 2, visiblePersonCount: 2 });
    expect(tracker.snapshot()).toMatchObject({ present: true, occupancy: 2, lastPresentAt: 1000 });
    t = 2000;
    tracker.observe('person_lost', {});
    expect(tracker.snapshot()).toMatchObject({ present: true, occupancy: 0 }); // grace
    t = 2000 + 300_000;
    expect(tracker.snapshot().present).toBe(false);
  });

  it('ignores unrelated kinds and malformed counts', () => {
    const tracker = new VisionPresenceTracker({ now: () => 0 });
    tracker.observe('motion', { occupancyCount: 3 });
    tracker.observe('people_observed', { occupancyCount: -1 });
    tracker.observe('people_observed', { occupancyCount: 'deux' });
    tracker.observe(undefined, null);
    expect(tracker.snapshot().present).toBe(false);
  });

  it('a silent eye stops muting alerts: stale presence falls back to absent after the grace', () => {
    let t = 0;
    const tracker = new VisionPresenceTracker({ now: () => t, graceMs: 300_000, staleMs: 120_000 });
    tracker.observe('person_entered', { occupancyCount: 1 });
    t = 119_000;
    expect(tracker.snapshot().present).toBe(true);
    t = 121_000;
    expect(tracker.snapshot()).toMatchObject({ present: true, occupancy: 0 }); // stale, in grace
    t = 300_001;
    expect(tracker.snapshot().present).toBe(false);
  });
});

describe('isVisionNightHour', () => {
  it('defaults to 23-7, wraps midnight, accepts off and warns on garbage', () => {
    expect(isVisionNightHour(23, {})).toBe(true);
    expect(isVisionNightHour(3, {})).toBe(true);
    expect(isVisionNightHour(7, {})).toBe(false);
    expect(isVisionNightHour(14, {})).toBe(false);
    expect(isVisionNightHour(3, { CODEBUDDY_VISION_NIGHT_HOURS: '1-5' })).toBe(true);
    expect(isVisionNightHour(6, { CODEBUDDY_VISION_NIGHT_HOURS: '1-5' })).toBe(false);
    expect(isVisionNightHour(3, { CODEBUDDY_VISION_NIGHT_HOURS: 'off' })).toBe(false);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(isVisionNightHour(3, { CODEBUDDY_VISION_NIGHT_HOURS: 'la nuit' })).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('resolveVisionAlertWhen', () => {
  it('is away by default, accepts always, and falls back to away on garbage', () => {
    expect(resolveVisionAlertWhen({})).toBe('away');
    expect(resolveVisionAlertWhen({ CODEBUDDY_VISION_ALERT_WHEN: 'ALWAYS' })).toBe('always');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(resolveVisionAlertWhen({ CODEBUDDY_VISION_ALERT_WHEN: 'never' })).toBe('away');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('decideVisionAlert', () => {
  const present = { present: true, occupancy: 1, lastPresentAt: DAY };
  const absent = { present: false, occupancy: 0, lastPresentAt: null };
  const env = { CODEBUDDY_COMPANION_AWAY: 'true' };

  it('away: present → no, absent → yes; the AWAY feature flag alone does not override presence', () => {
    expect(decideVisionAlert({ presence: present, now: DAY, env, timeZone: TZ }).send).toBe(false);
    expect(decideVisionAlert({ presence: absent, now: DAY, env, timeZone: TZ }).send).toBe(true);
  });

  it('always: present by day → yes; night with someone present → no, even under always', () => {
    const always = { ...env, CODEBUDDY_VISION_ALERT_WHEN: 'always' };
    expect(decideVisionAlert({ presence: present, now: DAY, env: always, timeZone: TZ }).send).toBe(
      true
    );
    expect(decideVisionAlert({ presence: present, now: NIGHT, env: always, timeZone: TZ })).toEqual(
      {
        send: false,
        reason: 'nuit et présence devant la caméra',
      }
    );
    expect(
      decideVisionAlert({ presence: absent, now: NIGHT, env: always, timeZone: TZ }).send
    ).toBe(true);
  });

  it('night window follows the household time zone, not UTC', () => {
    // 22:30 UTC is 00:30 in Paris (inside 23-7) but 22:30 in UTC (outside).
    const lateUtc = Date.parse('2026-10-19T22:30:00Z');
    expect(
      decideVisionAlert({
        presence: present,
        now: lateUtc,
        env: { CODEBUDDY_VISION_ALERT_WHEN: 'always' },
        timeZone: TZ,
      }).send
    ).toBe(false);
    expect(
      decideVisionAlert({
        presence: present,
        now: lateUtc,
        env: { CODEBUDDY_VISION_ALERT_WHEN: 'always' },
        timeZone: 'UTC',
      }).send
    ).toBe(true);
  });
});
