/**
 * Camera alerts on Telegram must be pertinent (incident of 20/10/2026, 03:30):
 * no motion alert while someone is home, French, short, nothing invented, and
 * at night nothing leaves while someone is present.
 *
 * Only the public wiring (bus events + Telegram fetch) is used, so these cases
 * also run against the previous implementation (red) without importing the new
 * modules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { wireVisionReaction, type VisionAnalyzer } from '../../src/sensory/vision-reaction.js';
import { wireSemanticVisionReaction } from '../../src/sensory/semantic-vision-reaction.js';
import { getGlobalEventBus } from '../../src/events/event-bus.js';
import { removeTestDir } from '../helpers/tmp.js';

/** Description logged by the service at 03:30:20 on 20/10/2026 (moondream). */
const NIGHT_DESCRIPTION =
  'The image features a man wearing a white hoodie sitting in front of his cell phone and using it to send ' +
  'text messages or look at information on the screen. He appears focused on what he is doing. The room has ' +
  'a window that can be seen behind him, suggesting an indoor environment such as a living room or office space.';
/** Description logged at 03:34:37: one person, described as two. */
const TWO_MEN_DESCRIPTION =
  'The image showcases two men with white hair enjoying their time in the kitchen. One of them can be seen ' +
  'sitting at the counter, while the other is standing beside a table. Multiple books are scattered around.';

const NIGHT = Date.parse('2026-10-20T01:30:20Z'); // 03:30 in Paris
const DAY = Date.parse('2026-10-20T12:00:00Z'); // 14:00 in Paris
const TZ = 'Europe/Paris';

function vision(kind: string, payload: Record<string, unknown> = {}): void {
  getGlobalEventBus().emit('sensory:perception', {
    source: 'test',
    metadata: { modality: 'vision', kind, payload },
  });
}

/** Both implementations record the companion percept right before deciding on
 *  Telegram: wait for the n-th percept, then let the alert path finish. */
async function settle(percepts: number): Promise<void> {
  const file = path.join(tmp, '.codebuddy', 'companion', 'percepts.jsonl');
  await vi.waitFor(async () => {
    const raw = await readFile(file, 'utf8').catch(() => '');
    expect(raw.trim().split('\n').filter(Boolean)).toHaveLength(percepts);
  });
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
}

let tmp = '';
let sent: string[] = [];
let clock = NIGHT;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'vision-pertinence-'));
  sent = [];
  clock = NIGHT;
  vi.stubEnv('CODEBUDDY_SENSORY_ALERT_TOKEN', 'test-token');
  vi.stubEnv('CODEBUDDY_SENSORY_ALERT_CHAT', 'test-chat');
  vi.stubEnv('CODEBUDDY_VISION_TELEGRAM_PHOTO', '');
  vi.stubEnv('CODEBUDDY_SENSORY_GREET', '');
  vi.stubEnv('CODEBUDDY_VISION_ALERT_WHEN', '');
  vi.stubEnv('CODEBUDDY_VISION_NIGHT_HOURS', '');
  vi.stubEnv('CODEBUDDY_COMPANION_AWAY', 'true'); // as deployed: the feature flag, not "he left"
  vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_MODEL', '');
  vi.stubEnv('CODEBUDDY_TIMEZONE', TZ);
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    if (typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { text?: string };
      if (body.text) sent.push(body.text);
    }
    return { ok: true } as Response;
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  await removeTestDir(tmp);
});

function wireMotion(description: string, extra: Record<string, unknown> = {}): () => void {
  const analyzer: VisionAnalyzer = { analyze: async () => ({ success: true, description }) };
  return wireVisionReaction({
    analyzer,
    debounceMs: 0,
    cwd: tmp,
    now: () => clock,
    reformulate: null,
    timeZone: TZ,
    ...extra,
  } as Parameters<typeof wireVisionReaction>[0]);
}

describe('motion alerts — presence (CODEBUDDY_VISION_ALERT_WHEN=away by default)', () => {
  it('sends nothing while the person detector says someone is there (day)', async () => {
    clock = DAY;
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('person_entered', { occupancyCount: 1, confidence: 0.9 });
      vision('motion', { motionScore: 0.4, meanLuma: 90 });
      await settle(1);
      expect(sent).toEqual([]);
    } finally {
      unwire();
    }
  });

  it('still sends when nobody has been seen for longer than the flicker window', async () => {
    clock = DAY;
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('person_entered', { occupancyCount: 1 });
      vision('person_lost', {});
      clock += 301_000;
      vision('motion', { motionScore: 0.4, meanLuma: 90 });
      await settle(1);
      expect(sent).toHaveLength(1);
    } finally {
      unwire();
    }
  });

  it('treats a loss 30 s ago as detector flicker: still at home, nothing sent', async () => {
    clock = DAY;
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('person_entered', { occupancyCount: 1 });
      vision('person_lost', {});
      clock += 30_000;
      vision('motion', { motionScore: 0.4, meanLuma: 90 });
      await settle(1);
      expect(sent).toEqual([]);
    } finally {
      unwire();
    }
  });

  it('CODEBUDDY_VISION_ALERT_WHEN=always sends in daytime even with someone present', async () => {
    vi.stubEnv('CODEBUDDY_VISION_ALERT_WHEN', 'always');
    clock = DAY;
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('person_entered', { occupancyCount: 1 });
      vision('motion', { motionScore: 0.4, meanLuma: 90 });
      await settle(1);
      expect(sent).toHaveLength(1);
    } finally {
      unwire();
    }
  });
});

describe('motion alerts — night (23-7 by default)', () => {
  it('replays 03:30: present at night → nothing leaves, even with ALERT_WHEN=always', async () => {
    vi.stubEnv('CODEBUDDY_VISION_ALERT_WHEN', 'always');
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('person_entered', { occupancyCount: 1 });
      clock += 148_000;
      vision('people_observed', { occupancyCount: 1, visiblePersonCount: 1 });
      vision('motion', { motionScore: 0.4, meanLuma: 60 });
      await settle(1);
      expect(sent).toEqual([]);
    } finally {
      unwire();
    }
  });

  it('absent at night → the alert leaves normally (that is the point of surveillance)', async () => {
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('motion', { motionScore: 0.4, meanLuma: 60 });
      await settle(1);
      expect(sent).toHaveLength(1);
    } finally {
      unwire();
    }
  });
});

describe('motion alerts — French, short, nothing invented', () => {
  it('turns the 03:30 description into one or two short French sentences', async () => {
    const unwire = wireMotion(NIGHT_DESCRIPTION);
    try {
      vision('motion', { motionScore: 0.4, meanLuma: 60 });
      await settle(1);
      expect(sent).toHaveLength(1);
      const text = sent[0]!;
      expect(text).not.toMatch(/\b(the|image|man|wearing|appears|room|window)\b/i);
      expect(text.length).toBeLessThanOrEqual(160);
      expect(text.split(/[.!?](?:\s|$)/).filter((s) => s.trim()).length).toBeLessThanOrEqual(2);
      expect(text).toMatch(/caméra/);
    } finally {
      unwire();
    }
  });

  it('never claims a second person, scattered objects or a room the detector did not see', async () => {
    const unwire = wireMotion(TWO_MEN_DESCRIPTION, {
      reformulate: async () => 'Deux hommes discutent dans la cuisine, des livres sont éparpillés.',
    });
    try {
      vision('motion', { motionScore: 0.4, meanLuma: 60 });
      await settle(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toMatch(
        /\b(deux|two|autre|men|hommes|livres?|books?|scattered|cuisine|kitchen)\b|éparpill/i
      );
    } finally {
      unwire();
    }
  });

  it('keeps a short guarded detail from the local reformulator', async () => {
    const unwire = wireMotion(NIGHT_DESCRIPTION, {
      reformulate: async () => 'Il regarde son téléphone.',
    });
    try {
      vision('motion', { motionScore: 0.4, meanLuma: 60 });
      await settle(1);
      expect(sent).toEqual([
        '🎥 Du mouvement devant la caméra, peut-être une personne. Il regarde son téléphone.',
      ]);
    } finally {
      unwire();
    }
  });
});

describe('semantic camera alerts at night', () => {
  it('a flicker loss/re-entry of the person at home sends nothing at night', async () => {
    const unwire = wireSemanticVisionReaction({
      cwd: tmp,
      now: () => clock,
      timeZone: TZ,
    } as Parameters<typeof wireSemanticVisionReaction>[0]);
    try {
      vision('person_entered', { occupancyCount: 1 });
      await settle(1);
      const afterArrival = sent.length; // a first arrival with nobody before may alert
      clock += 60_000;
      vision('person_lost', {});
      await settle(2);
      clock += 20_000;
      vision('person_entered', { occupancyCount: 1 });
      await settle(3);
      vision('drowsy', {});
      await settle(4);
      expect(sent.length).toBe(afterArrival);
    } finally {
      unwire();
    }
  });

  it('daytime semantic alerts are unchanged', async () => {
    clock = DAY;
    const unwire = wireSemanticVisionReaction({
      cwd: tmp,
      now: () => clock,
      timeZone: TZ,
    } as Parameters<typeof wireSemanticVisionReaction>[0]);
    try {
      vision('person_entered', { occupancyCount: 1 });
      await settle(1);
      vision('person_lost', {});
      await settle(2);
      expect(sent).toHaveLength(2);
    } finally {
      unwire();
    }
  });
});
