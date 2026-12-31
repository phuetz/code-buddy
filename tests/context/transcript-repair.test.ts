/**
 * Tests for Transcript Repair — Post-compaction validation
 * (Native Engine v2026.3.11 alignment)
 */

import { describe, it, expect, vi } from 'vitest';
import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { EnhancedContextCompressor } from '../../src/context/enhanced-compression.js';
import { createTokenCounter } from '../../src/context/token-counter.js';
import { repairToolCallPairs } from '../../src/context/transcript-repair.js';
import { AgentExecutor, type ExecutorDependencies } from '../../src/agent/execution/agent-executor.js';
import { StreamingHandler } from '../../src/agent/streaming/index.js';
import type { StreamingChunk } from '../../src/agent/types.js';
import type { CodeBuddyMessage, CodeBuddyToolCall } from '../../src/codebuddy/client.js';

// Mock logger
vi.mock('../../src/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('tool call pairing in the shared agent loop', () => {
  it.each(['streaming', 'sequential'])('keeps distinct tool results paired with their assistant calls (%s)', async mode => {
    const providedId = 'provider-call';
    const outputs = ['fixture result one', 'fixture result two', 'fixture result three', 'fixture result four'];
    const providerIds = ['', undefined, providedId, providedId];
    const requests: CodeBuddyMessage[][] = [];
    const deps: ExecutorDependencies = {
      client: {
        getCurrentModel: () => 'fixture-model',
        chatStream: async function* (messages: CodeBuddyMessage[]) {
          requests.push(structuredClone(messages));
          if (requests.length === 1) {
            const toolCalls = providerIds.map((id, index) => ({
              index,
              ...(id === undefined ? {} : { id }),
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ fixture: index }) },
            }));
            const nativeContent = [
              { type: 'text', text: 'Fixture preface' },
              ...toolCalls.map(({ id, index }) => ({
                type: 'tool_use', id, name: 'read_file', input: { fixture: index },
              })),
            ];
            yield {
              choices: [{
                delta: { tool_calls: toolCalls, anthropic_content: nativeContent },
                finish_reason: 'tool_calls',
              }],
            };
          } else {
            yield { choices: [{ delta: { content: 'Fixture answer' }, finish_reason: 'stop' }] };
          }
        },
      } as never,
      toolHandler: {
        executeTool: async (call: CodeBuddyToolCall) => {
          const { fixture } = JSON.parse(call.function.arguments) as { fixture: number };
          return { success: true, output: outputs[fixture] };
        },
      } as never,
      toolSelectionStrategy: {
        selectToolsForQuery: async () => ({ tools: [], selection: null, fromCache: false }),
        cacheTools: vi.fn(),
        expandCachedTools: async () => 0,
      } as never,
      streamingHandler: new StreamingHandler({ trackTokens: false }),
      contextManager: {
        prepareMessages: (messages: CodeBuddyMessage[]) => messages,
        prepareMessagesRaw: (messages: CodeBuddyMessage[]) => messages,
        getContextEngine: () => null,
        shouldWarn: () => ({ warn: false }),
      } as never,
      tokenCounter: { countTokens: () => 10, countMessageTokens: () => 10 } as never,
    };
    const executor = new AgentExecutor(deps, {
      maxToolRounds: 4,
      isGrokModel: () => false,
      recordSessionCost: vi.fn(),
      isSessionCostLimitReached: () => false,
      estimateSessionCostLimitReached: () => false,
      getSessionCost: () => 0,
      getSessionCostLimit: () => 10,
    });
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Read the samples' }];
    const chunks: StreamingChunk[] = [];
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      if (mode === 'streaming') {
        for await (const chunk of executor.processUserMessageStream('Read the samples', [], messages, null)) {
          chunks.push(chunk);
        }
      } else {
        await executor.processUserMessage('Read the samples', [], messages);
      }
    } finally {
      clock.mockRestore();
    }

    const assistant = messages.find(message => message.role === 'assistant');
    const calls = assistant?.tool_calls ?? [];
    const ids = calls.map(call => call.id);
    expect.soft(ids.every(id => typeof id === 'string' && id.trim().length > 0), 'non-empty IDs on assistant calls').toBe(true);
    expect.soft(new Set(ids).size, 'unique IDs on assistant calls').toBe(providerIds.length);
    expect.soft(ids[2] === providedId, 'keeps the first provider ID').toBe(true);
    const nativeCalls = assistant?.anthropic_content?.filter(block => block.type === 'tool_use') ?? [];
    expect.soft(nativeCalls.length, 'all native tool blocks are retained').toBe(ids.length);
    expect.soft(nativeCalls.every((block, index) => block.id === ids[index]), 'native tool blocks use the same IDs').toBe(true);

    const replay = requests[1] ?? [];
    const results = replay.filter(message => message.role === 'tool');
    expect.soft(results.length, 'all results reach the next provider request').toBe(outputs.length);
    expect.soft(ids.every((id, index) =>
      results.some(result => result.tool_call_id === id && String(result.content).includes(outputs[index]!)),
    ), 'each result matches its assistant call').toBe(true);
    if (mode === 'streaming') {
      const announced = chunks.find(chunk => chunk.type === 'tool_calls')?.toolCalls ?? [];
      expect.soft(announced.length, 'all calls announced by the stream').toBe(ids.length);
      expect.soft(announced.every((call, index) => call.id === ids[index]), 'the stream uses the same IDs').toBe(true);
    }
  });
});

describe('repairToolCallPairs', () => {
  it('should pass through valid messages unchanged', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      } as unknown as CodeBuddyMessage,
      {
        role: 'tool',
        tool_call_id: 'tc-1',
        content: 'file contents',
      } as unknown as CodeBuddyMessage,
      { role: 'assistant', content: 'Here are the contents.' },
    ];

    const result = repairToolCallPairs(messages);
    expect(result.length).toBe(5);
    expect(result).toEqual(messages);
  });

  it('should remove orphaned tool results (tool_call_id with no matching tool_call)', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Hello' },
      {
        role: 'tool',
        tool_call_id: 'orphan-1',
        content: 'orphaned result',
      } as unknown as CodeBuddyMessage,
      { role: 'assistant', content: 'Hi' },
    ];

    const result = repairToolCallPairs(messages);
    expect(result.length).toBe(2);
    expect(result.every(m => m.role !== 'tool')).toBe(true);
  });

  it('reports missing results while keeping the real pair', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Run a tool' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'tc-1', type: 'function', function: { name: 'bash', arguments: '{}' } },
          { id: 'tc-2', type: 'function', function: { name: 'read_file', arguments: '{}' } },
        ],
      } as unknown as CodeBuddyMessage,
      {
        role: 'tool',
        tool_call_id: 'tc-1',
        content: 'bash result',
      } as unknown as CodeBuddyMessage,
      // tc-2 result is missing (lost during compaction)
      { role: 'assistant', content: 'Done.' },
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual([messages[0], { ...messages[1], tool_calls: messages[1]!.tool_calls!.slice(0, 1) },
      messages[2], { role: 'assistant', content: '[Missing tool result: read_file (tc-2)]' }, messages[3]]);
  });

  it('should handle both orphaned results and missing results simultaneously', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Test' },
      {
        role: 'tool',
        tool_call_id: 'orphan-1',
        content: 'orphaned',
      } as unknown as CodeBuddyMessage,
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'grep', arguments: '{}' } }],
      } as unknown as CodeBuddyMessage,
      // tc-1 result missing
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual([messages[0], { role: 'assistant', content: '[Missing tool result: grep (tc-1)]' }]);
  });

  it('should handle empty messages array', () => {
    const result = repairToolCallPairs([]);
    expect(result).toEqual([]);
  });

  it('should handle messages with no tool interactions', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual(messages);
  });

  it('should not mutate the original messages array', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Test' },
      {
        role: 'tool',
        tool_call_id: 'orphan-1',
        content: 'orphaned',
      } as unknown as CodeBuddyMessage,
    ];

    const originalLength = messages.length;
    repairToolCallPairs(messages);
    expect(messages.length).toBe(originalLength);
  });

  // ─── V1.0 audit follow-ups (M2 — multi-turn scenarios) ──────────────────

  describe('multi-turn scenarios (V1.0 audit)', () => {
    it('handles empty input', () => {
      const result = repairToolCallPairs([]);
      expect(result).toEqual([]);
    });

    it('handles a transcript with no tool calls at all', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'q2' },
        { role: 'assistant', content: 'a2' },
      ];
      const result = repairToolCallPairs(messages);
      expect(result).toEqual(messages);
    });

    it('repairs orphaned tool result interleaved between two valid pairs', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'multi-step task' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
        } as unknown as CodeBuddyMessage,
        { role: 'tool', tool_call_id: 'a', content: 'ok-a' } as unknown as CodeBuddyMessage,
        // ORPHAN INTERLEAVED — no matching assistant tool_call.
        { role: 'tool', tool_call_id: 'orphan', content: 'lost' } as unknown as CodeBuddyMessage,
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'b', type: 'function', function: { name: 'view_file', arguments: '{}' } }],
        } as unknown as CodeBuddyMessage,
        { role: 'tool', tool_call_id: 'b', content: 'ok-b' } as unknown as CodeBuddyMessage,
      ];
      const result = repairToolCallPairs(messages);
      // Orphan should be removed; the two valid pairs preserved.
      expect(result.find((m) => 'tool_call_id' in m && (m as { tool_call_id?: string }).tool_call_id === 'orphan')).toBeUndefined();
      expect(result.find((m) => 'tool_call_id' in m && (m as { tool_call_id?: string }).tool_call_id === 'a')).toBeDefined();
      expect(result.find((m) => 'tool_call_id' in m && (m as { tool_call_id?: string }).tool_call_id === 'b')).toBeDefined();
    });

    it('reports a missing result before the next request', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'tc-x', type: 'function', function: { name: 'view_file', arguments: '{"p":"x"}' } },
          ],
        } as unknown as CodeBuddyMessage,
        // No tool result for tc-x — next message is another user turn (compaction stripped the result).
        { role: 'user', content: 'next question' },
      ];
      const result = repairToolCallPairs(messages);
      expect(result).toEqual([messages[0],
        { role: 'assistant', content: '[Missing tool result: view_file (tc-x)]' }, messages[2]]);
    });

    it('handles multiple assistant turns each with their own tool_call cluster', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'task A' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'a1', type: 'function', function: { name: 't', arguments: '{}' } }],
        } as unknown as CodeBuddyMessage,
        { role: 'tool', tool_call_id: 'a1', content: 'r-a1' } as unknown as CodeBuddyMessage,
        { role: 'assistant', content: 'done A' },
        { role: 'user', content: 'task B' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'b1', type: 'function', function: { name: 't', arguments: '{}' } }],
        } as unknown as CodeBuddyMessage,
        { role: 'tool', tool_call_id: 'b1', content: 'r-b1' } as unknown as CodeBuddyMessage,
        { role: 'assistant', content: 'done B' },
      ];
      const result = repairToolCallPairs(messages);
      expect(result.length).toBe(messages.length);
      expect(result).toEqual(messages);
    });

    it('preserves order: orphan removal does not reorder remaining messages', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'q' },
        { role: 'tool', tool_call_id: 'orphan', content: 'lost' } as unknown as CodeBuddyMessage,
        { role: 'assistant', content: 'a' },
      ];
      const result = repairToolCallPairs(messages);
      const roles = result.map((m) => m.role);
      expect(roles).toEqual(['system', 'user', 'assistant']);
    });
  });

  describe('rebuild edge cases (V6 audit — finding 5)', () => {
    const call = (id: string): CodeBuddyMessage =>
      ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 't', arguments: '{}' } }] } as unknown as CodeBuddyMessage);
    const res = (id: string, body = 'r'): CodeBuddyMessage =>
      ({ role: 'tool', tool_call_id: id, content: body } as unknown as CodeBuddyMessage);

    it('is idempotent — repairing a repaired transcript is a no-op', () => {
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'q' },
        call('a1'), // no result → visible notice
        res('orphan'), // orphan → removed
      ];
      const once = repairToolCallPairs(messages);
      const twice = repairToolCallPairs(once);
      expect(twice).toEqual(once);
      // Every tool result references a surviving call.
      const callIds = new Set(once.flatMap((m) => ((m as { tool_calls?: Array<{ id: string }> }).tool_calls ?? []).map((c) => c.id)));
      expect(once.every((m) => m.role !== 'tool' || callIds.has((m as { tool_call_id: string }).tool_call_id))).toBe(true);
    });

    it('strips an id-less tool_call (unpairable) and demotes an assistant left with none', () => {
      const idless = { role: 'assistant', content: 'x', tool_calls: [{ type: 'function', function: { name: 't', arguments: '{}' } }] } as unknown as CodeBuddyMessage;
      const result = repairToolCallPairs([{ role: 'user', content: 'q' }, idless]);
      expect(result).toHaveLength(2);
      expect((result[1] as { tool_calls?: unknown }).tool_calls).toBeUndefined();
      expect(result.some((m) => m.role === 'tool')).toBe(false);
    });

    it('retains both completed rounds even in a fragment without a user', () => {
      const messages: CodeBuddyMessage[] = [call('dup'), res('dup', 'first'), call('dup'), res('dup', 'second')];
      const result = repairToolCallPairs(messages);
      const toolMsgs = result.filter((m) => m.role === 'tool');
      expect(toolMsgs.map(m => m.content)).toEqual(['first', 'second']);
      expect(toolMsgs.map(m => m.tool_call_id)).toEqual(['history_1', 'dup']);
      expect(repairToolCallPairs(result)).toEqual(result);
      const assistants = result.filter((m) => m.role === 'assistant');
      expect(assistants).toHaveLength(2);
    });

    it('relocates a result that appeared BEFORE its call to the canonical slot', () => {
      const messages: CodeBuddyMessage[] = [res('a1', 'early'), call('a1')];
      const result = repairToolCallPairs(messages);
      const idx = { assistant: result.findIndex((m) => m.role === 'assistant'), tool: result.findIndex((m) => m.role === 'tool') };
      expect(idx.tool).toBe(idx.assistant + 1); // result now follows its call
      expect((result[idx.tool] as { content: string }).content).toBe('early'); // real result kept, not synthetic
    });

    it('drops a duplicate result for one id, keeping the first', () => {
      const messages: CodeBuddyMessage[] = [call('a1'), res('a1', 'keep'), res('a1', 'drop')];
      const result = repairToolCallPairs(messages);
      const toolMsgs = result.filter((m) => m.role === 'tool');
      expect(toolMsgs).toHaveLength(1);
      expect((toolMsgs[0] as { content: string }).content).toBe('keep');
    });
  });
});

describe('sliding windows at a tool boundary', () => {
  const calls: CodeBuddyToolCall[] = ['left', 'right'].map(id => ({
    id, type: 'function', function: { name: 'read_file', arguments: '{}' },
  }));
  const messages: CodeBuddyMessage[] = [
    { role: 'system', content: 'instructions' },
    { role: 'assistant', content: 'older text '.repeat(2000) },
    { role: 'assistant', content: '', tool_calls: calls },
    { role: 'tool', tool_call_id: 'left', content: 'first result' },
    { role: 'tool', tool_call_id: 'right', content: 'retained marker' },
    { role: 'user', content: 'continue' },
  ];

  it.each([
    ['legacy', 'boundary'], ['enhanced', 'boundary'], ['enhanced', 'overlap'],
    ['legacy', 'important'], ['enhanced', 'important'],
  ])('keeps one complete tool group (%s, %s)', (mode, placement) => {
    const original = structuredClone(messages);
    if (placement !== 'boundary') {
      original.splice(-1, 0, { role: 'assistant', content: 'next step' });
    }
    if (placement === 'important') original[4]!.content = 'Error: retained marker';
    const input = structuredClone(original);
    const compacted = mode === 'legacy'
      ? new ContextManagerV2({
        enableEnhancedCompression: false, enableSummarization: false,
        maxContextTokens: 512, responseReserveTokens: 0, recentMessagesCount: 2,
      }).prepareMessages(input)
      : new EnhancedContextCompressor(createTokenCounter(), {
        slidingWindow: { windowSize: 2, overlapSize: placement === 'overlap' ? 1 : 0, summarizeOldMessages: false },
        preservationThreshold: 1, enableArchiving: false,
      }).compress(input, 480).messages;

    expect(compacted[0]).toEqual(messages[0]);
    expect(compacted.slice(2)).toEqual(original.slice(2));
    expect(compacted[1]).toEqual(mode === 'legacy'
      ? { role: 'system', content: '[Previous 1 messages summarized due to context limits]' }
      : { role: 'assistant', content: expect.stringContaining('1 earlier message — older text') });
    expect(repairToolCallPairs(compacted)).toEqual(compacted);
    expect(input).toEqual(original);
  });

  it('does not emit a message twice when an orphaned result shifts the overlap', () => {
    const critical = 'CRITICAL decision: keep auth guard';
    const damaged: CodeBuddyMessage[] = [
      { role: 'system', content: 'instructions' },
      { role: 'user', content: 'older text '.repeat(2000) },
      { role: 'assistant', content: 'previous step' },
      { role: 'assistant', content: critical, tool_calls: calls },
      { role: 'tool', tool_call_id: 'unknown', content: 'orphaned result' },
      { role: 'tool', tool_call_id: 'right', content: 'Error: retained marker' },
      { role: 'user', content: 'continue' },
    ];
    const compacted = new EnhancedContextCompressor(createTokenCounter(), {
      slidingWindow: { windowSize: 2, overlapSize: 1, summarizeOldMessages: true },
      enableArchiving: false,
    }).compress(damaged, 480).messages;

    expect(compacted.filter(message => message.content === critical)).toHaveLength(1);
    expect(compacted.at(-1)).toEqual(damaged.at(-1));
  });

  it.each(['importance', 'hard'])('does not split a tool group to satisfy the %s limit', strategy => {
    const compressor = new EnhancedContextCompressor(createTokenCounter());
    const input = structuredClone(messages.slice(2));
    input[0]!.content = 'expensive context '.repeat(400);
    // Inspect the budget stages before transcript repair can hide an orphan.
    const select = (limit: number) => strategy === 'importance'
      ? compressor['removeByImportance'](input, compressor.classifyMessages(input), limit)
      : compressor['hardTruncate'](input, limit);
    expect(select(100)).toEqual([input.at(-1)]);
    expect(select(10_000)).toEqual(input);
  });

  it.each(['importance', 'hard'])('drops the whole oversized group under the %s limit', strategy => {
    const compressor = new EnhancedContextCompressor(createTokenCounter());
    const input = structuredClone(messages.slice(2));
    input[2]!.content = 'expensive output '.repeat(400);
    const selected = strategy === 'importance'
      ? compressor['removeByImportance'](input, compressor.classifyMessages(input), 120)
      : compressor['hardTruncate'](input, 120);
    expect(selected).toEqual([input[3]]);
    expect(repairToolCallPairs(selected)).toEqual(selected);
  });
});
