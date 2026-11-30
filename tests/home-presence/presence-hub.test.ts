import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const spawnSpy = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      spawnSpy(...args);
      return real.spawn(...args);
    },
  };
});

import {
  DEFAULT_VOICE_SETTINGS,
  PresenceHub,
  handlePresenceMessage,
  isPresenceEnabled,
  shortenForAway,
} from '../../src/home-presence/index.js';

const T0 = new Date(2026, 9, 26, 18, 0, 0).getTime();
const HOME = { lat: 45.7578, lon: 4.832, radiusM: 150 };

function hub(over: Partial<ConstructorParameters<typeof PresenceHub>[0]> = {}) {
  return new PresenceHub({
    zone: HOME,
    settings: { ...DEFAULT_VOICE_SETTINGS, boseEnabled: true },
    alexaProbe: () => ({ active: false, why: 'aucun_signal' }),
    ...over,
  });
}

describe('isPresenceEnabled', () => {
  it('opt-in strict', () => {
    expect(isPresenceEnabled({})).toBe(false);
    expect(isPresenceEnabled({ CODEBUDDY_PRESENCE: '1' })).toBe(false);
    expect(isPresenceEnabled({ CODEBUDDY_PRESENCE: 'true' })).toBe(true);
  });
});

describe('handlePresenceMessage (contrat proposé bmp.presence / bmp.voice.*)', () => {
  it('bmp.presence home → ack, et la décision devient « Bose »', () => {
    const h = hub();
    const reply = handlePresenceMessage(
      h,
      'bmp.presence',
      { state: 'home', capturedAt: new Date(T0).toISOString() },
      T0
    );
    expect(reply).toEqual({ type: 'bmp.presence.ack', payload: { state: 'home' } });
    expect(h.decide(T0)).toMatchObject({ playOnBose: true, reason: 'ok' });
  });

  it('refuse un état inconnu, une date future ou trop vieille', () => {
    const h = hub();
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(
      handlePresenceMessage(h, 'bmp.presence', { state: 'garage', capturedAt: iso(T0) }, T0)
    ).toEqual({
      type: 'bmp.presence.rejected',
      payload: { reason: 'invalid_state' },
    });
    expect(
      handlePresenceMessage(
        h,
        'bmp.presence',
        { state: 'home', capturedAt: iso(T0 + 5 * 60_000) },
        T0
      )
    ).toEqual({
      type: 'bmp.presence.rejected',
      payload: { reason: 'captured_in_future' },
    });
    expect(
      handlePresenceMessage(
        h,
        'bmp.presence',
        { state: 'home', capturedAt: iso(T0 - 11 * 60_000) },
        T0
      )
    ).toEqual({
      type: 'bmp.presence.rejected',
      payload: { reason: 'too_old' },
    });
    expect(h.decide(T0).reason).toBe('presence_unknown');
  });

  it('bmp.voice.silence coupe les Bose, bmp.voice.resume les rend', () => {
    const h = hub();
    handlePresenceMessage(
      h,
      'bmp.presence',
      { state: 'home', capturedAt: new Date(T0).toISOString() },
      T0
    );
    expect(handlePresenceMessage(h, 'bmp.voice.silence', { minutes: 30 }, T0)).toEqual({
      type: 'bmp.voice.silenced',
      payload: { until: new Date(T0 + 30 * 60_000).toISOString() },
    });
    expect(h.decide(T0 + 60_000).reason).toBe('silence_requested');
    handlePresenceMessage(h, 'bmp.voice.resume', {}, T0 + 2 * 60_000);
    expect(h.decide(T0 + 2 * 60_000).reason).toBe('ok');
  });

  it('le mot « silence » dit dans la conversation coupe aussi', () => {
    const h = hub();
    h.observeSignal('home', 'phone', T0, T0);
    expect(h.observeUserText('Silence !', T0)).toBe(true);
    expect(h.decide(T0).reason).toBe('silence_requested');
  });

  it('ignore un type qui ne le concerne pas', () => {
    expect(handlePresenceMessage(hub(), 'bmp.location.update', {}, T0)).toBeNull();
  });

  it('une position (contrat bmp.location du lot jumeau) dans la zone → maison', () => {
    const h = hub();
    h.observePosition(
      { lat: HOME.lat, lon: HOME.lon, accuracyM: 15, capturedAt: T0, expiresAt: T0 + 3_600_000 },
      T0
    );
    expect(h.decide(T0).mode).toBe('maison');
    h.clearLocation(T0);
    expect(h.decide(T0).mode).toBe('inconnu');
  });
});

describe('shortenForAway', () => {
  it('garde deux phrases au plus et coupe proprement', () => {
    const t = 'Première phrase. Deuxième phrase ! Troisième phrase ? Quatrième.';
    expect(shortenForAway(t)).toBe('Première phrase. Deuxième phrase !');
    expect(shortenForAway('x'.repeat(500)).length).toBeLessThanOrEqual(201);
  });
});

describe('PresenceHub.speak — fichier audio, JAMAIS de lecture', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-presence-speak-'));
    spawnSpy.mockClear();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeSynth(calls: string[]) {
    return async (text: string) => {
      calls.push(text);
      const f = join(dir, `synth-${calls.length}.ogg`);
      writeFileSync(f, 'OggS-faux');
      return f;
    };
  }

  it('à la maison : un fichier + « jouer sur les Bose : oui »', async () => {
    const calls: string[] = [];
    const h = hub({ synthesize: fakeSynth(calls), outDir: join(dir, 'sortie') });
    h.observeSignal('home', 'phone', T0, T0);
    const out = await h.speak('Bonsoir Auteur. Le banc est vert. Tout va bien. Bonne soirée.', T0);
    expect(out).toMatchObject({ playOnBose: true, reason: 'ok', voiceTarget: 'bose' });
    expect(calls).toEqual(['Bonsoir Auteur. Le banc est vert. Tout va bien. Bonne soirée.']);
    expect(readdirSync(join(dir, 'sortie'))).toHaveLength(1);
    expect(out.audioPath && statSync(out.audioPath).isFile()).toBe(true);
    if (process.platform !== 'win32') expect(statSync(out.audioPath!).mode & 0o077).toBe(0);
  });

  it('dehors : texte raccourci, fichier pour le téléphone, Bose : non', async () => {
    const calls: string[] = [];
    const h = hub({ synthesize: fakeSynth(calls), outDir: join(dir, 'sortie') });
    h.observeSignal('away', 'phone', T0, T0);
    const out = await h.speak('Bonsoir Auteur. Le banc est vert. Tout va bien. Bonne soirée.', T0);
    expect(out).toMatchObject({
      playOnBose: false,
      reason: 'presence_away',
      voiceTarget: 'telephone',
    });
    expect(calls).toEqual(['Bonsoir Auteur. Le banc est vert.']);
  });

  it('série Alexa : aucune synthèse, aucun fichier', async () => {
    const calls: string[] = [];
    const h = hub({
      synthesize: fakeSynth(calls),
      outDir: join(dir, 'sortie'),
      alexaProbe: () => ({ active: true, why: 'dialoguer_py' }),
    });
    h.observeSignal('home', 'phone', T0, T0);
    const out = await h.speak('Bonsoir.', T0);
    expect(out).toMatchObject({ playOnBose: false, reason: 'alexa_series', audioPath: null });
    expect(calls).toEqual([]);
  });

  it('le module ne lance jamais un lecteur audio (aplay, paplay, pw-play, ffplay…)', async () => {
    const h = hub({ synthesize: fakeSynth([]), outDir: join(dir, 'sortie') });
    h.observeSignal('home', 'phone', T0, T0);
    await h.speak('Bonsoir.', T0);
    const players = /^(aplay|paplay|pw-play|pw-cat|ffplay|mpv|mplayer|play|cvlc|vlc)$/;
    for (const call of spawnSpy.mock.calls) {
      expect(String(call[0]).split('/').pop()).not.toMatch(players);
    }
  });
});
