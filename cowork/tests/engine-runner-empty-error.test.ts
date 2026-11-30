import { describe, expect, it, vi } from 'vitest';
import type { Message, ServerEvent, Session } from '../src/renderer/types';
import { CodeBuddyEngineRunner } from '../src/main/engine/codebuddy-engine-runner';

vi.mock('../src/main/config/config-store', () => ({
  configStore: {
    getAll: () => ({ provider: 'chatgpt', apiKey: 'qa', model: 'gpt-5.5', thinkingLevel: 'off' }),
  },
}));
vi.mock('../src/main/identity/identity-bridge', () => ({
  getIdentityBridge: () => ({ ensureLoaded: async () => [], getActive: () => null }),
}));
vi.mock('../src/main/reasoning/reasoning-bridge', () => ({ getReasoningBridge: () => ({}) }));
vi.mock('../src/main/utils/logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
vi.mock('../src/main/reasoning/reasoning-capture', () => ({
  createReasoningCapture: () => ({ push: vi.fn(), complete: vi.fn() }),
}));

type Adapter = ConstructorParameters<typeof CodeBuddyEngineRunner>[0];

async function run(runSession: Adapter['runSession']) {
  const messages: Message[] = [];
  const events: ServerEvent[] = [];
  const runner = new CodeBuddyEngineRunner(
    { runSession, cancel: vi.fn(), clearSession: vi.fn() },
    { saveMessage: (message) => { messages.push(message); }, sendToRenderer: (event) => { events.push(event); } },
    { prepare: vi.fn(async () => ({ active: false, recordAssistant: vi.fn(), messages: [] })) },
    { resolve: vi.fn(async () => null) },
    async () => null,
    async () => null,
  );
  const session: Session = {
    id: 'qa-errors', title: 'QA', status: 'idle', mountedPaths: [], allowedTools: [],
    memoryEnabled: false, createdAt: 0, updatedAt: 0,
  };
  await runner.run(session, 'Bonjour', [{
    id: 'qa-user', sessionId: session.id, role: 'user', timestamp: 1,
    content: [{ type: 'text', text: 'Bonjour' }],
  }]);
  return { messages, events };
}

const text = (messages: Message[]) => messages.flatMap((m) => m.content)
  .flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n');

describe('engine runner terminal responses', () => {
  it.each(['', ' \n\t'])('persists an explicit failure for an empty completed answer (%j)', async (content) => {
    const { messages, events } = await run(async (_id, _messages, emit) => {
      emit({ type: 'content', content });
      emit({ type: 'done' });
      return { content };
    });
    expect(messages).toHaveLength(1);
    expect(text(messages)).toContain('[EMPTY_RESPONSE]');
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(events.filter((e) => e.type === 'stream.done')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'session.status', payload: { status: 'idle' } });
  });

  it('persists a thrown provider failure in the bubble and closes the stream', async () => {
    const { messages, events } = await run(async () => { throw new Error('QA_PROVIDER_503'); });
    expect(messages).toHaveLength(1);
    expect(text(messages)).toContain('QA_PROVIDER_503');
    expect(events.some((e) => e.type === 'stream.message')).toBe(true);
    expect(events.filter((e) => e.type === 'stream.done')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'session.status', payload: { status: 'idle' } });
  });

  it('keeps a provider error visible after partial content instead of losing it in a toast', async () => {
    const { messages } = await run(async (_id, _messages, emit) => {
      emit({ type: 'content', content: 'Début de réponse.' });
      emit({ type: 'error', error: 'QA_PROVIDER_503' });
      return { content: 'Début de réponse.' };
    });
    expect(text(messages)).toContain('Début de réponse.');
    expect(text(messages)).toContain('QA_PROVIDER_503');
  });

  it('keeps a normal answer unchanged', async () => {
    const { messages, events } = await run(async (_id, _messages, emit) => {
      emit({ type: 'content', content: 'Bonjour !' });
      emit({ type: 'done' });
      return { content: 'Bonjour !' };
    });
    expect(text(messages)).toBe('Bonjour !');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});
