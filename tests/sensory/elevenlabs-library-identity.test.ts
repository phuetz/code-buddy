/**
 * La bibliothèque payée ne doit pas figer la première synthèse d'une phrase
 * quand la voix, le modèle ou la langue diffèrent. Les entrées anciennes,
 * sans modèle ni langue, restent lisibles.
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ElevenLabsVoiceLibrary,
  publishToVoiceLibrary,
  resetVoiceLibrary,
} from '../../src/sensory/elevenlabs-library.js';

const VOICE_A = 'elevenlabs:voice-a';
const VOICE_B = 'elevenlabs:voice-b';
let dir: string;
let src: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-id-'));
  src = join(dir, 'fresh.wav');
  writeFileSync(src, 'RIFFfirst');
  resetVoiceLibrary();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetVoiceLibrary();
});

function files(): string[] {
  const parsed = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as {
    entries?: { file: string; model?: string; language?: string; text?: string }[];
  };
  return (parsed.entries ?? []).map((entry) => entry.file);
}

describe('identité voix + modèle + langue', () => {
  it('publie un second modèle de la même phrase au lieu de garder le premier', () => {
    expect(publishToVoiceLibrary('Bonjour.', VOICE_A, src, dir, { model: 'eleven_multilingual_v2' })).not.toBeNull();
    writeFileSync(src, 'RIFFsecond');
    const second = publishToVoiceLibrary('Bonjour.', VOICE_A, src, dir, { model: 'eleven_v4', language: 'fr' });
    expect(second).not.toBeNull();
    expect(new Set(files()).size).toBe(2);
    const lib = new ElevenLabsVoiceLibrary({ dir });
    const v2 = lib.lookup('Bonjour.', { voice: VOICE_A, model: 'eleven_multilingual_v2' });
    const v4 = lib.lookup('Bonjour.', { voice: VOICE_A, model: 'eleven_v4', language: 'fr' });
    expect(v2?.file).not.toBe(v4?.file);
    expect(v4?.model).toBe('eleven_v4');
    expect(v4?.language).toBe('fr');
  });

  it('sans identité (moteur local) rend la première rendition ; une voix précise ne rend que la sienne', () => {
    publishToVoiceLibrary('Salut.', VOICE_A, src, dir);
    writeFileSync(src, 'RIFFother');
    publishToVoiceLibrary('Salut.', VOICE_B, src, dir);
    const lib = new ElevenLabsVoiceLibrary({ dir });
    // Pocket ou Piper ne demandent aucune voix payée : la banque reste un
    // repli commun, comme avant les identités (première rendition de l'index).
    expect(lib.lookup('Salut.')?.file).toBe(join(dir, files()[0] ?? 'missing'));
    expect(lib.lookup('Salut.', { voice: VOICE_B })?.file).toBe(join(dir, files().at(-1) ?? 'missing'));
    expect(lib.lookup('Salut.', { voice: 'elevenlabs:voice-c' })).toBeNull();
  });

  it('lit modèle et langue dans une voix de cache passée en identité ; la voix de cache prime', () => {
    publishToVoiceLibrary('Prime.', VOICE_A, src, dir, { model: 'eleven_v4', language: 'fr' });
    const lib = new ElevenLabsVoiceLibrary({ dir });
    const v4fr = `${VOICE_A}:model=eleven_v4:format=pcm_24000:language=fr:settings=x`;
    expect(lib.lookup('Prime.', { voice: v4fr })?.model).toBe('eleven_v4');
    expect(lib.lookup('Prime.', { voice: `${VOICE_A}:model=eleven_v4:format=pcm_24000` })).toBeNull();
    // Champ explicite contraire : le modèle porté par la voix de cache gagne,
    // même règle que pour les lignes de l'index.
    expect(lib.lookup('Prime.', { voice: v4fr, model: 'eleven_multilingual_v2' })?.model).toBe('eleven_v4');
  });

  it('relit une entrée ancienne sans modèle, et ne la remplace pas', () => {
    const legacyName = 'legacy.wav';
    writeFileSync(join(dir, legacyName), 'RIFFlegacy');
    const before = {
      voice: VOICE_A,
      count: 1,
      entries: [{ key: 'old', text: 'Déjà payé.', voice: VOICE_A, file: legacyName }],
    };
    writeFileSync(join(dir, 'index.json'), JSON.stringify(before));
    const lib = new ElevenLabsVoiceLibrary({ dir });
    expect(lib.lookup('Déjà payé.')?.file).toBe(join(dir, legacyName));
    expect(lib.lookup('Déjà payé.', { voice: VOICE_A, model: 'eleven_flash_v2_5' })?.file).toBe(
      join(dir, legacyName),
    );
    writeFileSync(src, 'RIFFnew');
    expect(publishToVoiceLibrary('Déjà payé.', VOICE_A, src, dir, { model: 'eleven_v4' })).not.toBeNull();
    const after = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as {
      entries: { file: string; model?: string }[];
    };
    expect(after.entries[0]).toEqual(before.entries[0]);
    expect(after.entries).toHaveLength(2);
    const again = new ElevenLabsVoiceLibrary({ dir });
    expect(again.lookup('Déjà payé.', { voice: VOICE_A, model: 'eleven_v4' })?.model).toBe('eleven_v4');
    expect(again.lookup('Déjà payé.')?.file).toBe(join(dir, legacyName));
  });

  it('ne rend pas le clip d’un autre modèle', () => {
    publishToVoiceLibrary('Seul.', VOICE_A, src, dir, { model: 'eleven_v4' });
    const lib = new ElevenLabsVoiceLibrary({ dir });
    expect(lib.lookup('Seul.', { voice: VOICE_A, model: 'eleven_multilingual_v2' })).toBeNull();
    expect(lib.lookup('Seul.', { voice: VOICE_A, model: 'eleven_v4' })).not.toBeNull();
  });

  it('ne sert pas un clip de production v2 quand on demande v4', () => {
    const name = 'paid.wav';
    writeFileSync(join(dir, name), 'RIFFv2');
    const cacheVoice = 'elevenlabs:abc:model=eleven_multilingual_v2:format=pcm_24000';
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      entries: [{ key: 'old', text: 'Bonjour.', voice: cacheVoice, file: name }],
    }));
    const lib = new ElevenLabsVoiceLibrary({ dir });
    expect(lib.lookup('Bonjour.', { model: 'eleven_v4' })).toBeNull();
    expect(lib.lookup('Bonjour.', { model: 'eleven_multilingual_v2' })?.file).toBe(join(dir, name));
    expect(lib.lookup('Bonjour.', { voice: 'elevenlabs:abc', model: 'eleven_multilingual_v2' })?.file).toBe(
      join(dir, name),
    );
    const onDisk = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as {
      entries: { voice?: string; model?: string }[];
    };
    expect(onDisk.entries[0]?.voice).toBe(cacheVoice);
    expect(onDisk.entries[0]?.model).toBeUndefined();
  });

  it('reconnaît une republication du même clip de cache comme déjà payée', () => {
    const name = 'paid.wav';
    writeFileSync(join(dir, name), 'RIFFv2');
    const cacheVoice = 'elevenlabs:abc:model=eleven_multilingual_v2:format=pcm_24000';
    writeFileSync(join(dir, 'index.json'), JSON.stringify({
      entries: [{ key: 'old', text: 'Déjà.', voice: cacheVoice, file: name }],
    }));
    expect(publishToVoiceLibrary('Déjà.', cacheVoice, src, dir)).toBeNull();
    const after = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { entries: unknown[] };
    expect(after.entries).toHaveLength(1);
  });
});
