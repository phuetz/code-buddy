/**
 * `repairToolCallPairs` runs when a saved session is resumed
 * (`persistence/session-history.ts`). A damaged file whose assistant message
 * holds a `null` tool call, or a call without `function`, made the repair
 * throw a TypeError instead of dropping the unusable call.
 */
import { describe, expect, it } from 'vitest';
import { repairToolCallPairs } from '../../src/context/transcript-repair.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

describe('transcript repair tolerates malformed tool calls', () => {
  it('drops a null tool call and keeps the valid one paired', () => {
    const messages = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          null,
          { id: 'ok', type: 'function', function: { name: 'view_file', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'ok', content: 'file' },
    ] as unknown as CodeBuddyMessage[];

    const repaired = repairToolCallPairs(messages);
    const assistant = repaired[1] as { tool_calls?: Array<{ id: string }> };
    expect(assistant.tool_calls?.map((c) => c.id)).toEqual(['ok']);
    expect(repaired[2]).toMatchObject({ role: 'tool', tool_call_id: 'ok', content: 'file' });
  });

  it('drops a call without function instead of throwing on its synthetic result', () => {
    const messages = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'hm', tool_calls: [{ id: 'z' }] },
      { role: 'user', content: 'next' },
    ] as unknown as CodeBuddyMessage[];

    const repaired = repairToolCallPairs(messages);
    expect(repaired.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((repaired[1] as { tool_calls?: unknown }).tool_calls).toBeUndefined();
  });
});
