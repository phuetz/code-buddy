import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ transcribe: vi.fn(), synthesize: vi.fn() }));
vi.mock('../../src/voice/speech-service.js', () => ({ getSpeechService: () => m }));
import { VoiceBridge } from '../src/main/voice/voice-bridge';
import { TTSBridge } from '../src/main/voice/tts-bridge';
beforeEach(() => { vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', 'true'); });
afterEach(() => vi.unstubAllEnvs());
for (const code of ['ALL_ENGINES_FAILED', 'DEADLINE_EXCEEDED', 'CANCELLED']) {
  it(`Cowork codec facades preserve the common ${code}`, async () => {
    const error = Object.assign(new Error(code), { code });
    m.transcribe.mockRejectedValue(error); m.synthesize.mockRejectedValue(error);
    const voice = new VoiceBridge(); const tts = new TTSBridge({ env: {} });
    await expect(voice.transcribe(Buffer.alloc(0))).rejects.toBe(error);
    await expect(tts.synthesize('bonjour')).rejects.toBe(error);
    voice.shutdown();
  });
}
