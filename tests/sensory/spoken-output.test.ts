import { describe, expect, it } from 'vitest';
import { prepareSpeech } from '../../src/sensory/speech-sanitizer.js';
const options = { now: new Date('2026-11-08T12:00:00Z'), timeZone: 'Europe/Paris' };
describe('shared spoken rendering of real output forms', () => {
  it('says a reminder time', () => expect(prepareSpeech('20:00', options)).toBe('vingt heures'));
  it.each([['2026-11-08', 'aujourd’hui'], ['2026-11-09', 'demain'], ['2026-11-10', 'mardi dix novembre']])('says calendar day %s', (input, expected) => {
    expect(prepareSpeech(input, options)).toBe(expected);
  });
  it('says a monetary amount', () => expect(prepareSpeech('12,50 €', options)).toBe('douze euros et cinquante centimes'));
  it('removes bare URLs while retaining link labels', () => {
    expect(prepareSpeech('Voir [la source](https://exemple.invalid/a). https://exemple.invalid/b', options)).toBe('Voir la source.');
  });
  it('turns a list into short spoken phrases', () => {
    expect(prepareSpeech('## À faire\n- prendre les médicaments à 20:00\n- appeler demain', options)).toBe('À faire. prendre les médicaments à vingt heures. appeler demain');
  });
  it('says the units and range in the real November weather answer', () => {
    const raw = 'Météo à Épinay-sur-Seine (France) : 7°C (ressenti 5°C), nuageux ☁️, vent 5 km/h, humidité 87 %. 2026-11-08 : 4–7°C, brouillard 🌫️ (pluie 0 %)';
    const spoken = prepareSpeech(raw, options)!;
    expect(spoken).toContain('sept degrés');
    expect(spoken).toContain('cinq kilomètres par heure');
    expect(spoken).toContain('entre quatre et sept degrés');
    expect(spoken).toContain('aujourd’hui');
    expect(spoken).not.toMatch(/°|%|\d{4}-\d{2}-\d{2}|☁|🌫|[()]/u);
  });
});

import { renderOutput, resolveOutputMode, SPOKEN_OUTPUT_GUIDANCE } from '../../src/conversation/output-presentation.js';
import { outputPresentationConfig } from '../../src/config/output-presentation.js';
import { runCompanionChannelTurn } from '../../src/channels/companion-channel-turn.js';
import { makeAlexaConversation } from '../../src/sensory/alexa-conversation.js';
import { SpeechService } from '../../src/voice/speech-service.js';

it('leaves the written bytes intact, including whitespace, symbols and URLs', () => {
  const raw = '  ## Météo\r\n- 7°C (20:00) : 2026-11-08 https://exemple.invalid 12,50 € ☁️\n';
  expect(Buffer.from(renderOutput(raw, 'written')).equals(Buffer.from(raw))).toBe(true);
  expect(renderOutput(raw, 'spoken', options)).not.toBe(raw);
});
it('is idempotent across chained voice sinks', () => {
  const raw = 'Le 2026-11-09 à 20:00 (12,50 €), entre 4–7°C. [source](https://exemple.invalid)';
  const once = renderOutput(raw, 'spoken', options);
  expect(renderOutput(once, 'spoken', options)).toBe(once);
});
it('validates output policy and selects by transport metadata', () => {
  expect(resolveOutputMode({ surface: 'telegram' })).toBe('written');
  expect(resolveOutputMode({ surface: 'telegram', voiceInput: true })).toBe('spoken');
  expect(resolveOutputMode({ surface: 'mobile' })).toBe('written');
  expect(resolveOutputMode({ surface: 'cowork' })).toBe('written');
  expect(resolveOutputMode({ surface: 'voice' })).toBe('spoken');
  expect(resolveOutputMode({ surface: 'test', env: { CODEBUDDY_OUTPUT_SPOKEN_SURFACES: 'test' } })).toBe('spoken');
  expect(() => outputPresentationConfig({ CODEBUDDY_OUTPUT_MODE: 'x' })).toThrow();
  expect(() => outputPresentationConfig({ CODEBUDDY_OUTPUT_TIME_ZONE: 'x' })).toThrow();
  expect(() => outputPresentationConfig({ CODEBUDDY_OUTPUT_SPOKEN_MAX_ITEMS: '0' })).toThrow();
});
it('keeps parallel written and spoken companion turns independent and prompts only the spoken turn', async () => {
  const input = [{ role: 'user' as const, content: 'Une heure ?' }];
  const turn = async (voiceInput: boolean) => runCompanionChannelTurn({ apiKey: 'offline', baseUrl: 'http://offline.invalid', model: 'offline', surface: 'telegram', voiceInput,
    env: {}, messages: input, chat: async (messages) => {
      expect(messages.some((message) => message.content === SPOKEN_OUTPUT_GUIDANCE)).toBe(voiceInput);
      return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '**20:00** https://exemple.invalid' } }] };
    } });
  const [written, voice] = await Promise.all([turn(false), turn(true)]);
  expect(written.text).toBe('**20:00** https://exemple.invalid');
  expect(voice.text).toBe(written.text);
  expect(voice.spokenText).toBe('vingt heures');
  expect(written.spokenText).toBeUndefined();
  expect(input).toEqual([{ role: 'user', content: 'Une heure ?' }]);
});
it('keeps Alexa Telegram text and history while publishing/speaking the converted version', async () => {
  const written = '**20:00** https://exemple.invalid';
  const voices: string[] = [], texts: string[] = [], history: string[] = [];
  await makeAlexaConversation({ think: async () => written, voiceActive: async () => true,
    speak: async (text) => { voices.push(text); return true; },
    publish: async (_request, text) => { voices.push(text); },
    telegram: async (text) => { texts.push(text); return true; },
    remember: async (turn) => { history.push(turn.content); },
  }, 'both')({ requete: 'offline', texte: 'une question', source: 'alexa:lisa-maison' });
  expect(voices).toEqual(['vingt heures', 'vingt heures']);
  expect(texts).toEqual([written]);
  expect(history[1]).toBe(written);
});
it('converts before a fake voice adapter sees the TTS request', async () => {
  const heard: string[] = [];
  const fake = async (text: string) => { heard.push(text); return Buffer.from('fake wav'); };
  const unused = async () => { throw new Error('unused'); };
  const service = new SpeechService({ stt: { 'faster-whisper': unused, parakeet: unused }, tts: { piper: fake, pocket: fake, voicebox: fake } }, () => {});
  try { await service.synthesize('À **20:00**, 12,50 € ☁️ https://exemple.invalid', { engine: 'piper' }); }
  finally { service.close(); }
  expect(heard).toEqual(['À vingt heures, douze euros et cinquante centimes']);
});
it('converts timestamp zones, negative temperatures, singular units and Markdown tables', () => {
  expect(renderOutput('2026-11-08T23:00:00Z', 'spoken', options)).toBe('demain à minuit');
  expect(renderOutput('-3–-1°C', 'spoken', options)).toBe('entre moins trois et moins un degré');
  const table = renderOutput('| Nom | Prix |\n|---|---|\n| objet | 12,50 € |', 'spoken', options);
  expect(table).not.toMatch(/[|*#€]/u);
  expect(table).toContain('douze euros et cinquante centimes');
});

it('uses the feminine hour and natural noon and midnight words', () => {
  expect(renderOutput('01:00, 12:00, 00:30, 21:00', 'spoken')).toBe('une heure, midi, minuit trente, vingt et une heures');
});

it.each([
  ['entre 4–7°C', 'entre quatre et sept degrés'],
  ['le 2026-11-08', 'aujourd’hui'],
  ['Le 2026-11-09', 'Demain'],
  ['le 2026-11-10', 'le mardi dix novembre'],
])('évite les articles et prépositions en double : %s', (text, expected) => {
  expect(renderOutput(text, 'spoken', options)).toBe(expected);
  expect(renderOutput(text, 'written', options)).toBe(text);
});
