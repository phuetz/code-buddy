import { describe, expect, it } from 'vitest';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { EnhancedContextCompressor } from '../../src/context/enhanced-compression.js';
import { createTokenCounter } from '../../src/context/token-counter.js';

describe('Mission G1 — Trou 2 : compaction qui perd un tool_call sans son résultat', () => {
  it('EnhancedContextCompressor.hardTruncate ne doit jamais conserver un assistant tool_calls dont le tool_result a été tronqué', () => {
    const tokenCounter = createTokenCounter('gpt-4');
    const compressor = new EnhancedContextCompressor(tokenCounter, {
      enableArchiving: false,
      slidingWindow: {
        windowSize: 5,
        overlapSize: 0,
        summarizeOldMessages: false,
      },
    });

    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'Base system prompt.' },
      { role: 'user', content: 'Run command.' },
      {
        role: 'assistant',
        content: 'I call the tool now.',
        tool_calls: [
          {
            id: 'call_deploy_42',
            type: 'function',
            function: { name: 'deploy', arguments: '{"env":"staging"}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_deploy_42',
        content: `Very large deployment logs ${'LOG_LINE '.repeat(800)}`,
      } as CodeBuddyMessage,
      {
        role: 'user',
        content: 'LATEST_REQUEST is deployment done?',
      },
    ];

    // Budget : permet à l'assistant (court) de rentrer, mais pas au tool_result (très lourd).
    const result = compressor.compress(messages, 95);

    // A small budget must evict the entire historical group, including
    // small siblings. With room, require the actual results byte for byte.
    expect(result.messages.at(-1)).toEqual(messages.at(-1));
    expect(result.messages.filter(m => m.role === 'assistant' || m.role === 'tool')).toEqual([
      { role: 'assistant', content: expect.stringMatching(/^\[Conversation Summary\]\n\d+ earlier messages/) },
    ]);
    expect(compressor.compress(messages, 10000).messages).toEqual(messages);
  });

  it('EnhancedContextCompressor avec multi-tool ne doit pas conserver un tool_call partiel sans son résultat', () => {
    const tokenCounter = createTokenCounter('gpt-4');
    const compressor = new EnhancedContextCompressor(tokenCounter, {
      enableArchiving: false,
      slidingWindow: {
        windowSize: 10,
        overlapSize: 0,
        summarizeOldMessages: false,
      },
    });

    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'Base system prompt.' },
      { role: 'user', content: 'Execute operations.' },
      {
        role: 'assistant',
        content: 'I call two tools.',
        tool_calls: [
          {
            id: 'call_alpha_1',
            type: 'function',
            function: { name: 'op_alpha', arguments: '{}' },
          },
          {
            id: 'call_beta_2',
            type: 'function',
            function: { name: 'op_beta', arguments: '{}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_alpha_1',
        content: 'Small alpha output',
      } as CodeBuddyMessage,
      {
        role: 'tool',
        tool_call_id: 'call_beta_2',
        content: `Very large beta output ${'DATA_ROW '.repeat(600)}`,
      } as CodeBuddyMessage,
      {
        role: 'user',
        content: 'LATEST_REQUEST give me the final answer',
      },
    ];

    const result = compressor.compress(messages, 95);

    // A small budget must evict the entire historical group, including
    // small siblings. With room, require the actual results byte for byte.
    expect(result.messages.at(-1)).toEqual(messages.at(-1));
    expect(result.messages.filter(m => m.role === 'assistant' || m.role === 'tool')).toEqual([
      { role: 'assistant', content: expect.stringMatching(/^\[Conversation Summary\]\n\d+ earlier messages/) },
    ]);
    expect(compressor.compress(messages, 10000).messages).toEqual(messages);
  });
});
