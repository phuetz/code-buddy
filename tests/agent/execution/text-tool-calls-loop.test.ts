import { describe, expect, it, vi } from 'vitest';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import { StreamingHandler } from '../../../src/agent/streaming/streaming-handler.js';
import type { CodeBuddyMessage, CodeBuddyToolCall } from '../../../src/codebuddy/client.js';

const view = '{"name":"view_file","arguments":{"path":"a.ts"}}';

describe('text tool calls in the turn loop', () => {
  async function turn(first: string, offered = ['view_file']) {
    const replies = [first, 'Terminé.'];
    const executeTool = vi.fn(async (_call: CodeBuddyToolCall) => ({ success: true, output: 'contenu' }));
    const executor = new AgentExecutor({
      client: {
        chatStream: async function* () { yield { choices: [{ delta: { content: replies.shift() } }] }; },
        getCurrentModel: () => 'qwen3:8b',
        getProviderName: () => 'ollama',
      },
      toolHandler: { executeTool, getWorkingDirectory: () => process.cwd() },
      toolSelectionStrategy: {
        selectToolsForQuery: async () => ({
          tools: offered.map(name => ({ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {}, required: [] } } })),
          selection: null, fromCache: false, query: '', timestamp: new Date(),
        }),
        cacheTools: () => undefined,
        shouldUseSearchFor: () => false,
      },
      streamingHandler: new StreamingHandler({ extractToolCalls: true, trackTokens: false }),
      contextManager: { prepareMessages: (m: unknown[]) => m, prepareMessagesRaw: (m: unknown[]) => m, getContextEngine: () => null, shouldWarn: () => ({ warn: false }) },
      tokenCounter: { countTokens: () => 1, countMessageTokens: () => 1 },
    } as unknown as ExecutorDependencies, {
      maxToolRounds: 5, isGrokModel: () => false, recordSessionCost: () => undefined, isSessionCostLimitReached: () => false,
      estimateSessionCostLimitReached: () => false, getSessionCost: () => 0, getSessionCostLimit: () => 10,
    } as unknown as ExecutorConfig);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Lis a.ts' }];
    const entries = await executor.processUserMessage('Lis a.ts', [], messages);
    return { executeTool, messages, entries };
  }

  it('runs an offered call through the ordinary tool handler and pairs its result', async () => {
    const { executeTool, messages, entries } = await turn(`<tool_call>\n${view}\n</tool_call>`);
    expect(executeTool).toHaveBeenCalledTimes(1);
    const executed = executeTool.mock.calls[0]![0];
    expect(executed.function).toEqual({ name: 'view_file', arguments: '{"path":"a.ts"}' });
    expect(messages.find(message => message.role === 'tool')).toMatchObject({ tool_call_id: executed.id });
    expect(executed.id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
    expect(entries.at(-1)?.content).toBe('Terminé.');
  });

  it('keeps a cited example or an unoffered tool as plain text', async () => {
    for (const text of [`Exemple :\n\`\`\`\n<tool_call>${view}</tool_call>\n\`\`\``, '{"name":"bash","arguments":{"command":"ls"}}', 'Lance bash {"command":"ls"}']) {
      const { executeTool, entries } = await turn(text);
      expect(executeTool).not.toHaveBeenCalled();
      expect(entries).toHaveLength(1);
    }
  });
});

describe('what the reader sees while a call is written as text', () => {
  const show = (text: string, size: number) => {
    const handler = new StreamingHandler({ extractToolCalls: true, trackTokens: false });
    const shown: string[] = [];
    for (let at = 0; at < text.length; at += size) {
      shown.push(handler.accumulateChunk({ choices: [{ delta: { content: text.slice(at, at + size) } }] }).displayContent);
    }
    const during = shown.join('');
    const calls = handler.extractToolCalls(['view_file']).toolCalls.length;
    return { during, calls, total: during + handler.flushDisplayContent() };
  };

  it.each([1, 3, 1_000])('never shows a call that runs (chunks of %i)', (size) => {
    const args = '{"path":"a.ts"}';
    for (const text of [
      `<tool_call>\n${view}\n</tool_call>`, view, `\n${view}`, `commentary to=view_file ${args}`,
      `view_file ${args}`,
      `{"arguments":${args},"name":"view_file"}`,
      `<|channel|>analysis<|message|>Je vérifie d'abord.<|end|><|start|>assistant<|channel|>commentary to=view_file <|constrain|>json<|message|>${args}<|call|>`,
      `<|start|>assistant<|channel|>commentary to=view_file <|constrain|>json<|message|>${args}<|call|>`,
      `<|start|>assistant <|channel|>analysis <|message|>Je vérifie d'abord.<|end|><|start|>assistant<|channel|>commentary to=functions.view_file json<|message|>${args}<|call|>`,
      `{"type":"function","name":"view_file","arguments":${args}}`,
      `{ "type" : "function", "name": "view_file", "arguments": ${args}}`,
      `{"id":"call_1","name":"view_file","arguments":${args}}`,
    ]) {
      expect(show(text, size)).toEqual({ during: '', calls: 1, total: '' });
    }
  });

  it.each([1, 3, 1_000])('shows everything else, prose at once (chunks of %i)', (size) => {
    const prose = 'Voici la réponse, en clair.';
    expect(show(prose, size)).toEqual({ during: prose, calls: 0, total: prose });
    const lower = 'view_file lit un fichier.';
    expect(show(lower, size)).toEqual({ during: lower, calls: 0, total: lower });
    const json = '{"version":1,"name":"x"}';
    expect(show(json, size)).toEqual({ during: json, calls: 0, total: json });
    const schema = '{"type":"object","name":"x"}';
    expect(show(schema, size)).toEqual({ during: schema, calls: 0, total: schema });
    // The answer after a leading Harmony header is prose.
    const answer = `<|start|>assistant<|channel|>final<|message|>${prose}`;
    expect(show(answer, size).total).toContain(prose);
    expect(show(answer, size).total).not.toContain('assistant');
    // Held until the end, then given back whole.
    const business = '{"name":"view_file","version":"1.0.0"}';
    expect(show(business, size)).toMatchObject({ calls: 0, total: business });
  });

  it('refuses a call without the offered tools instead of finding nothing', () => {
    const handler = new StreamingHandler({ extractToolCalls: true, trackTokens: false });
    expect(() => (handler as unknown as { extractToolCalls(): unknown }).extractToolCalls()).toThrow(TypeError);
  });
});
