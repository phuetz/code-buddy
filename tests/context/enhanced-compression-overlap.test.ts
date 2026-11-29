/**
 * Enhanced compression (on by default in ContextManagerV2) sent duplicated
 * messages to the provider:
 *  - the "important old messages" loop covered the overlap zone, which was
 *    then appended again as "transition context";
 *  - classifications were indexed on the FULL array (system messages
 *    included) but read on the array without them, then on arrays already
 *    reshaped by an earlier strategy, so the preserve/importance flags
 *    applied to other messages.
 * Measured: 80 tool rounds in an 8 192-token window → 27 duplicated
 * messages in the prepared prompt.
 */
import { describe, it, expect } from 'vitest';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { EnhancedContextCompressor } from '../../src/context/enhanced-compression.js';
import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { createTokenCounter } from '../../src/context/token-counter.js';

function conversation(pairs: number): CodeBuddyMessage[] {
  const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'You are a coding agent.' }];
  for (let i = 0; i < pairs; i++) {
    messages.push({ role: 'user', content: `question number ${i}: what does module ${i} do? ${'detail '.repeat(20)}` });
    messages.push({ role: 'assistant', content: `answer number ${i}: module ${i} parses input. ${'context '.repeat(20)}` });
  }
  return messages;
}

function toolTranscript(rounds: number): CodeBuddyMessage[] {
  const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'You are a coding agent.' }];
  for (let r = 0; r < rounds; r++) {
    messages.push({ role: 'user', content: `question ${r}: please inspect file_${r}.ts and report` });
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_${r}`, type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: `file_${r}.ts` }) } }],
    } as CodeBuddyMessage);
    messages.push({ role: 'tool', tool_call_id: `call_${r}`, name: 'view_file', content: `export const v${r} = ${r};\n${'x'.repeat(300)}` } as CodeBuddyMessage);
    messages.push({ role: 'assistant', content: `file_${r}.ts exports v${r}` });
  }
  return messages;
}

function duplicatedTexts(messages: CodeBuddyMessage[]): string[] {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const message of messages) {
    if (message.role === 'system' || typeof message.content !== 'string') continue;
    const key = `${message.role}:${message.content}`;
    if (seen.has(key)) duplicates.push(key.slice(0, 60));
    seen.add(key);
  }
  return duplicates;
}

describe('enhanced compression never emits a message twice', () => {
  it.each([0.95, 0.9, 0.8, 0.7])('compress() at %s of the original size', (ratio) => {
    const compressor = new EnhancedContextCompressor(createTokenCounter('gpt-4'), { enableArchiving: false });
    const messages = conversation(40);
    const total = compressor.compress(messages, Number.MAX_SAFE_INTEGER).metrics.originalTokens;
    const result = compressor.compress(messages, Math.floor(total * ratio));
    expect(new Set(result.messages).size).toBe(result.messages.length);
    expect(duplicatedTexts(result.messages)).toEqual([]);
  });

  it('ContextManagerV2.prepareMessages on a long tool session', () => {
    const manager = new ContextManagerV2({ maxContextTokens: 8192, responseReserveTokens: 512, model: 'gpt-4' });
    const prepared = manager.prepareMessages(toolTranscript(80));
    expect(duplicatedTexts(prepared)).toEqual([]);
  });
});
