import { describe, expect, it } from 'vitest';
import { prepareCompatibleSystem } from '../../../src/agent/execution/anthropic-session-context.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

describe('compatible prompt snapshots', () => {
  it('appends updated context when resuming an unmarked legacy transcript', () => {
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'Old instructions\nCurrent date: 2026-10-16' },
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'user', content: 'Next question' },
    ];
    const previous = structuredClone(messages);
    const update = prepareCompatibleSystem(messages, { stablePrefix: 'New instructions', dynamicSuffix: 'Current date: 2026-10-17' });
    expect(messages).toEqual(previous);
    expect(update).toEqual([{ role: 'system', content: 'New instructions\n\nCurrent date: 2026-10-17' }]);
    expect(prepareCompatibleSystem(messages, null)).toEqual([]);
  });

  it('retains the original stable prefix when query gates or instructions change', () => {
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'Original', anthropic_stable: true }, { role: 'user', content: 'Next' }];
    const previous = structuredClone(messages);
    const updates = prepareCompatibleSystem(messages, { stablePrefix: 'Changed instructions', dynamicSuffix: 'New context' });
    expect(messages).toEqual(previous);
    expect(updates).toEqual([
      { role: 'system', content: '<updated_system_instructions>\nChanged instructions\n</updated_system_instructions>' },
      { role: 'system', content: 'New context' },
    ]);
  });
});
