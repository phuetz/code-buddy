import { afterEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ synthesize: vi.fn() }));
vi.mock('../../src/tools/text-to-speech-tool.js', () => ({ synthesizeTextToSpeech: m.synthesize }));
import { TextToSpeechTool } from '../../src/tools/registry/multimodal-tools.js';
import { SpeechError } from '../../src/voice/speech-service.js';
afterEach(() => vi.unstubAllEnvs());
for (const code of ['ALL_ENGINES_FAILED', 'DEADLINE_EXCEEDED', 'CANCELLED'] as const) {
  it(`the registered tool publishes ${code} and forwards cancellation`, async () => {
    vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', 'true');
    const attempts = [{ engine: 'piper' as const, status: 'failed' as const, elapsedMs: 1, cause: 'injected' }];
    m.synthesize.mockRejectedValue(new SpeechError(code, 'tts', attempts));
    const signal = new AbortController().signal;
    const result = await new TextToSpeechTool().execute({ text: 'bonjour' }, { cwd: process.cwd(), abortSignal: signal });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining(code), data: { code, operation: 'tts', attempts } });
    expect(m.synthesize.mock.lastCall?.[0]).toMatchObject({ signal });
  });
}
