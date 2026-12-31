import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { ConversationSession, CONVERSATION_REPAIR, type ConversationDependencies } from '../../src/sensory/conversation-session.js';
import { _resetVoiceActivityForTests, withSpeakingGuard } from '../../src/sensory/voice-activity.js';
const block = (level = 0) => { const b = Buffer.alloc(3200); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(level, i); return b; };
let session: ConversationSession | undefined;
beforeEach(() => { vi.useFakeTimers(); _resetVoiceActivityForTests(); });
afterEach(() => { session?.stop(); session = undefined; _resetVoiceActivityForTests(); vi.useRealTimers(); vi.unstubAllEnvs(); });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const feed = async (count: number, level = 0) => { for (let i = 0; i < count; i++) { session!.feed(block(level)); await vi.advanceTimersByTimeAsync(100); } };
function setup(overrides: Partial<ConversationDependencies> = {}) {
  const deps = {
    prepare: vi.fn(async () => {}), transcribe: vi.fn(async () => 'oui'), think: vi.fn(async () => 'Très bien.'),
    synthesize: vi.fn(async () => 'output.wav'), play: vi.fn(async () => {}), remove: vi.fn(async () => {}), trace: vi.fn(),
    ...overrides,
  };
  session = new ConversationSession(deps); return deps;
}
describe('resident conversation lifecycle', () => {
  it('never announces ready when preload fails', async () => {
    const deps = setup({ prepare: async () => { throw new Error('decoder timeout'); } });
    await expect(session!.start()).rejects.toThrow('decoder timeout');
    expect(deps.trace).not.toHaveBeenCalledWith('ready'); expect(deps.play).not.toHaveBeenCalled();
  });
  it('bounds the entire startup even if a dependency never settles', async () => {
    vi.stubEnv('CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS', '50');
    const deps = setup({ prepare: () => new Promise(() => {}) });
    const rejected = expect(session!.start()).rejects.toThrow('startup deadline');
    await vi.advanceTimersByTimeAsync(50); await rejected;
    expect(deps.trace).not.toHaveBeenCalledWith('ready');
    expect(deps.play).not.toHaveBeenCalled();
  });
  it('never announces ready if the local fallback cannot render', async () => {
    const deps = setup({ synthesize: async () => { throw new Error('Piper missing'); } });
    await expect(session!.start()).rejects.toThrow('Piper missing');
    expect(deps.trace).not.toHaveBeenCalledWith('ready');
  });
  it('waits for actual capture calm, reserves the mouth and suppresses own playback', async () => {
    const deps = setup({ play: vi.fn(async () => { for (let i = 0; i < 40; i++) session!.feed(block(3000)); }) });
    await session!.start(); await flush(); expect(deps.play).not.toHaveBeenCalled();
    const otherMouth = vi.fn(async () => {}); const other = withSpeakingGuard(otherMouth);
    await feed(25); await flush(); await other;
    expect(deps.play).toHaveBeenCalledTimes(1); expect(otherMouth).not.toHaveBeenCalled();
    await feed(50); expect(deps.transcribe).not.toHaveBeenCalled();
  });
  it('ignores audio fed while startup is still preparing (no backlog, no overflow)', async () => {
    let loaded!: () => void;
    const deps = setup({ prepare: vi.fn(() => new Promise<void>(resolve => { loaded = resolve; })) });
    const started = session!.start();
    await feed(5); // calibration window
    for (let i = 0; i < 5; i++) { await feed(4, 3000); await feed(25); } // five turns spoken during preload
    expect(deps.trace).not.toHaveBeenCalledWith('overflow');
    loaded(); await started; await flush(); await feed(45); await flush();
    expect(deps.trace).toHaveBeenCalledWith('ready');
    expect(deps.transcribe).not.toHaveBeenCalled();
  });
  it('rechecks calm after a slow model while keeping a second user turn', async () => {
    let finish!: (text: string) => void;
    const thought = new Promise<string>(resolve => { finish = resolve; });
    const deps = setup({ think: vi.fn().mockReturnValueOnce(thought).mockResolvedValue('Seconde réponse.') });
    await session!.start(); await feed(45); // ready playback and echo tail
    await feed(4, 3000); await feed(25); // first yes
    expect(deps.think).toHaveBeenCalledTimes(1);
    await feed(5, 3000); finish('Première réponse.'); await flush();
    expect(deps.play).toHaveBeenCalledTimes(1); // no talking over this second turn
    await feed(25); await feed(50); await flush();
    expect(deps.transcribe).toHaveBeenCalledTimes(2);
    expect(deps.play).toHaveBeenCalledTimes(3);
  });
  it('repairs a failed transcription once and stops manually without speaking again', async () => {
    const deps = setup({ transcribe: vi.fn().mockRejectedValue(new Error('STT timeout')) });
    await session!.start(); await feed(45); await feed(4, 3000); await feed(25); await flush();
    expect(deps.synthesize).toHaveBeenCalledWith(CONVERSATION_REPAIR, expect.any(AbortSignal));
    session!.stop(); await feed(100, 3000); await flush();
    expect(deps.transcribe).toHaveBeenCalledTimes(1);
  });
  it('manual stop cancels a quiet wait and releases the mouth', async () => {
    const deps = setup(); await session!.start(); await flush(); session!.stop(); await flush();
    const other = vi.fn(async () => {}); await withSpeakingGuard(other);
    expect(deps.play).not.toHaveBeenCalled(); expect(other).toHaveBeenCalledOnce();
  });
});
