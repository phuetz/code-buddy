import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ whisper: vi.fn(), parakeet: vi.fn(), voicebox: vi.fn(), pocket: vi.fn(), piper: vi.fn() }));
vi.mock('../../src/voice/speech-adapters.js', () => ({
  createSpeechAdapters: () => ({ stt: { 'faster-whisper': m.whisper, parakeet: m.parakeet }, tts: { voicebox: m.voicebox, pocket: m.pocket, piper: m.piper } }),
}));
import { transcribeWavWithMetadata } from '../../src/sensory/speech-reaction.js';
import { transcribeFileDetailed } from '../../src/voice/local-whisper.js';
import { synthesizeTextToSpeech } from '../../src/tools/text-to-speech-tool.js';
import { synthesizeToOgg } from '../../src/voice/local-tts.js';
import { __voiceAudioPlayerTest } from '../../src/sensory/voice-loop.js';
import { getSpeechService } from '../../src/voice/speech-service.js';

beforeEach(() => {
  vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', 'true');
  vi.stubEnv('CODEBUDDY_TTS_ENGINE', 'voicebox');
  vi.stubEnv('CODEBUDDY_SPEECH_ENGINE', 'parakeet');
  vi.stubEnv('CODEBUDDY_SPEECH_STT_BUDGET_MS', '40');
  vi.stubEnv('CODEBUDDY_SPEECH_TTS_BUDGET_MS', '40');
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());
const cases = [
  ['resident STT', 'stt', (signal?: AbortSignal) => transcribeWavWithMetadata('input.wav', undefined, { signal })],
  ['note STT', 'stt', (signal?: AbortSignal) => transcribeFileDetailed('input.wav', { signal })],
  ['resident TTS', 'tts', (signal?: AbortSignal) => __voiceAudioPlayerTest.makeRoutedSynth()('bonjour', { signal })],
  ['tool TTS', 'tts', (signal?: AbortSignal) => synthesizeTextToSpeech({ text: 'bonjour', signal })],
  ['note TTS', 'tts', (signal?: AbortSignal) => synthesizeToOgg('bonjour', { signal })],
] as const;
describe('the real common service behind each active facade', () => {
  for (const [name, operation, call] of cases) {
    it(`${name}: all failures carry the identical chain and causes`, async () => {
      for (const fn of Object.values(m)) fn.mockRejectedValue(new Error('injected failure'));
      await expect(call()).rejects.toMatchObject({ code: 'ALL_ENGINES_FAILED', operation, attempts: (operation === 'tts' ? ['voicebox', 'pocket', 'piper'] : ['parakeet', 'faster-whisper']).map(engine => ({ engine, status: 'failed', cause: 'injected failure' })) });
    });
    it(`${name}: a stalled engine exhausts the total budget`, async () => {
      for (const fn of Object.values(m)) fn.mockImplementation(() => new Promise(() => {}));
      await expect(call()).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED', operation });
      expect(operation === 'tts' ? m.pocket : m.whisper).not.toHaveBeenCalled();
    });
    it(`${name}: cancellation reaches the same error without fallback`, async () => {
      for (const fn of Object.values(m)) fn.mockImplementation(() => new Promise(() => {}));
      const abort = new AbortController();
      const promise = call(abort.signal);
      setTimeout(() => abort.abort(), 10);
      await expect(promise).rejects.toMatchObject({ code: 'CANCELLED', operation });
      expect(operation === 'tts' ? m.pocket : m.whisper).not.toHaveBeenCalled();
    });
  }
  it('resident and note STT publish the same actual fallback and segments', async () => {
    m.parakeet.mockRejectedValue(new Error('principal failed'));
    m.whisper.mockResolvedValue({ text: 'bonjour', segments: [{ startSeconds: 0, endSeconds: 1, text: 'bonjour' }], language: 'fr' });
    const resident = await transcribeWavWithMetadata('input.wav');
    const note = await transcribeFileDetailed('input.wav');
    expect(resident).toMatchObject({ ...note, elapsedMs: expect.any(Number), attempts: expect.any(Array) });
    expect(resident.engine).toBe('faster-whisper');
  });
  it('pre-aborted operations invoke no engine', async () => {
    const abort = new AbortController(); abort.abort();
    await expect(getSpeechService().transcribe('input.wav', { signal: abort.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(m.parakeet).not.toHaveBeenCalled();
  });
});
