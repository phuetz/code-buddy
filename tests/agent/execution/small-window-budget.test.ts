/**
 * On a small window, context blocks and tool schemas can weigh more than the
 * transcript. Counts, thresholds and tool-output budgets must follow the
 * request really sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentExecutor,
  type ExecutorConfig,
  type ExecutorDependencies,
} from '../../../src/agent/execution/agent-executor.js';
import { compactTurnMessagesInPlace, prepareTurnMessages, transcriptNeedsToolRepair } from '../../../src/agent/execution/context-pipeline.js';
import { createTokenCounter } from '../../../src/context/token-counter.js';
import { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';
import { getGlobalEventBus } from '../../../src/events/event-bus.js';
import { getUserHooksManager } from '../../../src/hooks/user-hooks.js';
import type { CodeBuddyMessage, CodeBuddyTool, CodeBuddyToolCall } from '../../../src/codebuddy/client.js';
import type { ChatEntry, StreamingChunk } from '../../../src/agent/types.js';

const tokenCounter = createTokenCounter('gpt-4');
const BIG_DESCRIPTION = 'Lire un fichier du projet et rendre son contenu. '.repeat(60);

function tool(name: string, description: string): CodeBuddyTool {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties: {}, required: [] } } };
}

/** One round calling `outputs.length` tools, then a final answer. */
function setup(outputs: string[], tools: CodeBuddyTool[] = [], prefix = 'w') {
  const calls: CodeBuddyToolCall[] = outputs.map((_output, index) => ({
    id: `${prefix}-${index}`, type: 'function', function: { name: 'inspect', arguments: '{}' },
  }));
  const sent: CodeBuddyMessage[][] = [];
  const recordSessionCost = vi.fn();
  const executor = new AgentExecutor({
    client: {
      chatStream: vi.fn(async function* (messages: CodeBuddyMessage[]) {
        sent.push(structuredClone(messages));
        yield { choices: [{ delta: { content: 'x' } }] };
      }),
      getCurrentModel: () => 'qwen3:8b',
      getProviderName: () => 'ollama',
    },
    toolHandler: {
      executeTool: async (toolCall: CodeBuddyToolCall) => ({ success: true, output: outputs[calls.findIndex(c => c.id === toolCall.id)] }),
      getWorkingDirectory: () => process.cwd(),
    },
    toolSelectionStrategy: {
      selectToolsForQuery: async () => ({ tools, selection: null, fromCache: false, query: '', timestamp: new Date() }),
      cacheTools: () => undefined,
      shouldUseSearchFor: () => false,
    },
    streamingHandler: {
      reset: () => undefined,
      accumulateChunk: () => ({ displayContent: '', rawContent: '', hasNewToolCalls: false, shouldEmitTokenCount: false }),
      extractToolCalls: () => ({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: () => (sent.length === 1 && calls.length > 0 ? { content: '', tool_calls: calls } : { content: 'fin' }),
      getTokenCount: () => 5,
      hasYieldedToolCalls: () => false,
    },
    contextManager: new ContextManagerV2({ model: 'qwen3:8b', maxContextTokens: 8192, responseReserveTokens: 1024 }),
    tokenCounter,
  } as unknown as ExecutorDependencies, {
    maxToolRounds: 5,
    isGrokModel: () => false,
    recordSessionCost,
    isSessionCostLimitReached: () => false,
    estimateSessionCostLimitReached: () => false,
    getSessionCost: () => 0,
    getSessionCostLimit: () => 10,
  } as unknown as ExecutorConfig);
  return { executor, sent, recordSessionCost };
}

const count = (messages: CodeBuddyMessage[]) =>
  tokenCounter.countMessageTokens(messages as Parameters<typeof tokenCounter.countMessageTokens>[0]);

beforeEach(() => { vi.stubEnv('CODEBUDDY_MAX_CONTEXT', '8192'); });
afterEach(() => { vi.unstubAllEnvs(); });

describe('tokens of the request really sent', () => {
  it('counts turn-only context and tool schemas', async () => {
    const schemas = [tool('inspect', BIG_DESCRIPTION)];
    const { executor, sent, recordSessionCost } = setup([], schemas);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Bonjour' }];
    await executor.processUserMessage('Bonjour', [], messages, Date.now(), undefined, false, undefined, undefined, 'Position : Épinay. '.repeat(200));
    const expected = count(sent[0]!) + tokenCounter.countTokens(JSON.stringify(schemas[0]));
    const recorded = recordSessionCost.mock.calls[0]![0] as number;
    expect(expected).toBeGreaterThan(1_500);
    // Batches add a few framing tokens to a single recount.
    expect(Math.abs(recorded - expected)).toBeLessThanOrEqual(10);
  });

  it('announces a growing size after each tool round', async () => {
    const { executor } = setup(['ligne\n'.repeat(50)], [tool('inspect', BIG_DESCRIPTION)], 'grow');
    const events: StreamingChunk[] = [];
    for await (const event of executor.processUserMessageStream('Bonjour', [], [{ role: 'user', content: 'Bonjour' }], null)) events.push(event);
    const sizes = events.filter(event => event.type === 'token_count').map(event => event.tokenCount!);
    expect(sizes.at(-1)!).toBeGreaterThan(tokenCounter.countTokens(BIG_DESCRIPTION));
  });
});

describe('tool output on a nearly full 8k window', () => {
  const line = 'export const valeur = calculer(premier, second); // détail\n';
  const toolTexts = (history: CodeBuddyMessage[]) => history.filter(message => message.role === 'tool').map(message => String(message.content));

  it('fits the room left instead of the 8 000 character floor', async () => {
    const output = line.repeat(120);
    expect(output.length).toBeLessThan(8_000);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: `Contexte : ${'mot '.repeat(4_400)}` }];
    const { executor } = setup([output], [], 'full');
    await executor.processUserMessage('Bonjour', [] as ChatEntry[], messages);
    const [text] = toolTexts(messages);
    expect(tokenCounter.countTokens(text!)).toBeLessThan(700);
    expect(text).toContain('restore_context');
  });

  it('shares the room between the calls of one round', async () => {
    const outputs = Array.from({ length: 6 }, (_v, index) => `${index}\n${line.repeat(130)}`);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: `Contexte : ${'mot '.repeat(2_500)}` }];
    const { executor, sent } = setup(outputs, [], 'share');
    await executor.processUserMessage('Bonjour', [] as ChatEntry[], messages);
    expect(count(sent[1]!)).toBeLessThan(8_192 - 1_024);
    const sizes = toolTexts(messages).map(text => text.length);
    expect(sizes.at(-1)!).toBeLessThan(sizes[0]!);
  });

  it('leaves the same output whole when the window has room', async () => {
    vi.stubEnv('CODEBUDDY_MAX_CONTEXT', '131072');
    const wide = Array.from({ length: 30 }, () => 'x'.repeat(200)).join('\n');
    // More lines than the head and tail kept by a truncation.
    const long = Array.from({ length: 200 }, (_v, index) => `ligne ${index} du fichier court`).join('\n');
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Bonjour' }];
    const { executor } = setup([wide, long], [], 'room');
    await executor.processUserMessage('Bonjour', [] as ChatEntry[], messages);
    expect(toolTexts(messages)[0]).toContain(wide);
    expect(toolTexts(messages)[1]).toContain(long);
  });

  it('goes below the usual minimum once the window is full', async () => {
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: `Contexte : ${'mot '.repeat(6_100)}` }];
    const { executor } = setup(Array.from({ length: 4 }, (_v, index) => `${index}\n${line.repeat(60)}`), [], 'starved');
    await executor.processUserMessage('Bonjour', [] as ChatEntry[], messages);
    const sizes = toolTexts(messages).map(text => tokenCounter.countTokens(text));
    expect(sizes).toHaveLength(4);
    expect(Math.max(...sizes)).toBeLessThan(200);
  });
});

it('slims old tool results when blocks and schemas fill the window', () => {
  const manager = new ContextManagerV2({ model: 'qwen3:8b', maxContextTokens: 8192, responseReserveTokens: 1024 });
  const messages: CodeBuddyMessage[] = [
    { role: 'user', content: 'Lis le fichier' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'old', type: 'function', function: { name: 'view_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'old', content: 'mot '.repeat(2_000) } as CodeBuddyMessage,
    { role: 'assistant', content: 'Lu.' },
    { role: 'user', content: 'Merci, continue' },
  ];
  expect(prepareTurnMessages(manager, messages)).toEqual(messages);
  const prepared = prepareTurnMessages(manager, messages, { reservedTokens: 5_000 });
  expect(String(prepared[2]!.content)).toContain('restore_context({"identifier":"old"})');
  expect(prepared.at(-1)).toEqual(messages.at(-1));
});

describe('conversation without old tool results on an 8k window', () => {
  const newManager = () => new ContextManagerV2({ model: 'qwen3:8b', maxContextTokens: 8192, responseReserveTokens: 1024 });
  const LIMIT = Math.floor((8192 - 1024) * 0.95);
  const RESERVED = 4_000;
  const talk = (turns: number): CodeBuddyMessage[] => [
    { role: 'system', content: 'Tu es un assistant.' },
    ...Array.from({ length: turns }, (_v, index): CodeBuddyMessage[] => [
      { role: 'user', content: `Question ${index} : ${'mot '.repeat(140)}` },
      { role: 'assistant', content: `Réponse ${index} : ${'mot '.repeat(140)}` },
    ]).flat(),
    { role: 'user', content: 'Dernière demande, à garder.' },
  ];

  it('really compacts what is sent', () => {
    const messages = talk(12);
    expect(count(messages)).toBeGreaterThan(LIMIT - RESERVED);
    expect(count(messages)).toBeLessThan(LIMIT * 0.75);
    const prepared = prepareTurnMessages(newManager(), messages, { reservedTokens: RESERVED });
    expect(count(prepared)).toBeLessThanOrEqual(LIMIT - RESERVED);
    expect(prepared.at(-1)).toEqual(messages.at(-1));
    expect(messages).toHaveLength(26);
  });

  it('compacts in place around the round in flight, once', () => {
    const inFlight: CodeBuddyMessage = {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'vol', type: 'function', function: { name: 'view_file', arguments: '{}' } }],
    };
    const messages = [...talk(12), inFlight];
    const manager = newManager();
    const options = { reservedTokens: RESERVED, pendingToolCallIds: ['vol'] };
    expect(compactTurnMessagesInPlace(manager, messages, options)).toBe(true);
    expect(count(messages)).toBeLessThanOrEqual(LIMIT - RESERVED);
    expect(messages.at(-1)).toBe(inFlight);
    expect(messages.at(-2)?.content).toBe('Dernière demande, à garder.');
    messages.push({ role: 'tool', tool_call_id: 'vol', content: 'lu' } as CodeBuddyMessage);
    expect(transcriptNeedsToolRepair(messages)).toBe(false);
    // Already small enough: a second pass changes nothing.
    expect(compactTurnMessagesInPlace(manager, messages, { reservedTokens: RESERVED })).toBe(false);
  });

  it('sends the turn anyway when blocks leave no room for the current request', () => {
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'mot '.repeat(2_500) }];
    expect(prepareTurnMessages(newManager(), messages, { reservedTokens: 6_500 })).toEqual(messages);
  });

  describe('when the current request alone exceeds the room left', () => {
    // Old exchanges ~2 500 tokens, current request ~3 000, 4 000 reserved.
    const crowded = (): CodeBuddyMessage[] => [
      ...talk(8).slice(0, -1),
      { role: 'user', content: `À garder : ${'mot '.repeat(2_950)}` },
    ];

    it('still drops the old exchanges and keeps the request whole', () => {
      const messages = crowded();
      const last = messages.at(-1)!;
      expect(count([last])).toBeGreaterThan(LIMIT - RESERVED);
      expect(count(messages)).toBeLessThan(LIMIT);
      const prepared = prepareTurnMessages(newManager(), messages, { reservedTokens: RESERVED });
      expect(prepared.at(-1)).toEqual(last);
      expect(prepared[0]).toEqual(messages[0]);
      expect(count(prepared)).toBeLessThan(count([messages[0]!, last]) + 400);
    });

    it('keeps the round in progress and its results together', () => {
      const messages: CodeBuddyMessage[] = [
        ...crowded(),
        { role: 'assistant', content: null, tool_calls: [{ id: 'r', type: 'function', function: { name: 'view_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'r', content: 'lu' } as CodeBuddyMessage,
      ];
      const prepared = prepareTurnMessages(newManager(), messages, { reservedTokens: RESERVED });
      expect(prepared.slice(-3)).toEqual(messages.slice(-3));
      expect(count(prepared)).toBeLessThan(count(messages) - 1_500);
      expect(transcriptNeedsToolRepair(prepared)).toBe(false);
    });

    it('compacts once: one hook call, one start and one end', () => {
      const bus = getGlobalEventBus();
      const seen: string[] = [];
      const before = () => { seen.push('pre'); };
      const after = () => { seen.push('post'); };
      bus.on('context:pre_compact', before);
      bus.on('context:post_compact', after);
      const hook = vi.spyOn(getUserHooksManager(process.cwd()), 'runPreCompact').mockReturnValue(undefined);
      try {
        const manager = newManager();
        // The request fits the reduced limit, but not together with the
        // instructions: the first attempt could only fail after its hook.
        const messages: CodeBuddyMessage[] = [
          { role: 'system', content: `Consignes : ${'mot '.repeat(1_500)}` },
          ...talk(8).slice(1, -1),
          { role: 'user', content: `À garder : ${'mot '.repeat(2_400)}` },
        ];
        const prepared = prepareTurnMessages(manager, messages, { reservedTokens: RESERVED });
        expect(prepared.at(-1)).toEqual(messages.at(-1));
        expect(seen).toEqual(['pre', 'post']);
        expect(hook).toHaveBeenCalledTimes(1);
      } finally {
        hook.mockRestore();
        bus.off('context:pre_compact', before);
        bus.off('context:post_compact', after);
      }
    });
  });

  it('forgets the summaries of an attempt that failed', () => {
    const manager = newManager();
    const failed = () => manager.withReservedTokens(10, () => {
      (manager as unknown as { summaries: unknown[] }).summaries.push({ content: 'essai', tokenCount: 1 });
      throw new Error('échec');
    });
    expect(failed).toThrow('échec');
    expect(manager.getMemoryMetrics().summaryCount).toBe(0);
  });

  it('leaves the limit unchanged after the preparation', () => {
    const manager = newManager();
    prepareTurnMessages(manager, talk(12), { reservedTokens: RESERVED });
    expect(manager.effectiveLimit).toBe(LIMIT);
  });

  it('counts the turn-only blocks of the request (position, companion)', async () => {
    const { executor, sent } = setup([], [], 'position');
    const messages = talk(12);
    await executor.processUserMessage(
      'Bonjour', [], messages, Date.now(), undefined, false, undefined, undefined, 'Position : Épinay. '.repeat(700),
    );
    expect(count(sent[0]!)).toBeLessThanOrEqual(LIMIT);
  });
});
