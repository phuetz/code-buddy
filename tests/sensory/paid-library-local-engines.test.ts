/**
 * La banque payée ElevenLabs passe AVANT tout moteur. Un moteur local
 * (Pocket, Piper) ne demande aucune voix ElevenLabs : il doit relire la
 * première rendition de la phrase, comme avant le correctif d'identité.
 * Le chemin ElevenLabs, lui, ne relit que le modèle demandé. Aucun appel
 * réseau : `fetch` est simulé, Pocket et Piper aussi.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const synthesizePocketWav = vi.hoisted(() => vi.fn(async () => false));
const synthesizeTextToSpeech = vi.hoisted(() =>
  vi.fn(async () => ({ success: false, error: 'piper simulé indisponible' })),
);

vi.mock('../../src/voice/local-tts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/voice/local-tts.js')>()),
  synthesizePocketWav,
}));
vi.mock('../../src/tools/text-to-speech-tool.js', () => ({ synthesizeTextToSpeech }));
// Cache TTS neutre plutôt que CODEBUDDY_TTS_CACHE=false : cette variable
// court-circuite tout le chemin à cache, banque payée comprise, et le test
// ne prouverait plus rien.
vi.mock('../../src/sensory/tts-cache.js', () => ({
  getTtsCache: () => ({ lookup: () => null, store: () => undefined }),
}));

import { resetVoiceLibrary } from '../../src/sensory/elevenlabs-library.js';
import { __voiceAudioPlayerTest } from '../../src/sensory/voice-loop.js';

const ENV_KEYS = [
  'CODEBUDDY_HOME',
  'CODEBUDDY_TTS_CACHE',
  'CODEBUDDY_TTS_LIBRARY',
  'CODEBUDDY_TTS_LIBRARY_DIR',
  'CODEBUDDY_TTS_VOICE',
  'CODEBUDDY_POCKET_URL',
  'CODEBUDDY_ELEVENLABS_MODEL',
  'CODEBUDDY_ELEVENLABS_LANGUAGE',
  'ELEVENLABS_API_KEY',
] as const;

const PHRASE = 'Bonjour, je suis là.';
let dir: string;
let saved: Record<string, string | undefined>;
const played: string[] = [];

function writeLibrary(entries: Array<{ voice: string; file: string; model?: string }>): void {
  for (const entry of entries) writeFileSync(join(dir, entry.file), Buffer.alloc(64, 1));
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    voice: entries[0]?.voice,
    count: entries.length,
    entries: entries.map((entry, index) => ({ key: `k${index}`, text: PHRASE, ...entry })),
  }));
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  dir = mkdtempSync(join(tmpdir(), 'paid-local-'));
  process.env.CODEBUDDY_TTS_LIBRARY_DIR = dir;
  process.env.CODEBUDDY_HOME = join(dir, 'home');
  // Injoignable : un Pocket réel ne doit jamais répondre à ce test.
  process.env.CODEBUDDY_POCKET_URL = 'http://127.0.0.1:9';
  synthesizePocketWav.mockClear();
  synthesizeTextToSpeech.mockClear();
  resetVoiceLibrary();
});

afterEach(() => {
  for (const file of played.splice(0)) if (existsSync(file)) unlinkSync(file);
  vi.unstubAllGlobals();
  resetVoiceLibrary();
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

async function speak(engine: 'pocket' | 'piper' | 'elevenlabs', voice?: string): Promise<string> {
  const synth = __voiceAudioPlayerTest.makeDefaultSynth(voice, undefined, engine);
  const wav = await synth(PHRASE).catch((err: unknown) => `THREW:${String(err)}`);
  if (!wav.startsWith('THREW:')) played.push(wav);
  return wav;
}

describe('banque payée et moteurs locaux', () => {
  it.each([
    ['pocket', undefined],
    ['piper', 'fr'],
  ] as const)('moteur %s + banque payée → copie de la banque, aucun moteur appelé', async (engine, voice) => {
    writeLibrary([{ voice: 'elevenlabs:abc', file: 'paid.wav' }]);
    const wav = await speak(engine, voice);
    expect(wav).toContain('cb-voicelib-');
    expect(synthesizePocketWav).not.toHaveBeenCalled();
    expect(synthesizeTextToSpeech).not.toHaveBeenCalled();
  });

  it('moteur local + deux renditions → la première de l’index, comme la base', async () => {
    writeLibrary([
      { voice: 'elevenlabs:abc:model=eleven_flash_v2_5:format=pcm_24000', file: 'flash.wav' },
      { voice: 'elevenlabs:abc', file: 'v2.wav', model: 'eleven_multilingual_v2' },
    ]);
    writeFileSync(join(dir, 'flash.wav'), Buffer.alloc(64, 7));
    const wav = await speak('pocket');
    expect(wav).toContain('cb-voicelib-');
    expect(readFileSync(wav)[0]).toBe(7);
    expect(synthesizePocketWav).not.toHaveBeenCalled();
  });

  it('moteur local sans phrase payée → le moteur local parle', async () => {
    writeLibrary([{ voice: 'elevenlabs:abc', file: 'paid.wav' }]);
    const synth = __voiceAudioPlayerTest.makeDefaultSynth(undefined, undefined, 'pocket');
    await expect(synth('Une autre phrase.')).rejects.toThrow('Pocket TTS synthesis failed');
    expect(synthesizePocketWav).toHaveBeenCalledTimes(1);
  });
});

describe('banque payée et chemin ElevenLabs', () => {
  function pcm(): Response {
    return new Response(Buffer.alloc(4_800, 2), { status: 200 });
  }

  beforeEach(() => {
    process.env.CODEBUDDY_TTS_VOICE = 'elevenlabs:abc';
    process.env.ELEVENLABS_API_KEY = 'test-key';
  });

  it('même voix et même modèle → banque, aucun appel réseau', async () => {
    writeLibrary([
      { voice: 'elevenlabs:abc:model=eleven_multilingual_v2:format=pcm_24000', file: 'v2.wav' },
    ]);
    process.env.CODEBUDDY_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
    const fetchImpl = vi.fn(async () => pcm());
    vi.stubGlobal('fetch', fetchImpl);
    const wav = await speak('elevenlabs');
    expect(wav).toContain('cb-voicelib-');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('langue d’environnement avec v2 → la banque v2 sert toujours (v2 ne reçoit pas la langue)', async () => {
    writeLibrary([
      { voice: 'elevenlabs:abc:model=eleven_multilingual_v2:format=pcm_24000:settings=x:lang=fr', file: 'v2.wav' },
    ]);
    process.env.CODEBUDDY_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
    process.env.CODEBUDDY_ELEVENLABS_LANGUAGE = 'fr';
    const fetchImpl = vi.fn(async () => pcm());
    vi.stubGlobal('fetch', fetchImpl);
    expect(await speak('elevenlabs')).toContain('cb-voicelib-');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('autre modèle demandé → pas la banque v2, la synthèse simulée part', async () => {
    writeLibrary([
      { voice: 'elevenlabs:abc:model=eleven_multilingual_v2:format=pcm_24000', file: 'v2.wav' },
    ]);
    process.env.CODEBUDDY_ELEVENLABS_MODEL = 'eleven_v4';
    const fetchImpl = vi.fn(async () => pcm());
    vi.stubGlobal('fetch', fetchImpl);
    const wav = await speak('elevenlabs');
    expect(wav).not.toContain('cb-voicelib-');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('autre voix ElevenLabs demandée → pas la banque d’une autre voix', async () => {
    writeLibrary([
      { voice: 'elevenlabs:zzz:model=eleven_multilingual_v2:format=pcm_24000', file: 'other.wav' },
    ]);
    process.env.CODEBUDDY_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
    const fetchImpl = vi.fn(async () => pcm());
    vi.stubGlobal('fetch', fetchImpl);
    expect(await speak('elevenlabs')).not.toContain('cb-voicelib-');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
