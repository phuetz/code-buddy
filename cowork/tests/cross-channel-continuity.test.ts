import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/renderer/types';
import {
  isCompanionThreadTags,
  setCompanionThreadLinked,
} from '../src/shared/companion-thread';
import {
  CoworkCrossChannelContinuity,
  createCoworkConversationDeliver,
} from '../src/main/companion/cross-channel-continuity';

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    isReady: () => true,
    getPath: () => '/tmp',
    getVersion: () => '0.0.0',
  },
}));

function session(tags?: string[]): Session {
  return {
    id: 'cowork-lisa-session',
    title: 'Discussion avec Lisa',
    status: 'idle',
    mountedPaths: [],
    allowedTools: [],
    memoryEnabled: false,
    tags,
    createdAt: 0,
    updatedAt: 0,
  };
}

describe('Cowork companion thread tag', () => {
  it('adds and removes only the durable companion aliases', () => {
    expect(isCompanionThreadTags(['research', '#LiSa'])).toBe(true);
    expect(setCompanionThreadLinked(['research'], true)).toEqual(['research', 'companion']);
    expect(setCompanionThreadLinked(['research', 'lisa', 'keep'], false)).toEqual([
      'research',
      'keep',
    ]);
    expect(setCompanionThreadLinked(['Research', 'research'], true)).toEqual([
      'Research',
      'companion',
    ]);
  });
});

describe('Cowork cross-channel continuity adapter', () => {
  it('delivers a mirrored turn to the configured Telegram topic without exposing credentials', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true })) as unknown as typeof fetch;
    const deliver = createCoworkConversationDeliver(
      { CODEBUDDY_SENSORY_ALERT_TOKEN: 'private-token' },
      fetchImpl,
    );

    expect(
      await deliver(
        { channel: 'telegram', channelId: '42', threadId: '7' },
        '💻 Lisa (Cowork)\nVoici la suite.',
      ),
    ).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toBe('https://api.telegram.org/botprivate-token/sendMessage');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      chat_id: '42',
      text: '💻 Lisa (Cowork)\nVoici la suite.',
      message_thread_id: 7,
    });
  });

  it('imports external turns, excludes this session/local duplicates, and records both sides', async () => {
    const recordCoworkTurn = vi.fn(async () => true);
    const snapshot = vi.fn(() => [
      {
        id: 'voice-1',
        role: 'user' as const,
        content: 'Sujet commencé à la voix.',
        origin: 'voice' as const,
        timestamp: '2026-07-13T10:00:00.000Z',
      },
      {
        id: 'channel-1',
        role: 'assistant' as const,
        content: 'Une position argumentée.',
        origin: 'channel' as const,
        timestamp: '2026-07-13T10:01:00.000Z',
      },
      {
        id: 'other-cowork',
        role: 'user' as const,
        content: 'Ajouté depuis une autre session reliée.',
        origin: 'cowork' as const,
        externalId: 'another-session:message-7',
        timestamp: '2026-07-13T10:02:00.000Z',
      },
      {
        id: 'same-session',
        role: 'assistant' as const,
        content: 'Déjà dans la base Cowork locale.',
        origin: 'cowork' as const,
        externalId: 'cowork-lisa-session:old-message',
        timestamp: '2026-07-13T10:03:00.000Z',
      },
      {
        id: 'duplicate-local',
        role: 'assistant' as const,
        content: 'Réponse locale existante.',
        origin: 'channel' as const,
        timestamp: '2026-07-13T10:04:00.000Z',
      },
    ]);
    class FakeBridge {
      isActive = () => true;
      snapshot = snapshot;
      renderRelationshipContext = () =>
        '<shared_relationship_context>Soutien encore ouvert : oui.</shared_relationship_context>';
      recordCoworkTurn = recordCoworkTurn;
    }
    const loader = vi.fn(async (path: string) => {
      if (path === 'conversation/cross-channel-bridge.js') {
        return {
          CrossChannelConversationBridge: FakeBridge,
          resolveCrossChannelBridgeConfig: () => ({
            enabled: true,
            companionName: 'Lisa',
            conversationId: 'lisa',
            coworkEnabled: true,
            coworkHistoryTurns: 24,
            historyPath: '/tmp/lisa.jsonl',
            target: { channel: 'telegram', channelId: '42' },
          }),
        };
      }
      if (path === 'companion/assistant-config.js') {
        return { readAssistantConfig: () => ({ CODEBUDDY_CONVERSATION_COWORK: 'true' }) };
      }
      if (path === 'identity/companion-identity.js') {
        return { LISA_COMPANION_SYSTEM_PROMPT: 'Identité stable de Lisa.' };
      }
      return null;
    });
    const continuity = new CoworkCrossChannelContinuity(loader as never);

    const prepared = await continuity.prepare(
      session(['companion']),
      [{ role: 'assistant', content: 'Réponse locale existante.' }],
      'Je poursuis dans Cowork.',
      'user-message',
    );

    expect(prepared.active).toBe(true);
    expect(prepared.messages).toEqual([
      { role: 'user', content: 'Sujet commencé à la voix.', contextId: 'voice-1' },
      { role: 'assistant', content: 'Une position argumentée.', contextId: 'channel-1' },
      {
        role: 'user',
        content: 'Ajouté depuis une autre session reliée.',
        contextId: 'other-cowork',
      },
    ]);
    expect(prepared.systemPrompt).toContain('Identité stable de Lisa.');
    expect(prepared.systemPrompt).toContain('voix, de Telegram');
    expect(prepared.systemPrompt).not.toContain('Soutien encore ouvert');
    expect(prepared.turnContext).toContain('<shared_relationship_context>');
    expect(prepared.turnContext).toContain('Soutien encore ouvert : oui.');
    expect(prepared.freshEvidence).toBeUndefined();
    expect(recordCoworkTurn).toHaveBeenCalledWith(
      { role: 'user', content: 'Je poursuis dans Cowork.' },
      { sessionId: 'cowork-lisa-session', messageId: 'user-message' },
    );

    prepared.recordAssistant('assistant-message', 'Je reprends exactement notre sujet.');
    expect(recordCoworkTurn).toHaveBeenLastCalledWith(
      { role: 'assistant', content: 'Je reprends exactement notre sujet.' },
      { sessionId: 'cowork-lisa-session', messageId: 'assistant-message' },
    );
  });

  it('injects the shared fresh context even when no Telegram bridge is configured', async () => {
    const refresh = vi.fn(async () => undefined);
    const loader = vi.fn(async (modulePath: string) => {
      if (modulePath === 'conversation/prefetched-turn-context.js') {
        return {
          resolvePrefetchedTurnContextForConversation: () => ({
            kind: 'news',
            freshness: 'fresh' as const,
            promptGuidance:
              '<fresh_context>Actualité datée, sourcée: https://example.test/news</fresh_context>',
          }),
          isPrefetchedTurnRequest: () => true,
        };
      }
      if (modulePath === 'companion/prefetch-engine.js') {
        return { runPrefetchCycle: refresh };
      }
      return null;
    });
    const continuity = new CoworkCrossChannelContinuity(loader as never);

    const prepared = await continuity.prepare(
      session(['companion']),
      [],
      'Quelles sont les actualités ?',
      'fresh-message',
    );

    expect(prepared.active).toBe(false);
    expect(prepared.messages).toEqual([]);
    expect(prepared.systemPrompt).toBeUndefined();
    expect(prepared.turnContext).toContain('<fresh_context>');
    expect(prepared.turnContext).toContain('https://example.test/news');
    expect(prepared.freshEvidence).toBe(prepared.turnContext);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('flushes pending Cowork turns through the active core bridge', async () => {
    const flush = vi.fn(async () => undefined);
    class FakeBridge {
      isActive = () => true;
      snapshot = () => [];
      recordCoworkTurn = vi.fn(async () => true);
      flush = flush;
    }
    const loader = vi.fn(async (modulePath: string) => {
      if (modulePath === 'conversation/cross-channel-bridge.js') {
        return {
          CrossChannelConversationBridge: FakeBridge,
          resolveCrossChannelBridgeConfig: () => ({
            enabled: true,
            companionName: 'Lisa',
            conversationId: 'lisa',
            coworkEnabled: true,
            coworkHistoryTurns: 24,
            historyPath: '/tmp/lisa.jsonl',
            target: { channel: 'telegram', channelId: '42' },
          }),
        };
      }
      if (modulePath === 'companion/assistant-config.js') {
        return { readAssistantConfig: () => ({ CODEBUDDY_CONVERSATION_COWORK: 'true' }) };
      }
      return null;
    });
    const continuity = new CoworkCrossChannelContinuity(loader as never);
    await continuity.prepare(
      session(['companion']),
      [],
      'Tour à rendre durable.',
      'flush-message',
    );

    await continuity.flush();

    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('caps even a single newest shared event at the total prompt budget', async () => {
    const hugeContent = 'x'.repeat(100_000);
    class FakeBridge {
      isActive = () => true;
      snapshot = () => [{
        id: 'huge-voice-event',
        role: 'user' as const,
        content: hugeContent,
        origin: 'voice' as const,
        timestamp: '2026-07-13T10:00:00.000Z',
      }];
      recordCoworkTurn = vi.fn(async () => true);
    }
    const loader = vi.fn(async (modulePath: string) => {
      if (modulePath === 'conversation/cross-channel-bridge.js') {
        return {
          CrossChannelConversationBridge: FakeBridge,
          resolveCrossChannelBridgeConfig: () => ({
            enabled: true,
            companionName: 'Lisa',
            conversationId: 'lisa',
            coworkEnabled: true,
            coworkHistoryTurns: 24,
            historyPath: '/tmp/lisa.jsonl',
            target: { channel: 'telegram', channelId: '42' },
          }),
        };
      }
      if (modulePath === 'companion/assistant-config.js') {
        return { readAssistantConfig: () => ({ CODEBUDDY_CONVERSATION_COWORK: 'true' }) };
      }
      if (modulePath === 'identity/companion-identity.js') {
        return { LISA_COMPANION_SYSTEM_PROMPT: 'Identité stable de Lisa.' };
      }
      return null;
    });

    const prepared = await new CoworkCrossChannelContinuity(loader as never).prepare(
      session(['companion']),
      [],
      'Tour actuel.',
      'current-message',
    );

    expect(prepared.messages).toHaveLength(1);
    expect(prepared.messages[0]?.content).toHaveLength(12_000);
    expect(prepared.messages[0]?.contextId).toBe('huge-voice-event');
  });

  it('never opens the private journal for an ordinary Cowork session', async () => {
    const loader = vi.fn(async () => null);
    const continuity = new CoworkCrossChannelContinuity(loader as never);

    const prepared = await continuity.prepare(
      session(['research']),
      [],
      'Analyse ce module.',
      'message-1',
    );

    expect(prepared.active).toBe(false);
    expect(prepared.messages).toEqual([]);
    expect(loader).not.toHaveBeenCalled();
  });
});

it('opens once concurrently and keeps an earlier bridge for late answers and shutdown', async () => {
  let turns = 24;
  const bridges: Bridge[] = [];
  class Bridge {
    constructor() { bridges.push(this); }
    isActive = () => true;
    snapshot = () => [];
    recordCoworkTurn = vi.fn(async () => true);
    prepareToClose = vi.fn(() => 1);
    flushJournal = vi.fn(async () => undefined);
    flush = vi.fn(async () => undefined);
  }
  const continuity = new CoworkCrossChannelContinuity((async (name: string) =>
    name === 'conversation/cross-channel-bridge.js' ? {
      CrossChannelConversationBridge: Bridge,
      resolveCrossChannelBridgeConfig: () => ({
        enabled: true, conversationId: 'test', coworkEnabled: true,
        coworkHistoryTurns: turns, historyPath: 'test.jsonl',
      }),
    } : null) as never);
  const prepare = (id: string) => continuity.prepare(session(['companion']), [], id, id);
  const [first] = await Promise.all([prepare('A'), prepare('B')]);
  expect.soft(bridges).toHaveLength(1);
  turns++;
  await prepare('C');
  expect.soft(bridges).toHaveLength(2);
  first.recordAssistant('late', 'late');
  expect(bridges[0]!.recordCoworkTurn).toHaveBeenCalledTimes(3);
  for (const bridge of bridges) bridge.flush.mockClear();
  expect(continuity.prepareToClose()).toBe(2);
  await continuity.flushJournal();
  await continuity.flush();
  for (const bridge of bridges) {
    expect(bridge.prepareToClose).toHaveBeenCalledOnce();
    expect(bridge.flushJournal).toHaveBeenCalledOnce();
    expect(bridge.flush).toHaveBeenCalledOnce();
  }
});

it('waits for a bridge still opening when the journal drain starts', async () => {
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const flushJournal = vi.fn(async () => undefined);
  const continuity = new CoworkCrossChannelContinuity((async (name: string) => {
    await gate;
    return name === 'conversation/cross-channel-bridge.js' ? {
      CrossChannelConversationBridge: class { flushJournal = flushJournal; },
      resolveCrossChannelBridgeConfig: () => ({ enabled: true, historyPath: 'test.jsonl' }),
    } : null;
  }) as never);
  const opening = continuity.resume();
  const draining = continuity.flushJournal();
  open();
  await Promise.all([opening, draining]);
  expect(flushJournal).toHaveBeenCalledTimes(2);
});
