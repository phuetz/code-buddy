import { describe, expect, it } from 'vitest';
import { toAnthropicMessages } from '../../../src/codebuddy/providers/anthropic-message-codec.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

describe('Anthropic resumed session roles', () => {
  it('folds intermediate systems without changing signed assistant blocks', () => {
    const signed = [{ type: 'thinking', thinking: 'opaque', signature: 'signed' }, { type: 'text', text: 'LUNE-42' }];
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'Instructions' },
      { role: 'user', content: 'Retiens LUNE-42' },
      { role: 'system', content: 'contexte 1' },
      { role: 'system', content: 'contexte 2' },
      { role: 'assistant', content: 'LUNE-42', anthropic_content: signed },
      { role: 'system', content: 'contexte ancien' },
      { role: 'user', content: 'Quel code ?' },
      { role: 'system', content: 'contexte actuel' },
    ];
    const before = structuredClone(messages);
    const wire = toAnthropicMessages(messages, true);
    expect(wire.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(wire.messages[1]!.content).toEqual(signed);
    expect(JSON.stringify(wire)).toContain('contexte actuel');
    expect(JSON.stringify(wire)).toContain('contexte ancien');
    expect(messages).toEqual(before);
  });
});
