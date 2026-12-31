import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  chat: vi.fn(), sttPrepare: vi.fn(), sttClose: vi.fn(), info: vi.fn(),
  unsubscribe: vi.fn(),
}));
vi.mock('../../src/fleet/peer-chat-client-factory.js', () => ({
  createPeerChatClientFromEnv: () => ({ client: { chat: mocks.chat } }),
}));
vi.mock('../../src/sensory/conversation-stt.js', () => ({
  getConversationStt: () => ({ prepare: mocks.sttPrepare, close: mocks.sttClose }),
  conversationBudget: (_name: string, fallback: number) => fallback,
}));
vi.mock('../../src/utils/logger.js', () => ({ logger: { info: mocks.info, warn: vi.fn() } }));
vi.mock('../../src/events/event-bus.js', () => ({
  getGlobalEventBus: () => ({ on: () => 'synthetic-listener', off: mocks.unsubscribe }),
}));
vi.mock('../../src/sensory/elevenlabs-library.js', () => ({
  getVoiceLibrary: () => ({ lookup: () => null }),
}));
vi.mock('fs/promises', () => ({
  mkdir: vi.fn(), unlink: vi.fn(async () => {}), writeFile: vi.fn(), copyFile: vi.fn(), rename: vi.fn(),
  readFile: async () => { const wav = Buffer.alloc(64); wav.write('RIFF'); return wav; },
}));
vi.mock('child_process', async () => {
  const { EventEmitter } = await import('events');
  return { spawn: vi.fn(() => {
    const child = new EventEmitter();
    const stdin = Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => child.emit('close', 0)) });
    return Object.assign(child, { stdin, stderr: new EventEmitter(), kill: vi.fn() });
  }) };
});

import { startResidentConversation } from '../../src/sensory/resident-conversation.js';
import { spawn } from 'child_process';

const response = { choices: [{ message: { content: 'Prête.' } }] };
const readyWasAnnounced = () => mocks.info.mock.calls.some(call => String(call[0]).startsWith('[conversation] ready '));
let resident: Awaited<ReturnType<typeof startResidentConversation>> | undefined;
let originalVoice: string | undefined;
let originalBudget: string | undefined;
beforeEach(() => {
  vi.clearAllMocks(); mocks.sttPrepare.mockResolvedValue(undefined);
  originalVoice = process.env.CODEBUDDY_TTS_VOICE;
  originalBudget = process.env.CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS;
  process.env.CODEBUDDY_TTS_VOICE = '/synthetic/voice.onnx';
  delete process.env.CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS;
});
afterEach(() => {
  resident?.stop(); resident = undefined;
  if (originalVoice === undefined) delete process.env.CODEBUDDY_TTS_VOICE;
  else process.env.CODEBUDDY_TTS_VOICE = originalVoice;
  if (originalBudget === undefined) delete process.env.CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS;
  else process.env.CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS = originalBudget;
});
describe('resident model readiness', () => {
  it('waits for the model before Piper and ready, even after STT is warm', async () => {
    let verify!: (value: typeof response) => void;
    mocks.chat.mockReturnValue(new Promise(resolve => { verify = resolve; }));
    resident = await startResidentConversation();
    await vi.waitFor(() => expect(mocks.sttPrepare).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(mocks.chat).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
    expect(readyWasAnnounced()).toBe(false);
    verify(response);
    await resident.ready;
    expect(readyWasAnnounced()).toBe(true);
    expect(mocks.info.mock.calls.findIndex(c => c[0] === '[conversation] model-verified'))
      .toBeLessThan(mocks.info.mock.calls.findIndex(c => String(c[0]).startsWith('[conversation] ready ')));
    const [, tools, options] = mocks.chat.mock.calls[0]!;
    expect(tools).toEqual([]);
    expect(options).toMatchObject({ disableProviderFallback: true });
  });
  it('never announces ready when the model is unavailable', async () => {
    mocks.chat.mockRejectedValue(new Error('model unavailable'));
    resident = await startResidentConversation();
    await expect(resident.ready).rejects.toThrow('model unavailable');
    expect(readyWasAnnounced()).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(mocks.sttClose).toHaveBeenCalled();
    expect(mocks.unsubscribe).toHaveBeenCalled();
  });
  it('includes the model in the global startup deadline and cancels its request', async () => {
    process.env.CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS = '50';
    let requestSignal: AbortSignal | undefined;
    mocks.chat.mockImplementation((_messages: unknown, _tools: unknown, options: { signal: AbortSignal }) => {
      requestSignal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('model interrupted')), { once: true });
      });
    });
    resident = await startResidentConversation();
    await expect(resident.ready).rejects.toThrow(/deadline|interrupted/);
    expect(requestSignal?.aborted).toBe(true);
    expect(readyWasAnnounced()).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });
});
