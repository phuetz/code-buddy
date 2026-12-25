/**
 * Tests for repairToolCallPairs — Inline Dangling Tool Call Patching
 * DeepAgents Sprint 1
 */

import { describe, it, expect, vi } from 'vitest';
import { repairToolCallPairs } from '../../src/context/transcript-repair.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

// Mock logger
vi.mock('../../src/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('repairToolCallPairs', () => {
  it('should return empty array for empty input', () => {
    const result = repairToolCallPairs([]);
    expect(result).toEqual([]);
  });

  it('should pass through messages with no tool calls', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi!' },
    ];

    const result = repairToolCallPairs(messages);
    expect(result.length).toBe(3);
  });

  it('should pass through when all tool calls have results', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Read file' },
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
    ];

    const result = repairToolCallPairs(messages);
    expect(result.length).toBe(3);
  });

  it('describes a dangling tool call without inventing a result', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Run grep' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'grep', arguments: '{}' } }],
      } as unknown as CodeBuddyMessage,
      // No tool result for tc-1
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual([messages[0], { role: 'assistant', content: '[Missing tool result: grep (tc-1)]' }]);
  });

  it('should handle multiple dangling tool calls', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Do stuff' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'tc-2', type: 'function', function: { name: 'grep', arguments: '{}' } },
        ],
      } as unknown as CodeBuddyMessage,
      // No results for either
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual([messages[0],
      { role: 'assistant', content: '[Missing tool result: read_file (tc-1)]' },
      { role: 'assistant', content: '[Missing tool result: grep (tc-2)]' },
    ]);
  });

  it('should patch all assistant messages with dangling tool_calls', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Step 1' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-old', type: 'function', function: { name: 'bash', arguments: '{}' } }],
      } as unknown as CodeBuddyMessage,
      // tc-old has no result
      { role: 'user', content: 'Step 2' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-new', type: 'function', function: { name: 'grep', arguments: '{}' } }],
      } as unknown as CodeBuddyMessage,
      // tc-new has no result
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual([messages[0],
      { role: 'assistant', content: '[Missing tool result: bash (tc-old)]' }, messages[2],
      { role: 'assistant', content: '[Missing tool result: grep (tc-new)]' },
    ]);
  });

  it('should not inject if tool result exists after the assistant message', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Read file' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'tc-1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
          { id: 'tc-2', type: 'function', function: { name: 'grep', arguments: '{}' } },
        ],
      } as unknown as CodeBuddyMessage,
      {
        role: 'tool',
        tool_call_id: 'tc-1',
        content: 'result 1',
      } as unknown as CodeBuddyMessage,
      // tc-2 is dangling
    ];

    const result = repairToolCallPairs(messages);
    expect(result).toEqual([messages[0], { ...messages[1], tool_calls: messages[1]!.tool_calls!.slice(0, 1) },
      messages[2], { role: 'assistant', content: '[Missing tool result: grep (tc-2)]' }]);
  });

  it('returns a new array and keeps evidence of the missing call', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Do' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'bash', arguments: '{}' } }],
      } as unknown as CodeBuddyMessage,
    ];

    const originalLength = messages.length;
    const result = repairToolCallPairs(messages);
    // Original array should NOT be mutated
    expect(messages.length).toBe(originalLength);
    expect(result).not.toBe(messages);
    expect(result).toEqual([messages[0], { role: 'assistant', content: '[Missing tool result: bash (tc-1)]' }]);
    expect(messages[1]!.tool_calls).toHaveLength(1);
  });

  it('should skip assistant messages without tool_calls', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Just a text response with no tools' },
    ];

    const result = repairToolCallPairs(messages);
    expect(result.length).toBe(2);
  });
});
