/**
 * runTurnLoop regression: proactive compaction before tool execution must not
 * replace the real tool result with `[result lost during compaction]`.
 *
 * Deterministic local fixture provider (no model, no network). The token
 * counter reports a transcript above the model window so the pre-execution
 * compaction path fires before every tool call, as on Windows with a
 * 4096-token context. The provider answers only when the next request carries
 * the real tool output.
 */
import { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';
import { MessageQueue } from '../../../src/agent/message-queue.js';
import { describe, expect, it, vi } from 'vitest';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import type { StreamingChunk } from '../../../src/agent/types.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };

const LOST = '[result lost during compaction]';

function readCall(id: string, path: string, waitForPrevious?: boolean): Call {
  return {
    id,
    type: 'function',
    function: {
      name: 'read_file',
      arguments: JSON.stringify(waitForPrevious === undefined ? { path } : { path, wait_for_previous: waitForPrevious }),
    },
  };
}

function createDeps(outputs: Record<string, string>): ExecutorDependencies {
  return {
    client: {
      chat: vi.fn(),
      chatStream: vi.fn(),
      getCurrentModel: vi.fn().mockReturnValue('fixture-model'),
      getProviderName: vi.fn().mockReturnValue('fixture'),
    } as never,
    toolHandler: {
      executeTool: vi.fn().mockImplementation(async (toolCall: Call) => {
        const path = JSON.parse(toolCall.function.arguments).path as string;
        return { success: true, output: outputs[path] ?? 'missing' };
      }),
      getWorkingDirectory: vi.fn().mockReturnValue(process.cwd()),
    } as never,
    toolSelectionStrategy: {
      selectToolsForQuery: vi.fn().mockResolvedValue({ tools: [], selection: null, fromCache: false, query: '', timestamp: new Date() }),
      cacheTools: vi.fn(),
      shouldUseSearchFor: vi.fn().mockReturnValue(false),
      clearCache: vi.fn(),
      setActiveSkill: vi.fn(),
      expandCachedTools: vi.fn().mockResolvedValue(0),
    } as never,
    streamingHandler: {
      reset: vi.fn(),
      accumulateChunk: vi.fn().mockReturnValue({ displayContent: '', rawContent: '', hasNewToolCalls: false, shouldEmitTokenCount: false }),
      extractToolCalls: vi.fn().mockReturnValue({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: vi.fn(),
      getTokenCount: vi.fn().mockReturnValue(10),
      hasYieldedToolCalls: vi.fn().mockReturnValue(false),
    } as never,
    // No budget inspection methods: the pipeline takes its full preparation
    // path (compaction + repair), like a context manager over its threshold.
    contextManager: {
      prepareMessages: vi.fn().mockImplementation((m: unknown[]) => m),
      prepareMessagesRaw: vi.fn().mockImplementation((m: unknown[]) => m),
      getContextEngine: vi.fn().mockReturnValue(null),
      shouldWarn: vi.fn().mockReturnValue({ warn: false }),
    } as never,
    tokenCounter: {
      countTokens: vi.fn().mockReturnValue(10),
      // Above 85 % of the default 128k window: compaction fires before each tool.
      countMessageTokens: vi.fn().mockReturnValue(200_000),
      dispose: vi.fn(),
    } as never,
  };
}

function createConfig(maxToolRounds = 6): ExecutorConfig {
  return {
    maxToolRounds,
    isGrokModel: vi.fn().mockReturnValue(false),
    recordSessionCost: vi.fn(),
    isSessionCostLimitReached: vi.fn().mockReturnValue(false),
    estimateSessionCostLimitReached: vi.fn().mockReturnValue(false),
    getSessionCost: vi.fn().mockReturnValue(0),
    getSessionCostLimit: vi.fn().mockReturnValue(10),
  };
}

/**
 * Round 1 returns `calls`. Later rounds answer only if every expected marker is
 * present in a tool message of the request; otherwise they re-issue the calls
 * with fresh ids (what the real model did: re-read until max rounds).
 */
function scriptProvider(deps: ExecutorDependencies, calls: Call[], expected: string[]) {
  const requests: CodeBuddyMessage[][] = [];
  let round = 0;
  let current: Call[] = [];
  const stream = deps.client.chatStream as unknown as ReturnType<typeof vi.fn>;
  const acc = deps.streamingHandler.getAccumulatedMessage as unknown as ReturnType<typeof vi.fn>;
  stream.mockImplementation(async function* (messages: CodeBuddyMessage[]) {
    round += 1;
    requests.push(structuredClone(messages));
    const toolText = messages.filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n');
    if (round === 1) current = calls;
    else if (expected.every((marker) => toolText.includes(marker))) current = [];
    else current = calls.map((c) => ({ ...c, id: `${c.id}_retry${round}` }));
    yield { choices: [{ delta: { content: current.length ? '' : 'Invoice DS-8F32 totals 21.75' } }] };
  });
  acc.mockImplementation(() => ({ content: current.length ? '' : 'Invoice DS-8F32 totals 21.75', tool_calls: current.length ? current : undefined }));
  return { requests, rounds: () => round };
}

async function runStream(executor: AgentExecutor, messages: CodeBuddyMessage[], prompt: string): Promise<StreamingChunk[]> {
  const chunks: StreamingChunk[] = [];
  for await (const chunk of executor.processUserMessageStream(prompt, [], messages, null)) chunks.push(chunk);
  return chunks;
}

function toolContents(request: CodeBuddyMessage[], id: string): unknown[] {
  return request
    .filter((m) => m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === id)
    .map((m) => m.content);
}

describe('runTurnLoop: pending tool calls survive pre-execution compaction', () => {
  it.each(['streaming', 'sequential'])('sends desktop screenshots as images after the entire tool batch (%s)', async (mode) => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=';
    const deps = createDeps({});
    vi.mocked(deps.tokenCounter.countMessageTokens).mockReturnValue(100);
    vi.mocked(deps.toolHandler.executeTool).mockResolvedValue({
      success: true, output: 'Screen captured',
      data: { screenshot: png, screenshotContentType: 'image/png', screenshotWidth: 1, screenshotHeight: 1 },
    });
    const calls: Call[] = ['screen1', 'screen2'].map(id => ({
      id, type: 'function', function: { name: 'computer_control', arguments: '{"action":"snapshot_with_screenshot"}' },
    }));
    const provider = scriptProvider(deps, calls, ['Screen captured']);
    const executor = new AgentExecutor(deps, createConfig());
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Observe the desktop' }];
    if (mode === 'streaming') await runStream(executor, messages, 'Observe the desktop');
    else await executor.processUserMessage('Observe the desktop', [], messages);
    const second = provider.requests[1]!;
    const imageIndex = second.findIndex(m => m.role === 'user' && Array.isArray(m.content)
      && m.content.some(p => p.type === 'image_url' && p.image_url.url === `data:image/png;base64,${png}`));
    expect(imageIndex).toBeGreaterThan(-1);
    for (const call of calls) {
      const index = second.findIndex(m => m.role === 'tool' && m.tool_call_id === call.id);
      expect(index).toBeGreaterThan(-1);
      expect(index).toBeLessThan(imageIndex);
    }
    expect(second.filter(m => m.role === 'tool').map(m => m.content).join('')).not.toContain(png);
  });

  const outputs = {
    'invoice.json': '{"invoice":"DS-8F32","total":21.75}',
    'a.json': '{"a":"ALPHA-REAL"}',
    'b.json': '{"b":"BRAVO-REAL"}',
  };

  it('streaming, single call: the second provider request carries the real result and the model answers', async () => {
    const deps = createDeps(outputs);
    const executor = new AgentExecutor(deps, createConfig());
    const provider = scriptProvider(deps, [readCall('call1', 'invoice.json')], ['DS-8F32']);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Read invoice.json' }];

    const chunks = await runStream(executor, messages, 'Read invoice.json');

    expect(provider.rounds()).toBe(2);
    const second = provider.requests[1]!;
    expect(toolContents(second, 'call1')).toHaveLength(1);
    expect(String(toolContents(second, 'call1')[0])).toContain('DS-8F32');
    expect(JSON.stringify(second)).not.toContain(LOST);
    expect(toolContents(messages, 'call1').map(String).join('')).toContain('DS-8F32');
    // The loop ends on the model's answer, not on the round budget. (The final
    // text itself is asserted on the sequential path: this streaming double
    // reports display content through getAccumulatedMessage, not content chunks.)
    const text = chunks.filter((c) => c.type === 'content').map((c) => c.content).join('');
    expect(text).not.toContain('Maximum tool execution rounds reached');
    expect(chunks.at(-1)?.type).toBe('done');
  });

  it('sequential processUserMessage shares the same loop and the same guarantee', async () => {
    const deps = createDeps(outputs);
    const executor = new AgentExecutor(deps, createConfig());
    const provider = scriptProvider(deps, [readCall('call1', 'invoice.json')], ['DS-8F32']);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Read invoice.json' }];

    const entries = await executor.processUserMessage('Read invoice.json', [], messages);

    expect(provider.rounds()).toBe(2);
    expect(JSON.stringify(provider.requests[1])).not.toContain(LOST);
    expect(entries.some((e) => e.type === 'assistant' && e.content.includes('Invoice DS-8F32'))).toBe(true);
  });

  it('parallel batch: both results are real in the next request', async () => {
    const deps = createDeps(outputs);
    const executor = new AgentExecutor(deps, createConfig());
    const provider = scriptProvider(deps, [readCall('pa', 'a.json'), readCall('pb', 'b.json')], ['ALPHA-REAL', 'BRAVO-REAL']);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Compare a and b' }];

    await runStream(executor, messages, 'Compare a and b');

    expect(provider.rounds()).toBe(2);
    const second = provider.requests[1]!;
    expect(String(toolContents(second, 'pa'))).toContain('ALPHA-REAL');
    expect(String(toolContents(second, 'pb'))).toContain('BRAVO-REAL');
    expect(JSON.stringify(second)).not.toContain(LOST);
  });

  it('ordered batches: compaction before the second call keeps both real results', async () => {
    const deps = createDeps(outputs);
    const executor = new AgentExecutor(deps, createConfig());
    const provider = scriptProvider(
      deps,
      [readCall('sa', 'a.json', true), readCall('sb', 'b.json', true)],
      ['ALPHA-REAL', 'BRAVO-REAL'],
    );
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Read a then b' }];

    await runStream(executor, messages, 'Read a then b');

    expect(provider.rounds()).toBe(2);
    const second = provider.requests[1]!;
    expect(toolContents(second, 'sa')).toHaveLength(1);
    expect(toolContents(second, 'sb')).toHaveLength(1);
    expect(JSON.stringify(second)).not.toContain(LOST);
  });

  it('a genuine orphan in the loaded history is still closed before the provider call', async () => {
    const deps = createDeps(outputs);
    const executor = new AgentExecutor(deps, createConfig());
    const provider = scriptProvider(deps, [readCall('call1', 'invoice.json')], ['DS-8F32']);
    const messages: CodeBuddyMessage[] = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: null, tool_calls: [readCall('history-orphan', 'old.json')] } as CodeBuddyMessage,
      { role: 'user', content: 'Read invoice.json' },
    ];

    await runStream(executor, messages, 'Read invoice.json');

    for (const index of [0, 1]) {
      expect(toolContents(provider.requests[index]!, 'history-orphan')).toEqual([]);
      expect(provider.requests[index]).toContainEqual({
        role: 'assistant', content: '[Missing tool result: read_file (history-orphan)]',
      });
    }
    expect(String(toolContents(provider.requests[1]!, 'call1'))).toContain('DS-8F32');
  });
});

it('repeated compaction: runTurnLoop finishes one steered request after at least six evictions', async () => {
  const prompt = 'Inspect the files in order';
  const steer = 'Keep checking all directories';
  const progress = 'First directory inspected.';
  const clarification = 'Include hidden files';
  const rounds = 16;
  const deps = createDeps({});
  const queue = new MessageQueue();
  queue.setMode('steer');
  deps.messageQueue = queue;
  const manager = new ContextManagerV2({ maxContextTokens: 900, responseReserveTokens: 0 });
  deps.contextManager = manager;
  const requests: CodeBuddyMessage[][] = [];
  let current: Call | undefined;
  vi.mocked(deps.toolHandler.executeTool).mockImplementation(async call => {
    if (call.id === 'file_6') queue.enqueue({ content: steer, source: 'user', timestamp: new Date() });
    return { success: true, output: call.id + ' ' + 'payload '.repeat(100) };
  });
  const stream = deps.client.chatStream as unknown as ReturnType<typeof vi.fn>;
  const acc = deps.streamingHandler.getAccumulatedMessage as unknown as ReturnType<typeof vi.fn>;
  stream.mockImplementation(async function* (messages: CodeBuddyMessage[]) {
    requests.push(structuredClone(messages));
    const i = requests.length;
    if (i === 9) {
      queue.enqueue({ content: clarification, source: 'user', timestamp: new Date() });
      current = undefined;
    } else {
      const file = i > 9 ? i - 1 : i;
      current = file <= rounds ? {
        id: 'file_' + file, type: 'function',
        function: { name: 'inspect_item', arguments: JSON.stringify({ file }) },
      } : undefined;
    }
    yield { choices: [{ delta: { content: current ? '' : i === 9 ? progress : 'Inspection complete' } }] };
  });
  acc.mockImplementation(() => current
    ? { content: '', tool_calls: [current] }
    : { content: requests.length === 9 ? progress : 'Inspection complete' });
  try {
    const executor = new AgentExecutor(deps, createConfig(rounds + 2));
    const entries = await executor.processUserMessage(prompt, [], [{ role: 'user', content: prompt }]);
    expect(entries.at(-1)).toMatchObject({ type: 'assistant', content: 'Inspection complete' });
    expect(requests).toHaveLength(rounds + 2);
    let evictions = 0;
    let previous = 0;
    for (const [i, request] of requests.entries()) {
      const results = request.filter(m => m.role === 'tool');
      const latest = i >= 9 ? i - 1 : i;
      if (latest) expect(String(results.at(-1)?.content)).toContain('file_' + latest + ' ');
      if (i > 0 && i !== 9 && results.length <= previous) evictions++;
      previous = results.length;
      expect(request.some(m => m.role === 'user' && m.content === prompt)).toBe(true);
      if (i >= 6) expect(request.some(m => m.role === 'user' && m.content === steer)).toBe(true);
      if (i >= 9) {
        expect(request.some(m => m.role === 'assistant' && m.content === progress)).toBe(true);
        expect(request.some(m => m.role === 'user' && m.content === clarification)).toBe(true);
      }
      const summaries = request.filter(m => m.role === 'assistant' && /^\[(Conversation Summary|Summary:)/.test(String(m.content)));
      expect(summaries).toHaveLength(evictions ? 1 : 0);
    }
    expect(evictions).toBeGreaterThanOrEqual(6);
  } finally { manager.dispose(); }
}, 30000);
