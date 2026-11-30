/**
 * language_code n'est envoyé qu'aux modèles ElevenLabs qui l'acceptent.
 * multilingual_v2 le refuse. Aucun appel réseau : fetch est simulé.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsProvider } from '../../src/talk-mode/providers/elevenlabs.js';
import {
  requestElevenLabsSpeech,
  requestElevenLabsSpeechStream,
} from '../../src/talk-mode/providers/elevenlabs-client.js';
import { elevenLabsLanguageField } from '../../src/talk-mode/providers/elevenlabs-language.js';
import { synthesizeElevenLabsPcm24k } from '../../src/voice/elevenlabs-voice.js';
import { resolveElevenLabsCacheVoice } from '../../src/voice/local-tts.js';

function fetchOk(): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/voices')) return new Response('{}', { status: 500 });
    return new Response(Buffer.from('AUDI'), {
      status: 200,
      headers: { 'character-cost': '4' },
    });
  }) as unknown as typeof fetch;
}

function bodyOf(fetchImpl: typeof fetch): Record<string, unknown> {
  const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((entry) =>
    String(entry[0]).includes('/text-to-speech/'),
  );
  const init = call?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
}

describe('elevenLabsLanguageField', () => {
  it('accepte un code ISO sur v4 et flash, pas sur multilingual_v2 ni un libellé', () => {
    expect(elevenLabsLanguageField('eleven_v4', 'FR')).toBe('fr');
    expect(elevenLabsLanguageField('eleven_flash_v2_5', 'fr')).toBe('fr');
    expect(elevenLabsLanguageField('eleven_turbo_v2_5', 'en')).toBe('en');
    expect(elevenLabsLanguageField('eleven_turbo_v2_5', 'eng')).toBeUndefined();
    expect(elevenLabsLanguageField('eleven_multilingual_v2', 'fr')).toBeUndefined();
    expect(elevenLabsLanguageField('eleven_flash_v2', 'fr')).toBeUndefined();
    expect(elevenLabsLanguageField('eleven_monolingual_v1', 'fr')).toBeUndefined();
    expect(elevenLabsLanguageField('eleven_v4', 'french')).toBeUndefined();
    expect(elevenLabsLanguageField('eleven_v4', 'fr-FR')).toBeUndefined();
    expect(elevenLabsLanguageField('eleven_v4', '')).toBeUndefined();
  });
});

describe('corps de requête ElevenLabs', () => {
  it('envoie language_code à v4 et l’omet pour multilingual_v2', async () => {
    const v4 = fetchOk();
    await requestElevenLabsSpeech({
      apiKey: 'test-key',
      voiceId: 'voice-1',
      text: 'Bonjour.',
      modelId: 'eleven_v4',
      languageCode: 'fr',
      fetchImpl: v4,
    });
    expect(bodyOf(v4)).toMatchObject({ text: 'Bonjour.', model_id: 'eleven_v4', language_code: 'fr' });

    const v2 = fetchOk();
    await requestElevenLabsSpeech({
      apiKey: 'test-key',
      voiceId: 'voice-1',
      text: 'Bonjour.',
      modelId: 'eleven_multilingual_v2',
      languageCode: 'fr',
      fetchImpl: v2,
    });
    expect(bodyOf(v2).language_code).toBeUndefined();
    expect(bodyOf(v2).model_id).toBe('eleven_multilingual_v2');
  });

  it('omet language_code du flux quand le modèle le refuse', async () => {
    const fetchImpl = fetchOk();
    await requestElevenLabsSpeechStream({
      apiKey: 'test-key',
      voiceId: 'voice-1',
      text: 'Bonjour.',
      modelId: 'eleven_multilingual_v2',
      languageCode: 'fr',
      outputFormat: 'pcm_24000',
      fetchImpl,
    });
    expect(bodyOf(fetchImpl).language_code).toBeUndefined();
  });

  it('propage la langue du fournisseur talk-mode seulement si le modèle l’accepte', async () => {
    const fetchImpl = fetchOk();
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const provider = new ElevenLabsProvider();
      await provider.initialize({ settings: { apiKey: 'test-key', modelId: 'eleven_v4', voiceId: 'voice-1' } });
      await provider.synthesize('Bonjour.', { language: 'fr' });
      expect(bodyOf(fetchImpl).language_code).toBe('fr');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('synthèse PCM du robot', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('prend CODEBUDDY_ELEVENLABS_LANGUAGE, et une option explicite gagne', async () => {
    const home = mkdtempSync(join(tmpdir(), 'el-lang-'));
    homes.push(home);
    const fetchImpl = fetchOk();
    const audio = await synthesizeElevenLabsPcm24k('Bonjour.', 'voice-1', {
      ELEVENLABS_API_KEY: 'test-key',
      CODEBUDDY_HOME: home,
      CODEBUDDY_ELEVENLABS_MODEL: 'eleven_flash_v2_5',
      CODEBUDDY_ELEVENLABS_LANGUAGE: 'en',
    }, new AbortController().signal, { fetchImpl });
    expect(audio).not.toBeNull();
    expect(bodyOf(fetchImpl).language_code).toBe('en');

    const override = fetchOk();
    await synthesizeElevenLabsPcm24k('Bonjour.', 'voice-1', {
      ELEVENLABS_API_KEY: 'test-key',
      CODEBUDDY_HOME: home,
      CODEBUDDY_ELEVENLABS_LANGUAGE: 'en',
    }, new AbortController().signal, { fetchImpl: override, languageCode: 'de' });
    expect(bodyOf(override).language_code).toBe('de');
  });

  it('n’ajoute pas la langue à la clé de cache d’un modèle qui la refuse', () => {
    const refused = resolveElevenLabsCacheVoice({
      CODEBUDDY_TTS_VOICE: 'elevenlabs:abc',
      CODEBUDDY_ELEVENLABS_MODEL: 'eleven_multilingual_v2',
      CODEBUDDY_ELEVENLABS_LANGUAGE: 'fr',
    });
    expect(refused).toBe('elevenlabs:abc:model=eleven_multilingual_v2:format=pcm_24000');
    const accepted = resolveElevenLabsCacheVoice({
      CODEBUDDY_TTS_VOICE: 'elevenlabs:abc',
      CODEBUDDY_ELEVENLABS_MODEL: 'eleven_flash_v2_5',
      CODEBUDDY_ELEVENLABS_LANGUAGE: 'fr',
    });
    expect(accepted).toBe('elevenlabs:abc:model=eleven_flash_v2_5:format=pcm_24000:language=fr');
  });
});
