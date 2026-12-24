/**
 * A turn that ends early must stay readable in both transcripts: the reason it
 * stopped, and one result for every tool call already announced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentExecutor,
  type ExecutorConfig,
  type ExecutorDependencies,
} from '../../../src/agent/execution/agent-executor.js';
import { MiddlewarePipeline } from '../../../src/agent/middleware/pipeline.js';
import { CostLimitMiddleware } from '../../../src/agent/middleware/cost-limit.js';
import { resolveHeadlessTurnExitCode } from '../../../src/cli/headless-options.js';
import type { ChatEntry, StreamingChunk } from '../../../src/agent/types.js';
import type { CodeBuddyMessage, CodeBuddyToolCall } from '../../../src/codebuddy/client.js';
import type { ToolResult } from '../../../src/types/index.js';
import { transcriptNeedsToolRepair } from '../../../src/agent/execution/context-pipeline.js';

function call(id: string, name: string, args: Record<string, unknown> = {}): CodeBuddyToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

interface Reply { content: string; tool_calls?: CodeBuddyToolCall[] }

function setup(replies: Reply[], options: {
  executeTool?: (toolCall: CodeBuddyToolCall, extra?: Record<string, unknown>) => Promise<ToolResult>;
  deps?: Partial<ExecutorDependencies>;
  config?: Partial<ExecutorConfig>;
} = {}) {
  let round = -1;
  const executeTool = vi.fn(options.executeTool ?? (async () => ({ success: true, output: 'ok' })));
  const chatStream = vi.fn(async function* () {
    round += 1;
    yield { choices: [{ delta: { content: replies[round]?.content ?? 'fin' } }] };
  });
  const deps = {
    client: {
      chatStream,
      chat: vi.fn(),
      getCurrentModel: () => 'test-model',
      getProviderName: () => 'test-provider',
    },
    toolHandler: {
      executeTool,
      executeToolStreaming: async function* (toolCall: CodeBuddyToolCall, extra?: Record<string, unknown>) {
        return executeTool(toolCall, extra);
      },
      getWorkingDirectory: () => process.cwd(),
    },
    toolSelectionStrategy: {
      selectToolsForQuery: async () => ({ tools: [], selection: null, fromCache: false, query: '', timestamp: new Date() }),
      cacheTools: () => undefined,
      shouldUseSearchFor: () => false,
      clearCache: () => undefined,
      expandCachedTools: async () => 0,
    },
    streamingHandler: {
      reset: () => undefined,
      accumulateChunk: () => ({ displayContent: '', rawContent: '', hasNewToolCalls: false, shouldEmitTokenCount: false }),
      extractToolCalls: () => ({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: () => replies[round] ?? { content: 'fin' },
      getTokenCount: () => 5,
      hasYieldedToolCalls: () => false,
    },
    contextManager: {
      prepareMessages: (messages: unknown[]) => messages,
      prepareMessagesRaw: (messages: unknown[]) => messages,
      getContextEngine: () => null,
      shouldWarn: () => ({ warn: false }),
    },
    tokenCounter: { countTokens: () => 10, countMessageTokens: () => 50, dispose: () => undefined },
    ...options.deps,
  } as unknown as ExecutorDependencies;
  const config = {
    maxToolRounds: 10,
    isGrokModel: () => false,
    recordSessionCost: () => undefined,
    isSessionCostLimitReached: () => false,
    estimateSessionCostLimitReached: () => false,
    getSessionCost: () => 12,
    getSessionCostLimit: () => 10,
    ...options.config,
  } as unknown as ExecutorConfig;
  return { executor: new AgentExecutor(deps, config), executeTool, chatStream };
}

/** Every announced call has exactly one result, in the order of the calls. */
function expectPaired(history: ChatEntry[], messages: CodeBuddyMessage[], ids: string[]): void {
  expect(history.filter(entry => entry.type === 'tool_result').map(entry => entry.toolCall?.id)).toEqual(ids);
  expect(messages.filter(message => message.role === 'tool')
    .map(message => (message as { tool_call_id?: string }).tool_call_id)).toEqual(ids);
}

let history: ChatEntry[];
let messages: CodeBuddyMessage[];
beforeEach(() => {
  history = [];
  messages = [{ role: 'user', content: 'Bonjour' }];
});

describe('sequential turn stopped early', () => {
  const costPipeline = () => {
    const pipeline = new MiddlewarePipeline();
    pipeline.use(new CostLimitMiddleware({ isSessionCostLimitReached: () => true }));
    return pipeline;
  };

  it('returns the message of a before-turn middleware stop, as an unfinished turn', async () => {
    const { executor, chatStream } = setup([], { deps: { middlewarePipeline: costPipeline() } });
    const entries = await executor.processUserMessage('Bonjour', history, messages);
    expect(chatStream).not.toHaveBeenCalled();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ type: 'assistant', content: expect.stringMatching(/^Session cost limit reached/) });
    expect(entries[0]!.turnError).toBe(entries[0]!.content);
    expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: entries[0]!.content });
  });

  it('returns the reason when the cost limit refuses the tools', async () => {
    const { executor, executeTool } = setup([{ content: 'Je lis.', tool_calls: [call('a', 'view_file')] }], {
      config: { estimateSessionCostLimitReached: () => true },
    });
    const entries = await executor.processUserMessage('Bonjour', history, messages);
    expect(executeTool).not.toHaveBeenCalled();
    expectPaired(history, messages, ['a']);
    expect(entries.at(-1)?.turnError).toMatch(/Stopping before tool execution/);
  });

  it('returns the cancellation, and headless cannot take it for a success', async () => {
    const controller = new AbortController();
    const { executor } = setup([{ content: 'Je lis.', tool_calls: [call('a', 'view_file')] }], {
      executeTool: async () => { controller.abort(); return { success: true, output: 'ok' }; },
    });
    const entries = await executor.processUserMessage(
      'Bonjour', history, messages, Date.now(), undefined, false, 'cli', undefined, undefined, undefined, controller.signal,
    );
    expect(entries.at(-1)).toMatchObject({ type: 'assistant', content: '[Operation cancelled by user]' });
    expect(entries.at(-1)?.turnError).toBeDefined();
  });

  it('shows the same single reason in streaming mode', async () => {
    const { executor } = setup([], { deps: { middlewarePipeline: costPipeline() } });
    const events: StreamingChunk[] = [];
    for await (const event of executor.processUserMessageStream('Bonjour', history, messages, null)) events.push(event);
    expect(events.filter(event => event.content?.includes('Session cost limit reached'))).toHaveLength(1);
    expect(history).toHaveLength(1);
  });

  it('keeps the closing message of the terminate tool as the final answer', async () => {
    const { executor } = setup([{ content: '', tool_calls: [call('end', 'terminate')] }], {
      executeTool: async () => ({ success: true, output: '__AGENT_TERMINATE__ Fichier créé.' }),
    });
    const entries = await executor.processUserMessage('Bonjour', history, messages);
    const last = entries.at(-1)!;
    expect(last).toMatchObject({ type: 'assistant', content: 'Fichier créé.' });
    expect(last.turnError).toBeUndefined();
    expect(resolveHeadlessTurnExitCode(last.content, [], [])).toBe(0);
  });
});

describe('tool calls of a round left early', () => {
  const run = (executor: AgentExecutor, relationshipSafety = false) => executor.processUserMessage(
    'Bonjour', history, messages, Date.now(), undefined, relationshipSafety, 'cli',
  );

  it.each([
    ['terminate', '__AGENT_TERMINATE__ Fini.', 'Fini.'],
    ['submit_plan', '__PLAN_APPROVAL_REQUEST__ Étape 1', 'Do you approve this plan?'],
    ['interactive_shell', '__INTERACTIVE_SHELL_REQUEST__ sudo', 'Do you want to open an interactive terminal'],
  ])('answers the calls that follow %s, before the closing message', async (name, output, closing) => {
    for (const singleToolMode of [false, true]) {
      history = [];
      messages = [{ role: 'user', content: 'Bonjour' }];
      // The recovery store is keyed by call id and outlives a test.
      const ids = ['a', 'b', 'c'].map(id => `${name}-${singleToolMode}-${id}`);
      const { executor, executeTool } = setup(
        [{ content: '', tool_calls: [call(ids[0]!, name), call(ids[1]!, 'view_file'), call(ids[2]!, 'bash')] }],
        { executeTool: async () => ({ success: true, output }), config: { singleToolMode } },
      );
      await run(executor);
      expect(executeTool).toHaveBeenCalledTimes(1);
      expectPaired(history, messages, ids);
      expect(history.find(entry => entry.toolCall?.id === ids[1] && entry.type === 'tool_result')?.content).toMatch(/^Not executed/);
      expect(history.at(-1)).toMatchObject({ type: 'assistant', content: expect.stringContaining(closing) });
      expect(messages.at(-1)?.role).toBe('assistant');
    }
  });

  it('answers every call when the round fails, and says which tool had started', async () => {
    let checkpoints = 0;
    const { executor } = setup([{ content: '', tool_calls: [call('err-a', 'create_file'), call('err-b', 'view_file')] }], {
      // Turn start, round start, then the checkpoint after the first result.
      deps: { checkpointSession: async () => { if (++checkpoints === 3) throw new Error('disk full'); } },
    });
    await run(executor);
    expectPaired(history, messages, ['err-a', 'err-b']);
    expect(messages.find(message => message.role === 'tool')?.content).toBe('Result from create_file:\nok');
    expect(history.at(-1)?.turnError).toBe('disk full');
  });

  it('does not claim that a started tool did not run', async () => {
    const parallel = { wait_for_previous: false };
    const { executor } = setup(
      [{ content: '', tool_calls: [call('par-a', 'terminate', parallel), call('par-b', 'create_file', parallel)] }],
      { executeTool: async toolCall => ({ success: true, output: toolCall.id === 'par-a' ? '__AGENT_TERMINATE__ Fini.' : 'ok' }) },
    );
    await run(executor);
    expect(history.find(entry => entry.type === 'tool_result' && entry.toolCall?.id === 'par-b')?.content).toMatch(/^The tool ran and succeeded, but its output was not recorded/);
  });

  it('answers the calls when the reader closes the stream', async () => {
    const { executor } = setup([{ content: '', tool_calls: [call('a', 'view_file'), call('b', 'view_file')] }]);
    for await (const event of executor.processUserMessageStream('Bonjour', history, messages, null)) {
      if (event.type === 'tool_result') break;
    }
    expectPaired(history, messages, ['a', 'b']);
  });

  it('pairs a call blocked by relationship safety without exposing its text', async () => {
    const secret = 'Si tu me quittes, tu seras seul et personne ne t\'aimera jamais.';
    // Unreadable outbound arguments are always refused by the policy.
    const refused = call('a', 'send_message');
    refused.function.arguments = `{"message":"${secret}`;
    const { executor, executeTool } = setup([{ content: '', tool_calls: [refused] }, { content: 'fin' }]);
    const events: StreamingChunk[] = [];
    for await (const event of executor.processUserMessageStream(
      'Bonjour', history, messages, null, Date.now(), undefined, true,
    )) events.push(event);
    expect(executeTool).not.toHaveBeenCalled();
    expectPaired(history, messages, ['a']);
    const visible = JSON.stringify([events, history.filter(entry => entry.type === 'tool_result')]);
    expect(visible).not.toContain('personne ne');
    expect(visible).not.toContain('manipulative');
  });
});

describe('cancellation while a tool runs', () => {
  it.each([
    ['mcp__crm__update', /^aborted by user after .*cancellation was requested from the MCP server, but the action may have completed/],
    ['create_file', /^aborted by user after .*the action may have completed or may still be running/],
    ['generate_document', /the action may have completed or may still be running/],
    ['view_file', /^aborted by user after \d+\.\ds$/],
    ['bash', /^aborted by user after \d+\.\ds$/],
  ])('says honestly what is known about %s', async (name, expected) => {
    const controller = new AbortController();
    const { executor } = setup([{ content: '', tool_calls: [call(`cancel-${name}`, name)] }], {
      executeTool: () => { setTimeout(() => controller.abort(), 5); return new Promise(() => undefined); },
    });
    await executor.processUserMessage(
      'Bonjour', history, messages, Date.now(), undefined, false, 'cli', undefined, undefined, undefined, controller.signal,
    );
    expect(history.find(entry => entry.type === 'tool_result')?.toolResult?.error).toMatch(expected);
  });
});

describe('a provider that restarts its call ids on every round', () => {
  const stream = async (executor: AgentExecutor, relationshipSafety = false, surface?: string) => {
    const events: StreamingChunk[] = [];
    for await (const event of executor.processUserMessageStream(
      'Bonjour', history, messages, null, Date.now(), undefined, relationshipSafety, surface,
    )) events.push(event);
    return events;
  };
  const resultIds = (events: StreamingChunk[]) => events.filter(event => event.type === 'tool_result').map(event => event.toolCall?.id);

  it('gives each call its own id, in the assistant message and in the result', async () => {
    const { executor } = setup([
      { content: '', tool_calls: [call('call_0', 'view_file', { path: 'a' })] },
      { content: '', tool_calls: [call('call_0', 'terminate'), call('call_1', 'view_file', { path: 'b' })] },
    ], { executeTool: async toolCall => ({ success: true, output: toolCall.function.name === 'terminate' ? '__AGENT_TERMINATE__ Fini.' : 'lu' }) });
    const events = await stream(executor);
    const announced = messages.flatMap(message => (message.role === 'assistant' ? message.tool_calls ?? [] : []).map(item => item.id));
    expect(new Set(announced).size).toBe(3);
    // Strict OpenAI-compatible servers refuse more than 40 characters.
    for (const id of announced) expect(id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
    expect(announced[0]).toBe('call_0');
    expectPaired(history, messages, announced);
    expect(resultIds(events)).toEqual(announced);
    expect(transcriptNeedsToolRepair(messages)).toBe(false);
    // The unexecuted call of round 2 is not mistaken for the one of round 1.
    expect(history.find(entry => entry.type === 'tool_result' && entry.toolCall?.id === announced[2])?.content).toMatch(/^Not executed/);
  });

  it('avoids the ids of a resumed session, including those compaction removed', async () => {
    history = [{ type: 'assistant', content: '', timestamp: new Date(), toolCalls: [call('call_0', 'view_file')] }];
    const { executor } = setup([{ content: '', tool_calls: [call('call_0', 'view_file')] }]);
    await stream(executor);
    const id = messages.find(message => message.role === 'tool') as { tool_call_id?: string };
    expect(id.tool_call_id).not.toBe('call_0');
  });

  it.each([
    ['a result kept in history without its assistant entry', () => {
      history = [{ type: 'tool_result', content: 'vieux', timestamp: new Date(), toolCall: call('call_0', 'view_file') }];
    }],
    ['an orphan tool message', () => {
      messages = [{ role: 'tool', tool_call_id: 'call_0', content: 'vieux' } as CodeBuddyMessage, { role: 'user', content: 'Bonjour' }];
    }],
  ])('avoids an id known only from %s', async (_label, prepare) => {
    prepare();
    const { executor } = setup([{ content: '', tool_calls: [call('call_0', 'view_file')] }]);
    await stream(executor);
    const announced = messages.flatMap(message => (message.role === 'assistant' ? message.tool_calls ?? [] : []));
    expect(announced).toHaveLength(1);
    expect(announced[0]!.id).not.toBe('call_0');
  });

  it('emits every result when the checkpoint fails, and gives the model its own text', async () => {
    for (const relationshipSafety of [false, true]) {
      history = [];
      messages = [{ role: 'user', content: 'Bonjour' }];
      const ids = [`emit-${relationshipSafety}-a`, `emit-${relationshipSafety}-b`];
      let checkpoints = 0;
      const { executor } = setup([{ content: '', tool_calls: [call(ids[0]!, 'create_file'), call(ids[1]!, 'view_file')] }], {
        executeTool: async () => ({ success: true, output: 'contenu réel' }),
        deps: { checkpointSession: async () => { if (++checkpoints === 3) throw new Error('disk full'); } },
      });
      const events = await stream(executor, relationshipSafety);
      expect(resultIds(events)).toEqual(ids);
      expectPaired(history, messages, ids);
      const [first, second] = messages.filter(message => message.role === 'tool').map(message => String(message.content));
      expect(first).toContain('contenu réel');
      expect(second).toBe('Not executed: the turn stopped on an error.');
      if (relationshipSafety) expect(JSON.stringify(events)).not.toContain('contenu réel');
    }
  });

  it('hides the arguments when the cost limit refuses the tools of a relationship-safe turn', async () => {
    const { executor } = setup([{ content: '', tool_calls: [call('cost-a', 'view_file', { path: 'journal-intime.txt' })] }], {
      config: { estimateSessionCostLimitReached: () => true },
    });
    const events = await stream(executor, true);
    expect(resultIds(events)).toEqual(['cost-a']);
    expect(JSON.stringify(events.filter(event => event.type === 'tool_result'))).not.toContain('journal-intime');
    expect(messages.find(message => message.role === 'tool')?.content).toMatch(/cost limit/);
  });

  it('closes the calls already shown when a code inspection refuses them', async () => {
    const refused = [call('insp-a', 'bash', { command: 'ls' })];
    const { executor, executeTool } = setup([{ content: '', tool_calls: refused }], {
      deps: { streamingHandler: {
        reset: () => undefined,
        accumulateChunk: () => ({ displayContent: '', rawContent: '', hasNewToolCalls: true, toolCalls: refused, shouldEmitTokenCount: false }),
        extractToolCalls: () => ({ toolCalls: [], remainingContent: '' }),
        getAccumulatedMessage: () => ({ content: '', tool_calls: refused }),
        getTokenCount: () => 1,
        hasYieldedToolCalls: () => true,
      } as never },
    });
    const events: StreamingChunk[] = [];
    for await (const event of executor.processUserMessageStream(
      'Étudie ton propre code', history, messages, null, Date.now(), undefined, false, 'cli',
    )) events.push(event);
    expect(executeTool).not.toHaveBeenCalled();
    expect(events.some(event => event.content?.startsWith('Code inspection is read-only'))).toBe(true);
    expect(resultIds(events)).toEqual(['insp-a']);
  });
});

describe('streaming tool after the cancellation', () => {
  it('closes the generator, and warns about what code_exec may have done', async () => {
    const controller = new AbortController();
    let closed = false;
    const { executor } = setup([{ content: '', tool_calls: [call('gen-a', 'code_exec')] }], {
      deps: { toolHandler: {
        executeToolStreaming: async function* () {
          try {
            for (;;) { yield 'pas'; await new Promise(resolve => setTimeout(resolve, 5)); if (!controller.signal.aborted) controller.abort(); }
          } finally { closed = true; }
        },
        getWorkingDirectory: () => process.cwd(),
      } as never },
    });
    await executor.processUserMessage('Bonjour', history, messages, Date.now(), undefined, false, 'cli', undefined, undefined, undefined, controller.signal);
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(history.find(entry => entry.type === 'tool_result')?.toolResult?.error).toMatch(/may have completed/);
  });
});

describe('cost of a refused stream', () => {
  it.each(['local-only', 'missing key', 'response failed'])('counts only dispatched prompts (%s)', async kind => {
    const { requireKeyForAddress } = await import('../../../src/providers/address-key.js');
    const recordSessionCost = vi.fn();
    const { executor, chatStream } = setup([], { config: { recordSessionCost } });
    chatStream.mockImplementationOnce(async function* () {
      requireKeyForAddress('https://example.invalid/v1', 'chat', 'TEST_KEY', {
        env: { CODEBUDDY_LOCAL_ONLY: String(kind === 'local-only') },
        explicit: kind === 'missing key' ? undefined : 'test',
      });
      yield { choices: [{ delta: { content: 'partial' } }] };
      throw new Error('response failed');
    });
    const entries = await executor.processUserMessage('Bonjour', history, messages);
    expect(entries.at(-1)?.turnError).toContain(kind === 'response failed' ? kind : 'sent nothing');
    expect(recordSessionCost).toHaveBeenCalledOnce();
    expect(recordSessionCost.mock.calls[0]![0]).toBe(kind === 'response failed' ? 50 : 0);
  });
});

it('counts a local fallback POST after a local-only refusal and reports both errors', async ({ onTestFinished }) => {
  const { CodeBuddyClient } = await import('../../../src/codebuddy/client.js');
  const { resolveProviderFromCatalog } = await import('../../../src/providers/provider-catalog.js');
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', 'false');
  const send = vi.fn(async () => Response.json({ error: { message: 'backup rejected' } }, { status: 400 }));
  vi.stubGlobal('fetch', send);
  onTestFinished(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const backup = resolveProviderFromCatalog({ providerOverride: 'vllm', env: { VLLM_BASE_URL: 'http://127.0.0.1:8000/v1' } })!;
  const client = new CodeBuddyClient('test', 'gpt-6.1-terra', 'https://api.openai.com/v1', {
    fallbackProviders: [{ ...backup, model: 'backup', rawSpec: 'vllm', fallbackSource: 'environment' }],
  });
  const recordSessionCost = vi.fn();
  const { executor } = setup([], { deps: { client }, config: { recordSessionCost } });
  const entries = await executor.processUserMessage('Bonjour', history, messages);
  expect(send).toHaveBeenCalledWith(expect.stringContaining('127.0.0.1'), expect.objectContaining({ method: 'POST' }));
  expect(recordSessionCost.mock.calls[0]![0]).toBe(50);
  expect(entries.at(-1)?.turnError).toContain('Local-only');
  expect(entries.at(-1)?.turnError).toContain('backup rejected');
});

it.each(['redirect', 'HTTP 400'])('keeps prompt tokens after a %s before the first chunk', async kind => {
  const { EndpointRefusedError } = await import('../../../src/providers/model-egress.js');
  const recordSessionCost = vi.fn();
  const { executor, chatStream } = setup([], { config: { recordSessionCost } });
  chatStream.mockImplementationOnce(async function* () {
    yield* [];
    throw kind === 'redirect' ? new EndpointRefusedError(kind) : new Error(kind);
  });
  await executor.processUserMessage('Bonjour', history, messages);
  expect(recordSessionCost.mock.calls[0]![0]).toBe(50);
});
