import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ transcribe: vi.fn(), render: vi.fn(), prepare: vi.fn(), close: vi.fn(), deps: undefined as unknown }));
vi.mock('../../src/voice/speech-service.js', () => ({ getSpeechService: () => ({ transcribe: m.transcribe, prepare: m.prepare, close: m.close }), renderSpeechFile: m.render }));
vi.mock('../../src/fleet/peer-chat-client-factory.js', () => ({ createPeerChatClientFromEnv: () => ({ client: {} }) }));
vi.mock('../../src/events/event-bus.js', () => ({ getGlobalEventBus: () => ({ on: () => 'listener', off: vi.fn() }) }));
vi.mock('../../src/sensory/conversation-session.js', () => ({ ConversationSession: class {
  constructor(deps: unknown) { m.deps = deps; }
  start() { return Promise.resolve(); }
  stop() {}
} }));
import { startResidentConversation } from '../../src/sensory/resident-conversation.js';
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', 'true'); vi.stubEnv('CODEBUDDY_TTS_VOICE', 'synthetic.onnx');
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllEnvs());
for (const code of ['ALL_ENGINES_FAILED', 'DEADLINE_EXCEEDED', 'CANCELLED']) {
  it(`the actual resident codec closures propagate ${code} without swallowing it`, async () => {
    const error = Object.assign(new Error(code), { code });
    m.transcribe.mockRejectedValue(error); m.render.mockRejectedValue(error);
    const resident = await startResidentConversation();
    try {
      const deps = m.deps as { transcribe: (pcm: Buffer, signal: AbortSignal) => Promise<string>; synthesize: (text: string, signal: AbortSignal) => Promise<string> };
      const signal = new AbortController().signal;
      await expect(deps.transcribe(Buffer.alloc(3200), signal)).rejects.toBe(error);
      await expect(deps.synthesize('bonjour', signal)).rejects.toBe(error);
      expect(m.transcribe.mock.calls[0]?.[1]).toMatchObject({ signal });
      expect(m.render).toHaveBeenCalledTimes(1);
    } finally { resident.stop(); }
    expect(m.close).toHaveBeenCalledTimes(1);
  });
}
