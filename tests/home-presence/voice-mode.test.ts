import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_VOICE_SETTINGS,
  SilenceLatch,
  createAlexaSeriesProbe,
  decideVoiceOutput,
  isInQuietHours,
  isSilenceCommand,
  loadVoiceSettings,
  type VoiceDecisionInput,
} from '../../src/home-presence/index.js';

// 18 h, heure locale de la machine de test : hors des heures calmes par défaut.
const EVENING = new Date(2026, 9, 26, 18, 0, 0).getTime();
const NIGHT = new Date(2026, 9, 26, 23, 30, 0).getTime();

function input(over: Partial<VoiceDecisionInput> = {}): VoiceDecisionInput {
  return {
    presence: 'home',
    settings: { ...DEFAULT_VOICE_SETTINGS, boseEnabled: true },
    now: EVENING,
    silenced: false,
    alexaSeriesActive: false,
    ...over,
  };
}

describe('decideVoiceOutput — chaque raison', () => {
  it('ok : à la maison, interrupteur ouvert, hors heures calmes → Bose', () => {
    expect(decideVoiceOutput(input())).toMatchObject({
      mode: 'maison',
      playOnBose: true,
      reason: 'ok',
      replyStyle: 'normal',
      voiceTarget: 'bose',
    });
  });

  it("l'interrupteur est FERMÉ par défaut", () => {
    expect(DEFAULT_VOICE_SETTINGS.boseEnabled).toBe(false);
    expect(decideVoiceOutput(input({ settings: DEFAULT_VOICE_SETTINGS }))).toMatchObject({
      playOnBose: false,
      reason: 'switch_off',
      voiceTarget: 'telephone',
    });
  });

  it('dehors : réponses courtes, voix dans le téléphone, rien sur les Bose', () => {
    expect(decideVoiceOutput(input({ presence: 'away' }))).toMatchObject({
      mode: 'dehors',
      playOnBose: false,
      reason: 'presence_away',
      replyStyle: 'court',
      voiceTarget: 'telephone',
    });
  });

  it('emploie un nom neutre ou le nom explicitement configuré', () => {
    const previous = process.env.CODEBUDDY_PRESENCE_USER_NAME;
    try {
      delete process.env.CODEBUDDY_PRESENCE_USER_NAME;
      expect(decideVoiceOutput(input({ presence: 'away' })).explanation).toContain("l'utilisateur est dehors");
      process.env.CODEBUDDY_PRESENCE_USER_NAME = 'Camille';
      expect(decideVoiceOutput(input({ presence: 'away' })).explanation).toContain('Camille est dehors');
      expect(decideVoiceOutput(input({ settings: DEFAULT_VOICE_SETTINGS })).explanation).toContain('réglage de Camille');
      expect(decideVoiceOutput(input({ silenced: true })).explanation).toContain('Camille a demandé le silence');
    } finally {
      if (previous === undefined) delete process.env.CODEBUDDY_PRESENCE_USER_NAME;
      else process.env.CODEBUDDY_PRESENCE_USER_NAME = previous;
    }
  });

  it('inconnu : traité comme « pas à la maison », aucun son', () => {
    expect(decideVoiceOutput(input({ presence: 'inconnu' }))).toMatchObject({
      mode: 'inconnu',
      playOnBose: false,
      reason: 'presence_unknown',
      voiceTarget: 'telephone',
    });
  });

  it('série Alexa possible : aucun son', () => {
    expect(decideVoiceOutput(input({ alexaSeriesActive: true }))).toMatchObject({
      playOnBose: false,
      reason: 'alexa_series',
      voiceTarget: 'aucune',
    });
  });

  it('heures calmes : rien la nuit', () => {
    expect(decideVoiceOutput(input({ now: NIGHT }))).toMatchObject({
      playOnBose: false,
      reason: 'quiet_hours',
    });
  });

  it('« silence » demandé : rien sur les Bose', () => {
    expect(decideVoiceOutput(input({ silenced: true }))).toMatchObject({
      playOnBose: false,
      reason: 'silence_requested',
    });
  });

  it('donne toujours une explication en français', () => {
    for (const presence of ['home', 'away', 'inconnu'] as const) {
      expect(decideVoiceOutput(input({ presence })).explanation.length).toBeGreaterThan(5);
    }
  });
});

describe('isInQuietHours', () => {
  const q = { start: '22:00', end: '08:00' };
  it('traverse minuit', () => {
    expect(isInQuietHours(new Date(2026, 9, 26, 23, 0).getTime(), q)).toBe(true);
    expect(isInQuietHours(new Date(2026, 9, 26, 7, 59).getTime(), q)).toBe(true);
    expect(isInQuietHours(new Date(2026, 9, 26, 8, 0).getTime(), q)).toBe(false);
    expect(isInQuietHours(new Date(2026, 9, 26, 21, 59).getTime(), q)).toBe(false);
  });
  it('plage dans la journée', () => {
    const sieste = { start: '13:00', end: '14:30' };
    expect(isInQuietHours(new Date(2026, 9, 26, 13, 30).getTime(), sieste)).toBe(true);
    expect(isInQuietHours(new Date(2026, 9, 26, 15, 0).getTime(), sieste)).toBe(false);
  });
});

describe('silence', () => {
  it('reconnaît le mot « silence » et ses variantes, pas une phrase qui le contient', () => {
    for (const t of ['silence', 'Silence !', 'chut', 'Tais-toi.', 'stop la voix']) {
      expect(isSilenceCommand(t)).toBe(true);
    }
    for (const t of ['le silence des agneaux est un film', 'continue', '']) {
      expect(isSilenceCommand(t)).toBe(false);
    }
  });

  it('le verrou tient la durée demandée, puis se lève ; « parle » le lève avant', () => {
    const latch = new SilenceLatch();
    latch.silence(EVENING, 30 * 60_000);
    expect(latch.isSilenced(EVENING + 29 * 60_000)).toBe(true);
    expect(latch.isSilenced(EVENING + 31 * 60_000)).toBe(false);
    latch.silence(EVENING, 30 * 60_000);
    latch.resume();
    expect(latch.isSilenced(EVENING + 60_000)).toBe(false);
  });
});

describe('loadVoiceSettings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-presence-voix-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('sans fichier : interrupteur fermé, heures calmes 22:00-08:00', () => {
    expect(loadVoiceSettings(join(dir, 'absent.json'))).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(DEFAULT_VOICE_SETTINGS.quietHours).toEqual({ start: '22:00', end: '08:00' });
  });

  it("lit l'interrupteur et les heures calmes réglés par Auteur", () => {
    const f = join(dir, 'presence.json');
    writeFileSync(
      f,
      JSON.stringify({ voixSurBose: true, heuresCalmes: { debut: '21:30', fin: '09:00' } })
    );
    expect(loadVoiceSettings(f)).toEqual({
      boseEnabled: true,
      quietHours: { start: '21:30', end: '09:00' },
    });
  });

  it('fichier illisible : on retombe sur la valeur sûre (interrupteur fermé)', () => {
    const f = join(dir, 'presence.json');
    writeFileSync(f, '{ pas du json');
    expect(loadVoiceSettings(f).boseEnabled).toBe(false);
  });

  it('heures mal écrites : heures calmes par défaut gardées', () => {
    const f = join(dir, 'presence.json');
    writeFileSync(
      f,
      JSON.stringify({ voixSurBose: true, heuresCalmes: { debut: '25h', fin: '9' } })
    );
    expect(loadVoiceSettings(f)).toEqual({
      boseEnabled: true,
      quietHours: DEFAULT_VOICE_SETTINGS.quietHours,
    });
  });
});

describe('createAlexaSeriesProbe', () => {
  let dir: string;
  let proc: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-presence-alexa-'));
    proc = join(dir, 'proc');
    mkdirSync(join(proc, '101'), { recursive: true });
    writeFileSync(join(proc, '101', 'cmdline'), 'node\0server.js\0');
    mkdirSync(join(proc, 'self'), { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rien ne tourne : pas de série', () => {
    const probe = createAlexaSeriesProbe({
      lockPath: join(dir, 'alexa-serie.lock'),
      procDir: proc,
    });
    expect(probe()).toEqual({ active: false, why: 'aucun_signal' });
  });

  it('le verrou posé : série', () => {
    const lock = join(dir, 'alexa-serie.lock');
    writeFileSync(lock, '');
    expect(createAlexaSeriesProbe({ lockPath: lock, procDir: proc })()).toEqual({
      active: true,
      why: 'verrou',
    });
  });

  it('dialoguer.py en cours : série', () => {
    mkdirSync(join(proc, '202'));
    writeFileSync(
      join(proc, '202', 'cmdline'),
      'python3\0/x/20261025-dialogue-alexa/dialoguer.py\0--conversation\0jeu\0'
    );
    expect(createAlexaSeriesProbe({ lockPath: join(dir, 'l'), procDir: proc })()).toEqual({
      active: true,
      why: 'dialoguer_py',
    });
  });

  it('sonde impossible : on suppose une série (aucun son)', () => {
    const probe = createAlexaSeriesProbe({
      lockPath: join(dir, 'l'),
      procDir: join(dir, 'pas-de-proc'),
    });
    expect(probe()).toEqual({ active: true, why: 'sonde_en_erreur' });
  });
});
