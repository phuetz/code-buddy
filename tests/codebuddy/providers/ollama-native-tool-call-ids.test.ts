/**
 * When the native /api/chat reply carries no tool-call id (older Ollama
 * servers), the transport used `ollama-tool-<index>`, the SAME id on every
 * turn. Transcript repair keeps the first occurrence of an id: the second
 * turn's call was stripped and its result dropped as an orphan. Ollama
 * 0.32.15 sends ids (checked against a real server: `call_k5r2yube`), so
 * this is latent, but fallback ids must still be unique.
 */
import { describe, it, expect } from 'vitest';
import { fromOllamaNativeResponse, toOpenAiChunk } from '../../../src/codebuddy/providers/ollama-native-transport.js';
import { repairToolCallPairs } from '../../../src/context/transcript-repair.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

const reply = {
  model: 'qwen3.6:27b',
  done: true,
  message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'view_file', arguments: { path: 'README.md' } } }] },
};

function streamedId(): string {
  const chunk = toOpenAiChunk(reply as never, 'qwen3.6:27b', true) as unknown as {
    choices: Array<{ delta: { tool_calls?: Array<{ id: string }> } }>;
  };
  return chunk.choices[0]?.delta.tool_calls?.[0]?.id ?? '';
}

describe('Ollama fallback tool-call ids', () => {
  it('differ from one streamed turn to the next', () => {
    const first = streamedId();
    const second = streamedId();
    expect(first).not.toBe('');
    expect(second).not.toBe(first);
  });

  it('differ from one non-streamed turn to the next', () => {
    const id = (): string => {
      const completion = fromOllamaNativeResponse(reply as never, 'qwen3.6:27b') as unknown as {
        choices: Array<{ message: { tool_calls?: Array<{ id: string }> } }>;
      };
      return completion.choices[0]?.message.tool_calls?.[0]?.id ?? '';
    };
    expect(id()).not.toBe(id());
  });

  it('keep both turns of a two-turn transcript through repair', () => {
    const turn = (id: string, file: string): CodeBuddyMessage[] => [
      { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: file }) } }] } as CodeBuddyMessage,
      { role: 'tool', tool_call_id: id, name: 'view_file', content: `content of ${file}` } as CodeBuddyMessage,
    ];
    const repaired = repairToolCallPairs([
      { role: 'user', content: 'read both files' },
      ...turn(streamedId(), 'README.md'),
      ...turn(streamedId(), 'CHANGELOG.md'),
    ]);
    expect(repaired.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual([
      'content of README.md',
      'content of CHANGELOG.md',
    ]);
  });
});
