import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import type { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';

vi.mock('../../../src/context/transcript-repair.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/context/transcript-repair.js')>();
  return {
    ...actual,
    repairToolCallPairs: vi.fn(actual.repairToolCallPairs),
  };
});

import {
  compactTurnMessagesInPlace,
  prepareTurnMessages,
  TRUNCATED_TOOL_OUTPUT_STUB,
} from '../../../src/agent/execution/context-pipeline.js';
import { repairToolCallPairs } from '../../../src/context/transcript-repair.js';
import { RestorableCompressor } from '../../../src/context/restorable-compression.js';
import { toOllamaNativeMessages } from '../../../src/codebuddy/providers/ollama-native-transport.js';

function call(id: string): CodeBuddyMessage {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{
      id,
      type: 'function',
      function: { name: 'view_file', arguments: '{}' },
    }],
  } as CodeBuddyMessage;
}

function result(id: string, content: string): CodeBuddyMessage {
  return { role: 'tool', tool_call_id: id, content } as CodeBuddyMessage;
}

function thresholdManager(limit: number): ContextManagerV2 & {
  prepareMessages: ReturnType<typeof vi.fn>;
} {
  const contentChars = (messages: CodeBuddyMessage[]): number => messages.reduce(
    (total, message) => total + (typeof message.content === 'string' ? message.content.length : 0),
    0,
  );
  const prepareMessages = vi.fn((messages: CodeBuddyMessage[]) => messages);
  return {
    getContextEngine: () => null,
    getStats: (messages: CodeBuddyMessage[]) => ({
      totalTokens: contentChars(messages),
      maxTokens: limit,
      usagePercent: (contentChars(messages) / limit) * 100,
      messageCount: messages.length,
      summarizedSessions: 0,
      isNearLimit: contentChars(messages) > limit,
      isCritical: false,
    }),
    shouldAutoCompact: (messages: CodeBuddyMessage[]) => contentChars(messages) > limit,
    prepareMessages,
    prepareMessagesRaw: prepareMessages,
  } as unknown as ContextManagerV2 & { prepareMessages: ReturnType<typeof vi.fn> };
}

describe('prepareTurnMessages tool-output slimming', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('slims oldest large results until under threshold without changing pair ids', () => {
    const manager = thresholdManager(250);
    const messages = [
      call('old-1'),
      result('old-1', 'a'.repeat(2_000)),
      call('old-2'),
      result('old-2', 'b'.repeat(2_000)),
      call('recent'),
      result('recent', 'recent output'),
      { role: 'user', content: 'continue' } as CodeBuddyMessage,
    ];

    const prepared = prepareTurnMessages(manager, messages);
    const toolResults = prepared.filter((message) => message.role === 'tool');

    expect(toolResults.map((message) => message.content)).toEqual([
      `${TRUNCATED_TOOL_OUTPUT_STUB}\nExact output: restore_context({"identifier":"old-1"})`,
      `${TRUNCATED_TOOL_OUTPUT_STUB}\nExact output: restore_context({"identifier":"old-2"})`,
      'recent output',
    ]);
    expect(toolResults.map((message) => message.tool_call_id)).toEqual([
      'old-1',
      'old-2',
      'recent',
    ]);
    expect(manager.prepareMessages).not.toHaveBeenCalled();
    expect(repairToolCallPairs).not.toHaveBeenCalled();
  });

  it('returns the original canonical transcript when it is clean and under threshold', () => {
    const manager = thresholdManager(10_000);
    const messages = [call('clean'), result('clean', 'small')];

    const prepared = prepareTurnMessages(manager, messages);

    expect(prepared).not.toBe(messages);
    expect(prepared).toEqual(messages);
    expect(manager.prepareMessages).not.toHaveBeenCalled();
    expect(repairToolCallPairs).not.toHaveBeenCalled();
  });

  it.each(['provider', 'middleware', 'proactive'])(
    'matches canonical repair for a damaged call at the %s preparation site',
    (site) => {
      const manager = thresholdManager(10_000);
      const messages = [
        { role: 'assistant', content: '', tool_calls: [{ id: 'broken', type: 'function' }] },
        result('broken', 'ok'),
        call('valid'),
        result('valid', 'preserve'),
      ] as CodeBuddyMessage[];
      const expected = repairToolCallPairs(messages);
      expect(expected).toEqual([{ role: 'assistant', content: '' }, call('valid'), result('valid', 'preserve')]);
      if (site === 'provider') {
        expect(prepareTurnMessages(manager, messages)).toEqual(expected);
      } else {
        compactTurnMessagesInPlace(manager, messages, site === 'proactive' ? { pendingToolCallIds: ['valid'] } : {});
        expect(messages).toEqual(expected);
      }
    },
  );

  it('repairs a dirty transcript even when it is under threshold', () => {
    const manager = thresholdManager(10_000);
    const messages = [call('missing')];

    const prepared = prepareTurnMessages(manager, messages);

    expect(repairToolCallPairs).toHaveBeenCalledTimes(1);
    expect(prepared).toEqual([
      { role: 'assistant', content: '[Missing tool result: view_file (missing)]' },
    ]);
  });
});


it('M-017 keeps an exact recoverable ID inside the slimmed native observation', () => {
  const id = 'call_native_exact';
  const raw = 'EXACT_OBSERVATION '.repeat(1000);
  const store = new RestorableCompressor();
  store.writeToolResult(id, raw, process.cwd(), 'session-plan', 'view_file', false);
  const prepared = prepareTurnMessages(thresholdManager(250), [call(id), result(id, raw), { role: 'user', content: 'next' }]);
  const native = toOllamaNativeMessages(prepared as Array<Record<string, unknown>>);
  const content = native[1]!.content as string;
  expect(content).toContain(`restore_context(${JSON.stringify({ identifier: id })})`);
  const payload = content.match(/restore_context\(([^\n]+)\)/)?.[1];
  expect(payload).toBeDefined();
  const identifier = (JSON.parse(payload!) as { identifier: string }).identifier;
  expect(store.restore(identifier, process.cwd(), 'session-plan')).toMatchObject({ found: true, content: raw });
  expect(store.restore(identifier, process.cwd(), 'another-session').found).toBe(false);
});
