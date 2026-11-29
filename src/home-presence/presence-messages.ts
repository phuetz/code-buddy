/**
 * Proposed BMP messages for presence and voice (to be agreed with the Lisa
 * Android lot; not wired on /ws yet — the WebSocket handler belongs to the
 * position lot until it is merged).
 *
 *  phone → server  bmp.presence        { state: "home"|"away", capturedAt: ISO }
 *  phone → server  bmp.presence.stop   {}
 *  phone → server  bmp.voice.silence   { minutes?: 1..720 }   (default 60)
 *  phone → server  bmp.voice.resume    {}
 *  server → phone  bmp.presence.ack | bmp.presence.rejected { reason } |
 *                  bmp.presence.stopped | bmp.voice.silenced { until } | bmp.voice.resumed
 *
 * The phone sends one word, never a coordinate nor a network name.
 */
import type { PresenceHub } from './presence-hub.js';

export interface PresenceReply {
  type: string;
  payload: Record<string, unknown>;
}

export const PRESENCE_MAX_AGE_MS = 10 * 60_000;
export const PRESENCE_CLOCK_SKEW_MS = 60_000;

function rejected(reason: string): PresenceReply {
  return { type: 'bmp.presence.rejected', payload: { reason } };
}

/** Handle one message; returns the reply, or null if the type is not ours. */
export function handlePresenceMessage(
  hub: PresenceHub,
  type: string,
  payload: unknown,
  now: number
): PresenceReply | null {
  const body = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  switch (type) {
    case 'bmp.presence': {
      const state = body.state;
      if (state !== 'home' && state !== 'away') return rejected('invalid_state');
      const capturedAt =
        typeof body.capturedAt === 'string' ? Date.parse(body.capturedAt) : Number.NaN;
      if (!Number.isFinite(capturedAt)) return rejected('invalid_captured_at');
      if (capturedAt > now + PRESENCE_CLOCK_SKEW_MS) return rejected('captured_in_future');
      if (now - capturedAt > PRESENCE_MAX_AGE_MS) return rejected('too_old');
      hub.observeSignal(state, 'phone', capturedAt, now);
      return { type: 'bmp.presence.ack', payload: { state } };
    }
    case 'bmp.presence.stop':
      hub.clearSignal('phone', now);
      return { type: 'bmp.presence.stopped', payload: {} };
    case 'bmp.voice.silence': {
      const minutes =
        typeof body.minutes === 'number' && body.minutes >= 1 && body.minutes <= 720
          ? body.minutes
          : 60;
      const until = hub.silence(now, minutes * 60_000);
      return { type: 'bmp.voice.silenced', payload: { until: new Date(until).toISOString() } };
    }
    case 'bmp.voice.resume':
      hub.resume();
      return { type: 'bmp.voice.resumed', payload: {} };
    default:
      return null;
  }
}
