import { describe, expect, it, vi } from 'vitest';
import type { Message, ServerEvent, Session } from '../src/renderer/types';
import { CodeBuddyEngineRunner } from '../src/main/engine/codebuddy-engine-runner';
import { repairSessionTranscript } from '../src/main/session/session-insights-bridge';

vi.mock('../src/main/config/config-store', () => ({
  configStore: {
    getAll: () => ({ provider: 'ollama', apiKey: '', model: 'qa-loopback', thinkingLevel: 'off' }),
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
type Emit = Parameters<Adapter['runSession']>[2];

const FRAGMENT = 'Fragment synthétique déjà rendu';

const session: Session = {
  id: 'qa-stop', title: 'QA', status: 'idle', mountedPaths: [], allowedTools: [],
  memoryEnabled: false, createdAt: 0, updatedAt: 0,
};

const texts = (messages: Message[]) => messages.flatMap((m) => m.content)
  .flatMap((b) => b.type === 'text' ? [b.text] : []);

/**
 * The adapter streams a fragment, then blocks until it is cancelled. `mode`
 * picks how the adapter ends after cancellation: resolve, reject with an
 * AbortError, or never settle at all (stalled relay, broken pipe).
 */
function setup(mode: 'resolve' | 'reject' | 'hang') {
  const messages: Message[] = [];
  const events: ServerEvent[] = [];
  let release: (() => void) | undefined;
  let streamed!: () => void;
  const streamedOnce = new Promise<void>((resolve) => { streamed = resolve; });
  const adapter: Adapter = {
    runSession: async (_id, _messages, emit: Emit) => {
      emit({ type: 'content', content: FRAGMENT });
      streamed();
      await new Promise<void>((resolve, reject) => {
        release = () => {
          if (mode === 'resolve') resolve();
          if (mode === 'reject') {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          }
        };
      });
      return { content: FRAGMENT };
    },
    cancel: vi.fn(() => release?.()),
    clearSession: vi.fn(),
  };
  const runner = new CodeBuddyEngineRunner(
    adapter,
    { saveMessage: (message) => { messages.push(message); }, sendToRenderer: (event) => { events.push(event); } },
    { prepare: vi.fn(async () => ({ active: false, recordAssistant: vi.fn(), messages: [] })) },
    { resolve: vi.fn(async () => null) },
    async () => null,
    async () => null,
  );
  const running = runner.run(session, 'Question', [{
    id: 'qa-user', sessionId: session.id, role: 'user', timestamp: 1,
    content: [{ type: 'text', text: 'Question' }],
  }]);
  return { runner, running, messages, events, streamedOnce };
}

describe('Stop keeps the fragment already rendered (F13)', () => {
  it.each(['resolve', 'reject'] as const)(
    'persists the visible fragment once with an interruption state (adapter %s)',
    async (mode) => {
      const { runner, running, messages, events, streamedOnce } = setup(mode);
      await streamedOnce;
      runner.cancel(session.id);
      await running;

      const assistant = messages.filter((m) => m.role === 'assistant');
      expect(assistant).toHaveLength(1);
      expect(texts(assistant)).toEqual([FRAGMENT]);
      expect(assistant[0]?.metadata?.interruption).toMatchObject({ reason: 'cancelled', partial: true });
      const rendered = events.filter((e) => e.type === 'stream.message');
      expect(rendered).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'session.status', payload: { status: 'idle' } });
    },
  );

  it('persists the fragment at Stop even when the adapter never returns', async () => {
    const { runner, messages, streamedOnce } = setup('hang');
    await streamedOnce;
    runner.cancel(session.id);
    const assistant = messages.filter((m) => m.role === 'assistant');
    expect(texts(assistant)).toEqual([FRAGMENT]);
    // A second Stop must not duplicate it.
    runner.cancel(session.id);
    expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
  });

  it('saves nothing when Stop arrives before any visible text', async () => {
    const messages: Message[] = [];
    let release: (() => void) | undefined;
    let started!: () => void;
    const startedOnce = new Promise<void>((resolve) => { started = resolve; });
    const runner = new CodeBuddyEngineRunner(
      {
        runSession: async () => {
          started();
          await new Promise<void>((resolve) => { release = resolve; });
          return { content: '' };
        },
        cancel: vi.fn(() => release?.()),
        clearSession: vi.fn(),
      },
      { saveMessage: (message) => { messages.push(message); }, sendToRenderer: () => undefined },
      { prepare: vi.fn(async () => ({ active: false, recordAssistant: vi.fn(), messages: [] })) },
      { resolve: vi.fn(async () => null) },
      async () => null,
      async () => null,
    );
    const running = runner.run(session, 'Question', [{
      id: 'qa-user', sessionId: session.id, role: 'user', timestamp: 1,
      content: [{ type: 'text', text: 'Question' }],
    }]);
    await startedOnce;
    runner.cancel(session.id);
    await running;
    expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
  });
});

describe('transcript repair after a Stop (F13, no duplicate)', () => {
  it('does not add a journal interruption marker over a persisted fragment', () => {
    const turnId = 'turn-qa-1';
    const messages: Message[] = [
      {
        id: 'u1', sessionId: session.id, role: 'user', timestamp: 1,
        content: [{ type: 'text', text: 'Question' }],
        metadata: { turn: { id: turnId, role: 'user' } },
      },
      {
        id: 'a1', sessionId: session.id, role: 'assistant', timestamp: 2,
        content: [{ type: 'text', text: FRAGMENT }],
        metadata: {
          turn: { id: turnId, role: 'assistant' },
          interruption: { reason: 'cancelled', partial: true, at: 2 },
        },
      },
    ];
    const repaired = repairSessionTranscript(session.id, messages, {
      sessionId: session.id,
      path: '/dev/null',
      exists: true,
      totalEventCount: 2,
      malformedLineCount: 0,
      pendingTurnCount: 1,
      events: [],
      turns: [{
        turnId, status: 'running', latestType: 'trace_step', startedAt: 1, updatedAt: 3,
        eventCount: 2,
      }],
    } as unknown as Parameters<typeof repairSessionTranscript>[2]);
    expect(repaired.injectedJournalInterruptionMarkers).toBe(0);
    expect(texts(repaired.messages)).toEqual(['Question', FRAGMENT]);
  });
});
