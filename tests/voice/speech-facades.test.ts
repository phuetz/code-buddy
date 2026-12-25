import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ transcribe: vi.fn(), render: vi.fn() }));
vi.mock('../../src/voice/speech-service.js', () => ({
  speechContractEnabled: () => process.env.CODEBUDDY_VOICE_CONTRACT === 'true',
  getSpeechService: () => ({ transcribe: m.transcribe }),
  renderSpeechFile: m.render,
}));
vi.mock('../../src/sensory/conversation-stt.js', () => ({
  getConversationStt: () => ({ transcribe: vi.fn().mockRejectedValue(new Error('legacy STT reached')) }),
}));
vi.mock('../../src/voice/local-tts.js', async importOriginal => ({
  ...await importOriginal(),
  synthesizePocketWav: vi.fn().mockResolvedValue(false),
}));
vi.mock('../../src/voice/voicebox-tts.js', async importOriginal => ({
  ...await importOriginal(), synthesizeVoiceboxWav: vi.fn().mockResolvedValue(false),
}));
vi.mock('../../src/utils/command-exists.js', () => ({ commandExists: () => false }));
import { transcribeWavWithMetadata } from '../../src/sensory/speech-reaction.js';
import { transcribeFileDetailed } from '../../src/voice/local-whisper.js';
import { synthesizeTextToSpeech } from '../../src/tools/text-to-speech-tool.js';
import { synthesizeToOgg } from '../../src/voice/local-tts.js';
import { __voiceAudioPlayerTest, makeVoiceReply } from '../../src/sensory/voice-loop.js';

beforeEach(() => {
  vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', 'true');
  vi.stubEnv('CODEBUDDY_VOICE_CONVERSATION', 'true');
  vi.stubEnv('CODEBUDDY_TTS_ENGINE', 'voicebox');
  vi.stubEnv('CODEBUDDY_TTS_CACHE', 'false');
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());
describe('active facades propagate the common errors intact', () => {
  const cases = [
    ['resident STT', () => transcribeWavWithMetadata('missing.wav')],
    ['note STT', () => transcribeFileDetailed('missing.wav')],
    ['resident TTS', () => __voiceAudioPlayerTest.makeDefaultSynth()('bonjour')],
    ['tool TTS', () => synthesizeTextToSpeech({ text: 'bonjour', provider: 'piper' })],
    ['note TTS', () => synthesizeToOgg('bonjour')],
  ] as const;
  for (const code of ['ALL_ENGINES_FAILED', 'DEADLINE_EXCEEDED', 'CANCELLED']) {
    for (const [name, call] of cases) it(`${name}: ${code}`, async () => {
      const error = Object.assign(new Error(code), { code, attempts: [{ engine: 'piper', status: 'failed' }] });
      m.transcribe.mockRejectedValue(error); m.render.mockRejectedValue(error);
      await expect(call()).rejects.toBe(error);
    });
  }
  it('resident streaming is disabled before any PCM can be played and repeated', () => {
    expect(__voiceAudioPlayerTest.makeRoutedStreamSpeak(Promise.resolve(null), 'voicebox')).toBeUndefined();
  });
  it('STT metadata carries the effective decoder on the resident', async () => {
    m.transcribe.mockResolvedValue({ text: 'bonjour', engine: 'parakeet', attempts: [{ engine: 'parakeet', status: 'ok' }] });
    expect(await transcribeWavWithMetadata('input.wav')).toMatchObject({ text: 'bonjour', engine: 'parakeet', attempts: [{ engine: 'parakeet', status: 'ok' }] });
  });
});

it('the real resident reply loop never retries a phrase after partial playback failure', async () => {
  m.render.mockResolvedValue({ outputPath: '/missing-speech-test/already-played.wav' });
  const play = vi.fn().mockRejectedValue(new Error('partial playback failed'));
  const reply = makeVoiceReply({ voice: 'synthetic.onnx', replyFn: async () => 'Bonjour.', play });
  await reply('Lisa, bonjour.');
  expect(play).toHaveBeenCalledTimes(1);
  expect(m.render).toHaveBeenCalledTimes(1);
});
