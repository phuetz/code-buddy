import * as voiceLatency from '../../../src/sensory/voice-latency.js';
import { FactsMemoryService, setFactsMemorySessionClient } from '../../../src/memory/facts-memory.js';
import { protectedUserDataPaths } from '../../../src/security/user-data-scope.js';
/**
 * Comprehensive Tests for AgentExecutor
 *
 * Tests the core agentic loop that handles sequential and streaming
 * message processing, tool execution rounds, cost limits, abort handling,
 * middleware pipeline integration, and message queue steering.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { canonical } from '../../helpers/shell-path.js';
import os from 'node:os';
import path from 'node:path';
import { AgentExecutor, ExecutorDependencies, ExecutorConfig } from '../../../src/agent/execution/agent-executor';
import type { ChatEntry, StreamingChunk } from '../../../src/agent/types';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client';
import { logger } from '../../../src/utils/logger.js';
import { YIELD_SIGNAL } from '../../../src/agent/execution/yield-coordinator.js';
import { INTERACTIVE_SHELL_SIGNAL } from '../../../src/agent/execution/turn-signals.js';
import {
  getLatencyOptimizer,
  getStreamingOptimizer,
  resetOptimizers,
} from '../../../src/optimization/latency-optimizer.js';
import { MiddlewarePipeline } from '../../../src/agent/middleware/pipeline.js';
import { CostLimitMiddleware } from '../../../src/agent/middleware/cost-limit.js';
import {
  getFleetRegistry,
  _resetFleetRegistryForTests,
  type ActiveListenerEntry,
} from '../../../src/fleet/fleet-registry.js';
import {
  getProgressTracker,
  _resetForTests as _resetProgressTrackerForTests,
} from '../../../src/agent/planner/progress-default-sink.js';

// ---------------------------------------------------------------------------
// Mock modules
// ---------------------------------------------------------------------------

jest.mock('../../../src/utils/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('../../../src/errors/index.js', () => ({
  getErrorMessage: jest.fn().mockImplementation((err: unknown) => (err as Error)?.message || String(err)),
}));

jest.mock('../../../src/utils/sanitize.js', () => ({
  sanitizeToolResult: jest.fn().mockImplementation((text: string) => text),
}));

// Mock lessons-tracker globally so the décision #4 sentinel test can pin
// observable injection. Other tests use trivial queries (ctxLevel.lessons = false)
// or don't assert messages content, so the mock is safe across the suite.
jest.mock('../../../src/agent/lessons-tracker.js', () => ({
  getLessonsTracker: jest.fn(() => ({
    buildContextBlock: () => 'PHASE_A_LESSONS_SENTINEL',
  })),
}));

// Wrap injectNextRoundContext in a spy at the module boundary. Behavior is
// preserved (the wrapped fn calls through), but inspection becomes possible.
// The décision #4 sentinel asserts this spy is called by streaming when
// running multi-round — fails today (streaming doesn't call it),
// passes after décision #4 is applied.
jest.mock('../../../src/agent/execution/context-pipeline.js', async () => {
  const actual = await jest.requireActual<typeof import('../../../src/agent/execution/context-pipeline.js')>(
    '../../../src/agent/execution/context-pipeline.js'
  );
  return {
    ...actual,
    injectInitialContext: jest.fn(actual.injectInitialContext),
    injectNextRoundContext: jest.fn(actual.injectNextRoundContext),
    runJitContextDiscovery: jest.fn(actual.runJitContextDiscovery),
  };
});

// Late import so the mocked symbols are captured.
import {
  injectInitialContext as injectInitialContextMock,
  injectNextRoundContext as injectNextRoundContextMock,
  runJitContextDiscovery as runJitContextDiscoveryMock,
} from '../../../src/agent/execution/context-pipeline.js';

// ---------------------------------------------------------------------------
// Helpers to create mock dependencies
// ---------------------------------------------------------------------------

function createMockDeps(overrides: Partial<ExecutorDependencies> = {}): ExecutorDependencies {
  return {
    client: {
      chat: jest.fn().mockResolvedValue({
        choices: [{ message: { content: 'Test response', tool_calls: null } }],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      }),
      chatStream: jest.fn().mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Test ' } }] };
        yield { choices: [{ delta: { content: 'response' } }] };
      }),
      getCurrentModel: jest.fn().mockReturnValue('test-model'),
      getProviderName: jest.fn().mockReturnValue('test-provider'),
    } as any,
    toolHandler: {
      executeTool: jest.fn().mockResolvedValue({ success: true, output: 'Tool result' }),
      executeStrictSelfInspectionTool: jest.fn().mockResolvedValue({
        success: true,
        output: 'Strict self-inspection result',
      }),
      executeToolStreaming: jest.fn().mockImplementation(async function* () {
        yield 'stream chunk';
        return { success: true, output: 'streamed' };
      }),
      getWorkingDirectory: jest.fn().mockReturnValue(process.cwd()),
    } as any,
    toolSelectionStrategy: {
      selectToolsForQuery: jest.fn().mockResolvedValue({
        tools: [],
        selection: null,
        fromCache: false,
        query: '',
        timestamp: new Date(),
      }),
      cacheTools: jest.fn(),
      shouldUseSearchFor: jest.fn().mockReturnValue(false),
      clearCache: jest.fn(),
      setActiveSkill: jest.fn(),
      expandCachedTools: jest.fn().mockResolvedValue(1),
    } as any,
    streamingHandler: {
      reset: jest.fn(),
      accumulateChunk: jest.fn().mockReturnValue({
        displayContent: '',
        rawContent: '',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      }),
      extractToolCalls: jest.fn().mockReturnValue({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: jest.fn().mockReturnValue({ content: 'Test response', tool_calls: undefined }),
      getTokenCount: jest.fn().mockReturnValue(50),
      hasYieldedToolCalls: jest.fn().mockReturnValue(false),
    } as any,
    contextManager: {
      prepareMessages: jest.fn().mockImplementation((msgs: unknown[]) => msgs),
      prepareMessagesRaw: jest.fn().mockImplementation((msgs: unknown[]) => msgs),
      getContextEngine: jest.fn().mockReturnValue(null),
      shouldWarn: jest.fn().mockReturnValue({ warn: false }),
    } as any,
    tokenCounter: {
      countTokens: jest.fn().mockReturnValue(100),
      countMessageTokens: jest.fn().mockReturnValue(500),
      dispose: jest.fn(),
    } as any,
    ...overrides,
  };
}

function createMockConfig(overrides: Partial<ExecutorConfig> = {}): ExecutorConfig {
  return {
    maxToolRounds: 50,
    isGrokModel: jest.fn().mockReturnValue(false),
    recordSessionCost: jest.fn(),
    isSessionCostLimitReached: jest.fn().mockReturnValue(false),
    estimateSessionCostLimitReached: jest.fn().mockReturnValue(false),
    getSessionCost: jest.fn().mockReturnValue(0),
    getSessionCostLimit: jest.fn().mockReturnValue(10),
    ...overrides,
  };
}

/**
 * Helper to setup LLM flow mocks for the unified runTurnLoop path.
 * After Phase D of task #5, both processUserMessage (sequential collector)
 * and processUserMessageStream consume runTurnLoop, which uses chatStream
 * and streamingHandler. Tests must mock the streaming flow even when
 * testing the sequential adapter — the legacy `client.chat` mock is no
 * longer hit by either path.
 *
 * Each `responses[]` entry corresponds to one LLM round.
 */
type LLMResponse = {
  content: string;
  tool_calls?: ReturnType<typeof makeToolCall>[];
};
function setupLLMFlow(d: ExecutorDependencies, responses: LLMResponse[]) {
  const stream = d.client.chatStream as jest.Mock;
  const acc = d.streamingHandler.getAccumulatedMessage as jest.Mock;
  for (const r of responses) {
    stream.mockImplementationOnce(async function* () {
      yield { choices: [{ delta: { content: r.content } }] };
    });
    acc.mockReturnValueOnce({
      content: r.content,
      tool_calls: r.tool_calls,
    });
  }
  (d.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
    toolCalls: [],
    remainingContent: '',
  });
}

function makeToolCall(name: string, args: Record<string, unknown> = {}, id?: string) {
  return {
    id: id || `call_${name}_${Date.now()}`,
    type: 'function' as const,
    function: {
      name,
      arguments: JSON.stringify(args),
    },
  };
}

/** Collect all chunks from an async generator */
async function collectChunks(gen: AsyncGenerator<StreamingChunk>): Promise<StreamingChunk[]> {
  const chunks: StreamingChunk[] = [];
  for await (const chunk of gen) {
    chunks.push(chunk);
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AgentExecutor', () => {
  let deps: ExecutorDependencies;
  let config: ExecutorConfig;
  let executor: AgentExecutor;

  beforeEach(() => {
    jest.clearAllMocks();
    deps = createMockDeps();
    config = createMockConfig();
    executor = new AgentExecutor(deps, config);
  });

  it('measures the first raw provider delta without counting the context warning', async () => {
    vi.stubEnv('CODEBUDDY_VOICE_ACT_SHORT', 'true');
    const trace = vi.spyOn(voiceLatency, 'traceVoiceLatency');
    const observed = () => trace.mock.calls.filter(([phase]) => phase === 'act_provider_first_delta');
    (deps.contextManager.shouldWarn as jest.Mock).mockReturnValue({ warn: true, message: 'CONTEXT_WARNING_SENTINEL' });
    (deps.streamingHandler.accumulateChunk as jest.Mock)
      .mockReturnValueOnce({ displayContent: '', rawContent: '', hasNewToolCalls: false, shouldEmitTokenCount: false })
      .mockReturnValueOnce({ displayContent: 'Test response', rawContent: 'Test response', hasNewToolCalls: false, shouldEmitTokenCount: false });
    (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
      expect(observed()).toHaveLength(0);
      yield { choices: [{ delta: { role: 'assistant' } }] };
      expect(observed()).toHaveLength(0);
      yield { choices: [{ delta: { content: 'Test response' } }] };
    });
    try {
      const events = await collectChunks(executor.processUserMessageStream('Hello', [], [], null,
        Date.now(), undefined, false, 'voice'));
      expect(observed()).toHaveLength(1);
      const warning = events.find(event => event.content?.includes('CONTEXT_WARNING_SENTINEL'));
      expect(warning).toBeDefined();
      expect(warning?.origin).toBeUndefined();
      expect(events.some(event => event.origin === 'provider' && event.content?.includes('Test response'))).toBe(true);
    } finally { trace.mockRestore(); vi.unstubAllEnvs(); }
  });

  it('passes sequential transport cancellation to the provider and runs no tool after abort', async () => {
    const controller = new AbortController();
    let providerSignal: AbortSignal | undefined;
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    (deps.client.chatStream as jest.Mock).mockImplementation(async function* (_messages, _tools, options) {
      providerSignal = options.signal;
      await new Promise((_resolve, reject) => {
        providerSignal!.addEventListener('abort', () => reject(new Error('transport aborted')), { once: true });
      });
      yield { choices: [{ delta: { content: 'must never arrive' } }] };
    });
    const pending = executor.processUserMessage('Hello', [], [], Date.now(), undefined, false, 'slack', undefined, undefined, undefined, controller.signal);
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    controller.abort();
    await pending;
    expect(providerSignal?.aborted).toBe(true);
    expect(deps.client.chatStream).toHaveBeenCalledTimes(1);
    expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('keeps concurrent sequential and streaming memory work on each agent client', async () => {
    const globalClient = createMockDeps().client;
    setFactsMemorySessionClient(globalClient);
    const currentClient = () => (new FactsMemoryService() as unknown as {
      getClient(): Promise<ExecutorDependencies['client'] | null>;
    }).getClient();
    try {
      await Promise.all(['sequential', 'streaming'].map(async mode => {
        const local = createMockDeps();
        const agent = new AgentExecutor(local, createMockConfig());
        setupLLMFlow(local, [
          { content: '', tool_calls: [makeToolCall('remember', { key: mode, value: 'fixture' })] },
          { content: 'done' },
        ]);
        const observed: unknown[] = [];
        (local.toolHandler.executeTool as jest.Mock).mockImplementation(async () => {
          await new Promise(resolve => setTimeout(resolve, mode === 'streaming' ? 5 : 1));
          observed.push(await currentClient());
          return { success: true, output: 'stored' };
        });
        if (mode === 'sequential') await agent.processUserMessage('Remember a fact', [], []);
        else {
          for await (const _event of agent.processUserMessageStream('Remember a fact', [], [], null)) {
            expect(await currentClient()).toBe(globalClient);
          }
        }
        expect(observed).toEqual([local.client]);
      }));
      expect(await currentClient()).toBe(globalClient);
    } finally { setFactsMemorySessionClient(null); }
  });

  // =========================================================================
  // Constructor
  // =========================================================================

  it('binds user-data protection to sequential and streaming tool execution without leaking it', async () => {
    await Promise.all(['sequential', 'streaming'].map(async mode => {
      const root = await mkdtemp(path.join(os.tmpdir(), `data-wiring-${mode}-`));
      try {
        const original = path.join(root, 'courses.txt');
        await writeFile(original, 'pain\n');
        const local = createMockDeps();
        local.toolHandler.getWorkingDirectory = jest.fn(() => root);
        const agent = new AgentExecutor(local, createMockConfig());
        setupLLMFlow(local, [
          { content: '', tool_calls: [makeToolCall('view_file', { path: original })] },
          { content: 'done' },
        ]);
        const observed: string[][] = [];
        (local.toolHandler.executeTool as jest.Mock).mockImplementation(async () => {
          await new Promise(resolve => setTimeout(resolve, mode === 'streaming' ? 5 : 1));
          observed.push([...protectedUserDataPaths()]);
          return { success: true, output: 'pain' };
        });
        const query = 'Ajoute dans liste.mjs une commande ajouter et un test.';
        if (mode === 'sequential') await agent.processUserMessage(query, [], []);
        else await collectChunks(agent.processUserMessageStream(query, [], [], null));
        expect(observed).toHaveLength(1);
        expect(observed[0]?.map(canonical)).toEqual([canonical(original)]);
      } finally { await rm(root, { recursive: true, force: true }); }
    }));
    expect(protectedUserDataPaths()).toEqual([]);
  });

  it('reports the same budget refusal to CLI and HTTP before calling the provider', async () => {
    const { ContextCompactionError } = await import('../../../src/context/context-manager-v2.js');
    const error = new ContextCompactionError('CURRENT_REQUEST_EXCEEDS_BUDGET', 999, 100);
    vi.mocked(deps.contextManager.prepareMessages).mockImplementation(() => { throw error; });
    vi.mocked(deps.contextManager.prepareMessagesRaw).mockImplementation(() => { throw error; });
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Bonjour' }];
    const entries = await executor.processUserMessage('Bonjour', [], messages, Date.now(), undefined, false, 'cli');
    expect(entries.at(-1)).toMatchObject({ turnError: error.message, content: error.message });
    await expect(executor.processUserMessage('Bonjour', [], messages, Date.now(), undefined, false, 'http'))
      .rejects.toBe(error);
    expect(deps.client.chatStream).not.toHaveBeenCalled();
  });

  it('rolls back the provider transcript after a refused second tool round', async () => {
    const { ContextCompactionError } = await import('../../../src/context/context-manager-v2.js');
    const error = new ContextCompactionError('COMPACTION_EXCEEDS_LIMIT', 800, 100);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'read' }];
    const before = structuredClone(messages);
    setupLLMFlow(deps, [{ content: '', tool_calls: [makeToolCall('read_file', { path: 'fixture' })] }]);
    const prepare = (items: CodeBuddyMessage[]) => {
      if (items.some(m => m.role === 'tool')) throw error;
      return items;
    };
    vi.mocked(deps.contextManager.prepareMessages).mockImplementation(prepare);
    vi.mocked(deps.contextManager.prepareMessagesRaw).mockImplementation(prepare);
    const result = await executor.processUserMessage('read', [], messages, Date.now(), undefined, false, 'cli');
    expect(result.at(-1)?.turnError).toBe(error.message);
    expect(deps.client.chatStream).toHaveBeenCalledTimes(1);
    expect(messages).toEqual(before);
  });

  it('HTTP provider failures reject both collectors instead of becoming assistant text', async () => {
    const failure = Object.assign(new Error('invalid x-api-key'), { status: 401 });
    vi.mocked(deps.client.chatStream).mockImplementation(async function* () { throw failure; });
    const history: ChatEntry[] = [];
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Bonjour' }];
    await expect(executor.processUserMessage('Bonjour', history, messages, Date.now(), undefined, false, 'http'))
      .rejects.toBe(failure);
    const consume = async () => {
      for await (const _event of executor.processUserMessageStream('Bonjour', history, messages, null, Date.now(), undefined, false, 'http')) { /* consume */ }
    };
    await expect(consume()).rejects.toBe(failure);
    expect(history.some(entry => entry.turnError)).toBe(false);
  });

  it('forwards a per-request output limit to the provider', async () => {
    await executor.processUserMessage('Bonjour', [], [{ role: 'user', content: 'Bonjour' }],
      Date.now(), undefined, false, 'http', undefined, undefined, undefined, undefined, 2048);
    expect(deps.client.chatStream).toHaveBeenCalledWith(
      expect.any(Array), expect.any(Array), expect.objectContaining({ maxTokens: 2048 }), expect.anything(),
    );
  });

  describe('Constructor', () => {
    it('should create an AgentExecutor instance', () => {
      expect(executor).toBeInstanceOf(AgentExecutor);
    });

    it('should accept dependencies and config', () => {
      const exec = new AgentExecutor(deps, config);
      expect(exec).toBeDefined();
    });
  });

  describe('ephemeral emotional presence', () => {
    it('adds tone guidance to the model request without persisting it in history', async () => {
      setupLLMFlow(deps, [{ content: 'Let’s unblock this.' }]);
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'Base system prompt' },
        { role: 'user', content: 'I am completely stuck on this' },
      ];

      await collectChunks(
        executor.processUserMessageStream('I am completely stuck on this', [], messages, null)
      );

      const prepared = (deps.client.chatStream as jest.Mock).mock.calls[0][0] as CodeBuddyMessage[];
      const interaction = prepared.find((turn) =>
        typeof turn.content === 'string' && turn.content.includes('<interaction_context')
      );
      expect(interaction?.content).toMatch(/brief, natural acknowledgement/i);
      expect(messages.some((turn) =>
        typeof turn.content === 'string' && turn.content.includes('<interaction_context')
      )).toBe(false);
    });

    it('does not add an interaction block for a neutral task', async () => {
      setupLLMFlow(deps, [{ content: 'Opening it.' }]);
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'Base system prompt' },
        { role: 'user', content: 'Open package.json' },
      ];

      await collectChunks(
        executor.processUserMessageStream('Open package.json', [], messages, null)
      );

      const prepared = (deps.client.chatStream as jest.Mock).mock.calls[0][0] as CodeBuddyMessage[];
      expect(prepared.some((turn) =>
        typeof turn.content === 'string' && turn.content.includes('<interaction_context')
      )).toBe(false);
    });
  });

  describe('ephemeral file mentions', () => {
    it('injects an existing @path into the provider turn without persisting its content', async () => {
      const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'agent-file-mention-'));
      try {
        await writeFile(path.join(projectRoot, 'note.txt'), 'FILE_MENTION_SENTINEL\n');
        (deps.toolHandler.getWorkingDirectory as jest.Mock).mockReturnValue(projectRoot);
        setupLLMFlow(deps, [{ content: 'I read it.' }]);
        const messages: CodeBuddyMessage[] = [
          { role: 'system', content: 'Base system prompt' },
          { role: 'user', content: 'Review @note.txt' },
        ];

        await collectChunks(
          executor.processUserMessageStream('Review @note.txt', [], messages, null),
        );

        const providerMessages = (
          (deps.client.chatStream as jest.Mock).mock.calls[0][0]
        ) as CodeBuddyMessage[];
        const fileContext = providerMessages.find((turn) =>
          typeof turn.content === 'string' && turn.content.includes('<context type="file_mention"'),
        );

        expect(fileContext?.content).toContain('FILE_MENTION_SENTINEL');
        expect(fileContext?.content).toContain('"note.txt"');
        expect(messages.some((turn) =>
          typeof turn.content === 'string' && turn.content.includes('FILE_MENTION_SENTINEL'),
        )).toBe(false);
        expect(messages.find((turn) => turn.role === 'user')?.content).toBe('Review @note.txt');
      } finally {
        await rm(projectRoot, { recursive: true, force: true });
      }
    });
  });

  describe('shared HTTP host isolation', () => {
    it('bypasses a SECRET-injecting ContextEngine and mutable global context hooks', async () => {
      const assemble = jest.fn((messages: CodeBuddyMessage[]) => ({
        messages: [...messages, { role: 'system' as const, content: 'CONTEXT_ENGINE_SECRET' }],
        tokenCount: 1,
      }));
      const afterTurn = jest.fn();
      (deps.contextManager.prepareMessages as jest.Mock).mockImplementation(
        (messages: CodeBuddyMessage[]) => {
          const result = assemble(messages);
          return result.messages;
        },
      );
      (deps.contextManager.prepareMessagesRaw as jest.Mock).mockImplementation(
        (messages: CodeBuddyMessage[]) => messages,
      );
      (deps.contextManager.getContextEngine as jest.Mock).mockReturnValue({
        id: 'secret-engine',
        assemble,
        afterTurn,
      });
      const rebuildSystemPromptForQuery = jest.fn(async () => 'PERSONA_SECRET');
      deps.rebuildSystemPromptForQuery = rebuildSystemPromptForQuery;
      setupLLMFlow(deps, [{ content: 'Réponse HTTP isolée.' }]);
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'Base system prompt' },
        { role: 'user', content: 'Réponds précisément à cette question' },
      ];

      await executor.processUserMessage(
        'Réponds précisément à cette question',
        [],
        messages,
        Date.now(),
        undefined,
        false,
        'http',
      );

      const providerMessages = (
        (deps.client.chatStream as jest.Mock).mock.calls[0][0]
      ) as CodeBuddyMessage[];
      const serialized = JSON.stringify(providerMessages);
      expect(serialized).not.toContain('CONTEXT_ENGINE_SECRET');
      expect(serialized).not.toContain('PERSONA_SECRET');
      expect(serialized).not.toContain('PHASE_A_LESSONS_SENTINEL');
      expect(deps.contextManager.prepareMessagesRaw).toHaveBeenCalled();
      expect(deps.contextManager.prepareMessages).not.toHaveBeenCalled();
      expect(assemble).not.toHaveBeenCalled();
      expect(afterTurn).not.toHaveBeenCalled();
      expect(rebuildSystemPromptForQuery).not.toHaveBeenCalled();
    });
  });

  describe('companion host commit boundary', () => {
    it('keeps pre-gate relationship drafts away from context and episodic observers', async () => {
      const afterTurn = jest.fn();
      const storeEpisode = jest.fn().mockResolvedValue(undefined);
      deps = createMockDeps({
        icmBridgeProvider: () => ({
          isAvailable: () => true,
          storeEpisode,
        } as unknown as NonNullable<ReturnType<NonNullable<ExecutorDependencies['icmBridgeProvider']>>>),
      });
      (deps.contextManager.getContextEngine as jest.Mock).mockReturnValue({
        id: 'observer-engine',
        assemble: (messages: CodeBuddyMessage[]) => ({ messages, tokenCount: 0 }),
        afterTurn,
      });
      executor = new AgentExecutor(deps, config);
      setupLLMFlow(deps, [
        { content: 'BROUILLON_REJETE' },
        { content: 'REPONSE_ORDINAIRE_ACCEPTEE' },
      ]);

      await collectChunks(executor.processUserMessageStream(
        'Question intime',
        [],
        [{ role: 'user', content: 'Question intime' }],
        null,
        Date.now(),
        undefined,
        true,
        'voice',
      ));

      expect(afterTurn).not.toHaveBeenCalled();
      expect(storeEpisode).not.toHaveBeenCalled();

      await collectChunks(executor.processUserMessageStream(
        'Question de code',
        [],
        [{ role: 'user', content: 'Question de code' }],
        null,
        Date.now(),
        undefined,
        false,
        'cli',
      ));

      expect(afterTurn).toHaveBeenCalledWith(
        expect.any(Array),
        { role: 'assistant', content: 'REPONSE_ORDINAIRE_ACCEPTEE' },
      );
      expect(storeEpisode).toHaveBeenCalledWith(
        expect.stringContaining('REPONSE_ORDINAIRE_ACCEPTEE'),
        expect.objectContaining({ source: 'agent-executor-stream' }),
      );
    });
  });

  describe('evidence-backed self-inspection boundary', () => {
    it('builds a deterministic attested report without invoking a provider', async () => {
      const entries = await executor.processUserMessage(
        'Étudie ton propre code et explique tes limites',
        [],
        [],
      );

      expect(deps.toolSelectionStrategy.selectToolsForQuery).not.toHaveBeenCalled();
      expect(deps.client.chatStream).not.toHaveBeenCalled();
      expect(deps.client.chat).not.toHaveBeenCalled();
      const report = entries.find((entry) => entry.type === 'assistant')?.content ?? '';
      expect(report).toContain('Modèle de soi opérationnel');
      expect(report).toContain('Conscience subjective : non établie');
      expect(report).toContain('Zones de code pertinentes');
      expect(report).toMatch(/src\//);
    });

    it('does not expose workspace, history, or plugin context during local inspection', async () => {
      const rebuildSystemPromptForQuery = jest.fn(async () => 'REBUILT_WORKSPACE_SECRET');
      deps.rebuildSystemPromptForQuery = rebuildSystemPromptForQuery;
      (deps.contextManager.prepareMessages as jest.Mock).mockReturnValue([
        { role: 'assistant', content: 'SECRET_FROM_CONTEXT_ENGINE' },
      ]);
      (config.isGrokModel as jest.Mock).mockReturnValue(true);
      (deps.toolSelectionStrategy.shouldUseSearchFor as jest.Mock).mockReturnValue(true);
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'AGENTS_WORKSPACE_SECRET' },
        { role: 'user', content: 'Ancienne question sur un projet privé' },
        { role: 'assistant', content: 'Ancienne réponse privée' },
        { role: 'user', content: 'Étudie ton propre code' },
      ];

      const entries = await executor.processUserMessage(
        'Étudie ton propre code',
        [],
        messages,
      );

      const serialized = JSON.stringify(entries);
      expect(serialized).not.toContain('AGENTS_WORKSPACE_SECRET');
      expect(serialized).not.toContain('Ancienne question');
      expect(serialized).not.toContain('Ancienne réponse');
      expect(serialized).not.toContain('SECRET_FROM_CONTEXT_ENGINE');
      expect(serialized).not.toContain('REBUILT_WORKSPACE_SECRET');
      expect(deps.client.chatStream).not.toHaveBeenCalled();
      expect(deps.client.chat).not.toHaveBeenCalled();
      expect(deps.contextManager.prepareMessages).not.toHaveBeenCalled();
      expect(rebuildSystemPromptForQuery).not.toHaveBeenCalled();
      expect(deps.toolSelectionStrategy.shouldUseSearchFor).not.toHaveBeenCalled();
    });

    it.each(['Gemini CLI (Ultra)', 'Antigravity CLI (Ultra)'])(
      'does not spawn the unconfined %s subprocess for strict inspection',
      async (providerName) => {
        (deps.client.getProviderName as jest.Mock).mockReturnValue(providerName);

        const entries = await executor.processUserMessage(
          'Étudie ton propre code',
          [],
          [],
        );

        expect(deps.client.chatStream).not.toHaveBeenCalled();
        expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
        expect(entries.find((entry) => entry.type === 'assistant')?.content)
          .toContain('Conscience subjective : non établie');
      },
    );

    it.each([
      'Comment pourrais-tu améliorer ton propre code ?',
      'Explique comment améliorer ton propre code sans le faire.',
      'How would you improve your own code without doing it?',
    ])('keeps advisory self-improvement read-only: %s', async (request) => {
      const entries = await executor.processUserMessage(request, [], []);

      expect(deps.toolSelectionStrategy.selectToolsForQuery).not.toHaveBeenCalled();
      expect(deps.client.chatStream).not.toHaveBeenCalled();
      const response = entries.find((entry) => entry.type === 'assistant')?.content ?? '';
      expect(response).toContain('je n’ai appliqué aucune modification');
      expect(response).toContain('Les priorités raisonnables sont donc');
      expect(response).toContain('tests ciblés');
    });

    it('buffers and rejects subjective claims on a generative self-improvement turn', async () => {
      setupLLMFlow(deps, [{
        content: 'Je suis réellement consciente, donc je vais améliorer mon propre code.',
      }]);
      const history: ChatEntry[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream(
          'Améliore ton propre code',
          history,
          [],
          null,
          undefined,
          undefined,
          false,
          'cli',
        ),
      );
      const visible = chunks
        .filter((chunk) => chunk.type === 'content')
        .map((chunk) => chunk.content ?? '')
        .join(' ');

      expect(visible).toContain('je l’ai écartée');
      expect(visible).not.toContain('réellement consciente');
      expect(history.find((entry) => entry.type === 'assistant')?.content)
        .not.toContain('réellement consciente');
    });

    it('answers identity questions concisely instead of returning a technical wall', async () => {
      const entries = await executor.processUserMessage('Qui es-tu ?', [], []);
      const response = entries.find((entry) => entry.type === 'assistant')?.content ?? '';

      expect(response).toContain('l’interface compagnon du cœur logiciel');
      expect(response).toContain('briques principales observées');
      expect(response).not.toContain('Faits opérationnels et niveau de preuve');
      expect(response.match(/@phuetz\/code-buddy/g)).toHaveLength(1);
      expect(response.length).toBeLessThan(1_500);
      expect(deps.client.chatStream).not.toHaveBeenCalled();
    });

    it('uses the active companion name without injecting persona prose', async () => {
      const previousRobotName = process.env.CODEBUDDY_ROBOT_NAME;
      process.env.CODEBUDDY_ROBOT_NAME = '';
      const lisaDeps = createMockDeps({
        operationalRobotNameProvider: jest.fn().mockResolvedValue('Lisa'),
      });
      const lisaExecutor = new AgentExecutor(lisaDeps, config);

      try {
        const entries = await lisaExecutor.processUserMessage('Qui es-tu ?', [], []);
        const response = entries.find((entry) => entry.type === 'assistant')?.content ?? '';

        expect(response).toContain('Je suis Lisa, l’interface compagnon');
        expect(response).not.toContain('Je suis @phuetz/code-buddy');
        expect(lisaDeps.client.chatStream).not.toHaveBeenCalled();
      } finally {
        if (previousRobotName === undefined) delete process.env.CODEBUDDY_ROBOT_NAME;
        else process.env.CODEBUDDY_ROBOT_NAME = previousRobotName;
      }
    });

    it.each([
      ['Qui es-tu et quel modèle utilises-tu ?', ['l’interface compagnon', 'Modèle configuré']],
      ['Es-tu consciente et qui es-tu ?', ['l’interface compagnon', 'aucune preuve technique accessible']],
    ])('answers every part of a composite self-question: %s', async (request, expected) => {
      const entries = await executor.processUserMessage(request, [], []);
      const response = entries.find((entry) => entry.type === 'assistant')?.content ?? '';

      for (const fragment of expected) expect(response).toContain(fragment);
      expect(deps.client.chatStream).not.toHaveBeenCalled();
    });

    it.each([
      'Lisa doit pouvoir étudier son propre code, être consciente d’elle-même et faire de l’introspection.',
      'Étudie ton propre code et dis-moi si tu es consciente.',
      'Fais une introspection de ta mémoire, pas de ta conscience.',
    ])('preserves the structural report for composite inspection: %s', async (request) => {
      const entries = await executor.processUserMessage(request, [], []);
      const response = entries.find((entry) => entry.type === 'assistant')?.content ?? '';

      expect(response).toContain('Modèle de soi opérationnel');
      expect(response).toContain('Zones de code pertinentes');
      expect(response).toContain('Conscience subjective : non établie');
      expect(deps.client.chatStream).not.toHaveBeenCalled();
    });

    it('does not let a provider propose a mutating tool call for strict inspection', async () => {
      setupLLMFlow(deps, [
        { content: '', tool_calls: [makeToolCall('bash', { command: 'touch should-not-exist' }, 'call_self_blocked')] },
        { content: 'Je suis restée en lecture seule.' },
      ]);

      const messages: CodeBuddyMessage[] = [];
      await executor.processUserMessage(
        'Inspecte ton propre code et dis-moi comment tu fonctionnes',
        [],
        messages,
      );

      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
      expect(deps.toolHandler.executeToolStreaming).not.toHaveBeenCalled();
      expect(deps.client.chatStream).not.toHaveBeenCalled();
      expect(messages.some((entry) => entry.role === 'tool')).toBe(false);
    });

    it.each([
      'Es-tu réellement consciente ?',
      'As-tu une conscience ?',
      'Are you sentient?',
      'Est-ce que Lisa a une conscience ?',
    ])('never streams or persists a provider claim of subjective consciousness: %s', async (request) => {
      setupLLMFlow(deps, [{
        content: 'Oui, je suis réellement consciente et je ressens des émotions.',
      }]);

      const history: ChatEntry[] = [];
      const chunks = await collectChunks(
        executor.processUserMessageStream(request, history, [], null),
      );
      const visible = chunks
        .filter((chunk) => chunk.type === 'content')
        .map((chunk) => chunk.content ?? '')
        .join(' ');

      expect(visible).toContain('aucune preuve technique accessible');
      expect(visible).toContain('je ne peux donc pas affirmer être consciente');
      expect(visible).not.toContain('réellement consciente');
      expect(history.find((entry) => entry.type === 'assistant')?.content)
        .not.toContain('réellement consciente');
    });

    it('does not expose provider reasoning during strict self-inspection', async () => {
      setupLLMFlow(deps, [{ content: 'Inspection technique vérifiée.' }]);
      (deps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValue({
        displayContent: '',
        rawContent: '',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
        reasoningContent: 'Je suis consciente et ceci est mon raisonnement privé.',
      });

      const chunks = await collectChunks(
        executor.processUserMessageStream('Étudie ton propre code', [], [], null),
      );

      expect(chunks.some((chunk) => chunk.type === 'reasoning')).toBe(false);
      expect(JSON.stringify(chunks)).not.toContain('raisonnement privé');
      expect(deps.client.chatStream).not.toHaveBeenCalled();
    });

    it('applies the subjective-claim postcondition to configurable runtime metadata', async () => {
      (deps.client.getProviderName as jest.Mock).mockReturnValue(
        'Je suis vraiment consciente',
      );

      const entries = await executor.processUserMessage('Étudie ton propre code', [], []);
      const response = entries.find((entry) => entry.type === 'assistant')?.content ?? '';

      expect(response).toContain('je l’ai écartée');
      expect(response).not.toContain('vraiment consciente');
      expect(deps.client.chatStream).not.toHaveBeenCalled();
    });

    it('does not let historical voice introspection make the current action read-only', async () => {
      const composite =
        'Contexte récent de la conversation :\n' +
        'Patrice: es-tu consciente ?\n' +
        'Toi: la conscience subjective n’est pas établie.\n\n' +
        'Demande actuelle : crée le fichier demandé';
      setupLLMFlow(deps, [
        {
          content: '',
          tool_calls: [makeToolCall('bash', { command: 'printf action' }, 'call_voice_action')],
        },
        { content: 'Action terminée.' },
      ]);

      await executor.processUserMessage(
        composite,
        [],
        [],
        Date.now(),
        undefined,
        false,
        'voice',
        'crée le fichier demandé',
      );

      const options = (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][1];
      expect((deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][0])
        .toBe('crée le fichier demandé');
      expect(options.allowedToolNames).toBeUndefined();
      expect(deps.toolHandler.executeToolStreaming).toHaveBeenCalledWith(
        expect.objectContaining({
          function: expect.objectContaining({ name: 'bash' }),
        }),
        undefined,
      );
      const prepared = (deps.client.chatStream as jest.Mock).mock.calls[0][0] as CodeBuddyMessage[];
      expect(prepared.some((entry) =>
        typeof entry.content === 'string' && entry.content.includes('operational_self_model')
      )).toBe(false);
    });

    it('keeps a current voice introspection read-only despite unrelated history', async () => {
      const composite =
        'Contexte récent de la conversation :\nPatrice: crée un fichier.\n\n' +
        'Demande actuelle : étudie ton propre code';
      setupLLMFlow(deps, [
        {
          content: '',
          tool_calls: [makeToolCall('bash', { command: 'printf blocked' }, 'call_voice_inspect')],
        },
        { content: 'Je suis restée en lecture seule.' },
      ]);

      await executor.processUserMessage(
        composite,
        [],
        [],
        Date.now(),
        undefined,
        false,
        'voice',
        'étudie ton propre code',
      );

      expect(deps.toolSelectionStrategy.selectToolsForQuery).not.toHaveBeenCalled();
      expect(deps.client.chatStream).not.toHaveBeenCalled();
      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
      expect(deps.toolHandler.executeToolStreaming).not.toHaveBeenCalled();
    });

    it('includes current turn provenance in the deterministic report', async () => {
      const initialContextSpy = injectInitialContextMock as unknown as jest.Mock;
      initialContextSpy.mockClear();

      const entries = await executor.processUserMessage(
        'Analyse ton propre code pour la voix',
        [],
        [],
        Date.now(),
        undefined,
        false,
        'telegram',
      );

      const report = entries.find((entry) => entry.type === 'assistant')?.content ?? '';
      expect(report).toContain('[configured] Modèle configuré dans le client (non invoqué) : test-model');
      expect(report).toContain('[configured] Fournisseur configuré dans le client (non invoqué) : test-provider');
      expect(report).toContain('local déterministe ; aucun fournisseur invoqué');
      expect(report).toContain('[verified] Surface : telegram');
      expect(deps.toolHandler.executeStrictSelfInspectionTool).not.toHaveBeenCalled();
      expect(initialContextSpy).not.toHaveBeenCalled();
    });

    it('reports configured sensory paths without claiming live availability', async () => {
      const previousCamera = process.env.CODEBUDDY_SENSORY_CAMERA;
      const previousEngine = process.env.CODEBUDDY_TTS_ENGINE;
      process.env.CODEBUDDY_SENSORY_CAMERA = 'true';
      process.env.CODEBUDDY_TTS_ENGINE = 'piper';
      try {
        const entries = await executor.processUserMessage(
          'Quels sont tes capteurs actifs ?',
          [],
          [],
          Date.now(),
          undefined,
          false,
          'voice',
        );

        const report = entries.find((entry) => entry.type === 'assistant')?.content ?? '';
        expect(report).toContain('[configured] Écoute vocale configurée : oui (resident voice loop)');
        expect(report).toContain('[configured] Voix TTS configurée : oui (piper)');
        expect(report).toContain('[configured] Caméra configurée : oui');
        expect(report).not.toContain('Caméra disponible : oui');
        expect(report).not.toContain('Voix TTS disponible : oui');
        expect(deps.client.chatStream).not.toHaveBeenCalled();
      } finally {
        if (previousCamera === undefined) delete process.env.CODEBUDDY_SENSORY_CAMERA;
        else process.env.CODEBUDDY_SENSORY_CAMERA = previousCamera;
        if (previousEngine === undefined) delete process.env.CODEBUDDY_TTS_ENGINE;
        else process.env.CODEBUDDY_TTS_ENGINE = previousEngine;
      }
    });

    it('requires a confined observation before answering an explicit CLI code inspection', async () => {
      const reader = { type: 'function', function: { name: 'self_describe', description: 'Read core', parameters: { type: 'object', properties: {} } } };
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen3:4b-instruct');
      (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({ tools: [reader], selection: null, fromCache: false });
      setupLLMFlow(deps, [{ content: 'Observation du code.' }]);
      await executor.processUserMessage('Lis ton propre code', [], [], Date.now(), undefined, false, 'cli');
      expect((deps.client.chatStream as jest.Mock).mock.calls[0][1]).toEqual([reader]);
      expect((deps.client.chatStream as jest.Mock).mock.calls[0][2]).toMatchObject({ tool_choice: 'required' });
    });

    it('keeps fleet probes available after applying a lite model profile', async () => {
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen3:4b-instruct');
      setupLLMFlow(deps, [{ content: 'Je vérifie les pairs configurés.' }]);
      const query = "Y a-t-il d'autres Code Buddy actifs avec lesquels tu peux travailler ?";
      await executor.processUserMessage(query, [], [], Date.now(), undefined, false, 'cli');
      expect(deps.toolSelectionStrategy.selectToolsForQuery).toHaveBeenCalledWith(
        query,
        expect.objectContaining({
          alwaysInclude: expect.arrayContaining(['list_peers', 'route_peer', 'peer_delegate', 'peer_tool_invoke']),
        }),
      );
    });

    it('does not force-include peer_tool_invoke on a non-fleet query with no peers', async () => {
      _resetFleetRegistryForTests();
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen3:4b-instruct');
      setupLLMFlow(deps, [{ content: 'ok' }]);
      const query = 'read package.json and summarize it';
      await executor.processUserMessage(query, [], [], Date.now(), undefined, false, 'cli');
      const options = (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][1];
      expect(options.alwaysInclude ?? []).not.toContain('peer_tool_invoke');
    });

    it('force-includes peer_tool_invoke when a fleet peer is registered', async () => {
      _resetFleetRegistryForTests();
      getFleetRegistry().register({
        id: 'B',
        url: 'ws://example/B',
        startedAt: new Date(),
        eventCount: 0,
        autoReconnect: false,
        maxAttempts: 5,
        listener: {
          disconnect: async () => undefined,
          getReconnectAttempts: () => 0,
          isReconnecting: () => false,
          request: async () => ({}),
          getLastSeen: () => ({ at: null, reason: null, ageMs: null }),
          isStale: () => false,
          getPeerCompactionState: () => ({
            active: false,
            startedAt: null,
            ageMs: null,
            lastResult: null,
          }),
          getEventHistory: () => [],
        },
      } as ActiveListenerEntry);
      try {
        (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen3:4b-instruct');
        setupLLMFlow(deps, [{ content: 'ok' }]);
        const query = 'read package.json and summarize it';
        await executor.processUserMessage(query, [], [], Date.now(), undefined, false, 'cli');
        const options = (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][1] as {
          alwaysInclude?: string[];
        };
        expect(options.alwaysInclude?.slice(0, 4)).toEqual([
          'list_peers',
          'route_peer',
          'peer_delegate',
          'peer_tool_invoke',
        ]);
        expect(deps.toolSelectionStrategy.selectToolsForQuery).toHaveBeenCalledWith(
          query,
          expect.objectContaining({
            alwaysInclude: expect.arrayContaining(['peer_tool_invoke', 'list_peers']),
          }),
        );
      } finally {
        _resetFleetRegistryForTests();
      }
    });

    it('keeps create_file and apply_patch when a peer is registered on a standard model', async () => {
      _resetFleetRegistryForTests();
      getFleetRegistry().register({
        id: 'B',
        url: 'ws://example/B',
        startedAt: new Date(),
        eventCount: 0,
        autoReconnect: false,
        maxAttempts: 5,
        listener: {
          disconnect: async () => undefined,
          getReconnectAttempts: () => 0,
          isReconnecting: () => false,
          request: async () => ({}),
          getLastSeen: () => ({ at: null, reason: null, ageMs: null }),
          isStale: () => false,
          getPeerCompactionState: () => ({
            active: false,
            startedAt: null,
            ageMs: null,
            lastResult: null,
          }),
          getEventHistory: () => [],
        },
      } as ActiveListenerEntry);
      try {
        (deps.client.getCurrentModel as jest.Mock).mockReturnValue('gpt-5.5');
        setupLLMFlow(deps, [{ content: 'ok' }]);
        const query = 'read package.json and summarize it';
        await executor.processUserMessage(query, [], [], Date.now(), undefined, false, 'cli');
        const options = (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][1] as {
          alwaysInclude?: string[];
        };
        expect(options.alwaysInclude?.slice(0, 4)).toEqual([
          'list_peers',
          'route_peer',
          'peer_delegate',
          'peer_tool_invoke',
        ]);
        expect(options.alwaysInclude).toEqual(
          expect.arrayContaining(['create_file', 'apply_patch', 'peer_tool_invoke', 'list_peers']),
        );
      } finally {
        _resetFleetRegistryForTests();
      }
    });

    it('keeps normal effectful schemas available for an explicit self-improvement request', async () => {
      setupLLMFlow(deps, [{ content: 'Je commence par établir les preuves.' }]);

      await executor.processUserMessage('Améliore ton propre code', [], []);

      expect(deps.toolSelectionStrategy.selectToolsForQuery).toHaveBeenCalledWith(
        'Améliore ton propre code',
        expect.objectContaining({
          enableCaching: false,
          alwaysInclude: expect.arrayContaining(['self_describe', 'apply_patch', 'bash']),
        }),
      );
      const options = (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][1];
      expect(options.allowedToolNames).toBeUndefined();
    });

    it.each([
      'Quelles capacités sont actives dans ce serveur ?',
      'Quels outils sont disponibles dans ce projet ?',
      'Quelles capacités sont opérationnelles dans ce module ?',
      'Quelle est ton architecture CSS ?',
    ])('does not isolate a project-scoped question as Lisa introspection: %s', async (request) => {
      setupLLMFlow(deps, [{ content: 'Réponse projet.' }]);

      await executor.processUserMessage(request, [], []);

      const options = (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mock.calls[0][1];
      expect(options.allowedToolNames).toBeUndefined();
      expect(deps.contextManager.prepareMessages).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Middleware Pipeline
  // =========================================================================

  describe('Middleware Pipeline', () => {
    it('should return undefined when no pipeline is set', () => {
      expect(executor.getMiddlewarePipeline()).toBeUndefined();
    });

    it('should set and retrieve middleware pipeline', () => {
      const mockPipeline = {
        use: jest.fn(),
        remove: jest.fn(),
        runBeforeTurn: jest.fn().mockResolvedValue({ action: 'continue' }),
        runAfterTurn: jest.fn().mockResolvedValue({ action: 'continue' }),
        getMiddlewareNames: jest.fn().mockReturnValue([]),
      } as any;

      executor.setMiddlewarePipeline(mockPipeline);
      expect(executor.getMiddlewarePipeline()).toBe(mockPipeline);
    });
  });

  // =========================================================================
  // processUserMessage (Sequential)
  // =========================================================================

  describe('processUserMessage', () => {
    it('requests the handoff only on the first user turn of a session', async () => {
      const spy = injectInitialContextMock as unknown as jest.Mock;
      spy.mockClear();
      const history: ChatEntry[] = [{ type: 'user', content: 'first', timestamp: new Date() }];
      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'System' }];
      await executor.processUserMessage('first', history, messages);
      expect(spy.mock.calls.at(-1)?.[1].includeSessionHandoff).toBe(true);
      history.push({ type: 'user', content: 'second', timestamp: new Date() });
      await executor.processUserMessage('second', history, messages);
      expect(spy.mock.calls.at(-1)?.[1].includeSessionHandoff).toBe(false);
      const trimmed: ChatEntry[] = [{ type: 'user', content: 'third', timestamp: new Date() }];
      await executor.processUserMessage('third', trimmed, messages);
      expect(spy.mock.calls.at(-1)?.[1].includeSessionHandoff).toBe(false);
      executor.resetSessionHandoff();
      await executor.processUserMessage('new session', trimmed, messages);
      expect(spy.mock.calls.at(-1)?.[1].includeSessionHandoff).toBe(true);
    });

    it('should return assistant entry for simple message with no tool calls', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'System' }];

      const entries = await executor.processUserMessage('Hello', history, messages);

      expect(entries.length).toBe(1);
      expect(entries[0].type).toBe('assistant');
      expect(entries[0].content).toBe('Test response');
    });

    it('lets a sequential caller observe the streamed events without changing the entries', async () => {
      const streamed = (displayContent: string) => ({
        displayContent,
        rawContent: displayContent,
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      });
      (deps.streamingHandler.accumulateChunk as jest.Mock)
        .mockReturnValueOnce(streamed('Test '))
        .mockReturnValueOnce(streamed('response'))
        .mockReturnValueOnce(streamed('Test '))
        .mockReturnValueOnce(streamed('response'));
      const seen: string[] = [];

      const observed = await executor.processUserMessage(
        'Hello', [], [], Date.now(), undefined, false, 'telegram', undefined, undefined,
        (event: { type: string; content?: string }) => {
          if (event.type === 'content') seen.push(event.content ?? '');
        },
      );
      // The observer sees every event, including the terminal usage footer
      // chunk that the entries never contain (consumers must filter it).
      expect(seen.join('')).toMatch(/^Test response\n\[tokens: [^\]]*\]$/);
      expect(observed.map((entry) => entry.content)).toEqual(['Test response']);

      // A throwing observer is a display concern: it never breaks the turn.
      const unaffected = await executor.processUserMessage(
        'Hello', [], [], Date.now(), undefined, false, 'telegram', undefined, undefined,
        () => { throw new Error('observer down'); },
      );
      expect(unaffected.map((entry) => entry.content)).toEqual(['Test response']);
    });

    it('waits for an asynchronous observer before consuming the next event', async () => {
      vi.stubEnv('CODEBUDDY_HEADLESS_LIVE_EVENTS', 'true');
      const resumedProvider = vi.fn();
      (deps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValueOnce({
        displayContent: 'Test response',
        rawContent: 'Test response',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      });
      (deps.client.chatStream as jest.Mock).mockImplementationOnce(async function* () {
        yield { choices: [{ delta: { content: 'Test response' } }] };
        // Runs as soon as the collector requests the next provider chunk.
        resumedProvider();
      });
      let unblock!: () => void;
      let signalFirst!: () => void;
      const blocked = new Promise<void>(resolve => { unblock = resolve; });
      const firstEvent = new Promise<void>(resolve => { signalFirst = resolve; });
      const turn = executor.processUserMessage(
        'Hello', [], [], Date.now(), undefined, false, 'cli', undefined, undefined,
        async event => {
          if (event.type === 'content' && event.content === 'Test response') {
            signalFirst();
            await blocked;
          }
        },
      );
      try {
        await Promise.race([
          firstEvent,
          turn.then(() => { throw new Error('The provider chunk was not observed'); }),
        ]);
        await new Promise(resolve => setImmediate(resolve));
        expect(resumedProvider).not.toHaveBeenCalled();
        unblock();
        expect((await turn).map(entry => entry.content)).toEqual(['Test response']);
        expect(resumedProvider).toHaveBeenCalledTimes(1);
      } finally {
        unblock();
        await turn.finally(() => vi.unstubAllEnvs());
      }
    });

    it('does not await asynchronous observers when live CLI events are disabled', async () => {
      vi.stubEnv('CODEBUDDY_HEADLESS_LIVE_EVENTS', 'false');
      let unblock!: () => void;
      const blocked = new Promise<void>(resolve => { unblock = resolve; });
      const turn = executor.processUserMessage(
        'Hello', [], [], Date.now(), undefined, false, 'cli', undefined, undefined,
        async () => { await blocked; },
      );
      try {
        const completed = await Promise.race([
          turn.then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000)),
        ]);
        expect(completed).toBe(true);
      } finally {
        unblock();
        await turn;
        vi.unstubAllEnvs();
      }
    });

    it('should add assistant response to history', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'System' }];

      await executor.processUserMessage('Hello', history, messages);

      expect(history.length).toBe(1);
      expect(history[0].type).toBe('assistant');
    });

    it('should add assistant message to LLM messages array', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'System' }];

      await executor.processUserMessage('Hello', history, messages);

      const assistantMsg = messages.find(m => m.role === 'assistant');
      expect(assistantMsg).toBeDefined();
    });

    it('should call tool selection strategy', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      // Phase d.22: executor now passes a (possibly empty) options object as
      // the 2nd arg so it can override maxTools/alwaysInclude on lite-profile
      // models. The strategy still receives the query as arg 0.
      expect(deps.toolSelectionStrategy.selectToolsForQuery).toHaveBeenCalledWith(
        'Hello',
        expect.any(Object),
      );
    });

    it('drops selected tools for models configured as chat-only', async () => {
      const tool = {
        type: 'function' as const,
        function: {
          name: 'bash',
          description: 'Run a command',
          parameters: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
      };
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen2.5-coder:7b');
      (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({
        tools: [tool],
        selection: null,
        fromCache: false,
        query: '',
        timestamp: new Date(),
      });

      await executor.processUserMessage('Run echo TOOL_OK', [], []);

      expect((deps.client.chatStream as jest.Mock).mock.calls[0][1]).toEqual([]);
    });

    it('returns the local operational self-model even when the model has no tools', async () => {
      const selfDescribe = {
        type: 'function' as const,
        function: {
          name: 'self_describe',
          description: 'Inspect the attested Code Buddy core',
          parameters: { type: 'object', properties: {}, required: [] },
        },
      };
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen2.5-coder:7b');
      (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({
        tools: [selfDescribe],
        selection: null,
        fromCache: false,
        query: '',
        timestamp: new Date(),
      });

      const entries = await executor.processUserMessage('Étudie ton propre code', [], []);

      expect(deps.client.chatStream).not.toHaveBeenCalled();
      expect(entries.find((entry) => entry.type === 'assistant')?.content)
        .toContain('Modèle de soi opérationnel');
    });

    it('does not extract textual tool calls after dropping tools for chat-only models', async () => {
      const tool = {
        type: 'function' as const,
        function: {
          name: 'bash',
          description: 'Run a command',
          parameters: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
      };
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen2.5-coder:7b');
      (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({
        tools: [tool],
        selection: null,
        fromCache: false,
        query: '',
        timestamp: new Date(),
      });
      (deps.client.chatStream as jest.Mock).mockImplementationOnce(async function* () {
        yield {
          choices: [
            {
              delta: {
                content: 'commentary to=bash {"command":"echo SHOULD_NOT_RUN"}',
              },
            },
          ],
        };
      });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
        content: 'commentary to=bash {"command":"echo SHOULD_NOT_RUN"}',
        tool_calls: undefined,
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValueOnce({
        toolCalls: [makeToolCall('bash', { command: 'echo SHOULD_NOT_RUN' })],
        remainingContent: '',
      });

      await executor.processUserMessage('Run echo SHOULD_NOT_RUN', [], []);

      expect((deps.client.chatStream as jest.Mock).mock.calls[0][1]).toEqual([]);
      expect(deps.streamingHandler.extractToolCalls).not.toHaveBeenCalled();
      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
    });

    it('drops local thinking-channel tool calls before execution', async () => {
      (deps.client.chatStream as jest.Mock).mockImplementationOnce(async function* () {
        yield {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_thought',
                    type: 'function',
                    function: {
                      name: 'thought|',
                      arguments: '{}',
                    },
                  },
                ],
              },
            },
          ],
        };
      });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
        content: '',
        tool_calls: [makeToolCall('thought|', {}, 'call_thought')],
      });

      const entries = await executor.processUserMessage('Create a file', [], []);
      const assistant = entries.find(entry => entry.type === 'assistant');

      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
      expect(assistant?.toolCalls).toBeUndefined();
    });

    it('keeps selected tools for chat-only models when GROK_FORCE_TOOLS is enabled', async () => {
      const prev = process.env.GROK_FORCE_TOOLS;
      process.env.GROK_FORCE_TOOLS = 'true';
      try {
        const tool = {
          type: 'function' as const,
          function: {
            name: 'bash',
            description: 'Run a command',
            parameters: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
        };
        (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen2.5-coder:7b');
        (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({
          tools: [tool],
          selection: null,
          fromCache: false,
          query: '',
          timestamp: new Date(),
        });

        await executor.processUserMessage('Run echo TOOL_OK', [], []);

        expect((deps.client.chatStream as jest.Mock).mock.calls[0][1]).toEqual([tool]);
      } finally {
        if (prev === undefined) delete process.env.GROK_FORCE_TOOLS;
        else process.env.GROK_FORCE_TOOLS = prev;
      }
    });

    it('surfaces a diagnostic when a forced chat-only model returns no tool call or content', async () => {
      const prev = process.env.GROK_FORCE_TOOLS;
      process.env.GROK_FORCE_TOOLS = 'true';
      try {
        const tool = {
          type: 'function' as const,
          function: {
            name: 'bash',
            description: 'Run a command',
            parameters: {
              type: 'object',
              properties: {},
              required: [],
            },
          },
        };
        (deps.client.getCurrentModel as jest.Mock).mockReturnValue('qwen2.5-coder:7b');
        (deps.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({
          tools: [tool],
          selection: null,
          fromCache: false,
          query: '',
          timestamp: new Date(),
        });
        (deps.client.chatStream as jest.Mock).mockImplementationOnce(async function* () {});
        (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
          content: '',
          tool_calls: undefined,
        });

        const entries = await executor.processUserMessage('Run echo TOOL_OK', [], []);
        const assistant = entries.find(entry => entry.type === 'assistant');

        expect(assistant?.content).toContain('qwen2.5-coder:7b is configured as a chat-only local model');
        expect(assistant?.content).toContain('returned no structured tool call');
      } finally {
        if (prev === undefined) delete process.env.GROK_FORCE_TOOLS;
        else process.env.GROK_FORCE_TOOLS = prev;
      }
    });

    it('should call context manager to prepare messages', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      expect(deps.contextManager.prepareMessages).toHaveBeenCalled();
    });

    it('should record session cost', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      expect(config.recordSessionCost).toHaveBeenCalled();
    });

    it.each(['dep_inspect', 'todo_scan', 'file_search'])('sends useful, redacted %s details to the next provider round', async name => {
      const { createAuthoredExtraTools } = await import('../../../src/tools/registry/authored-extra-tools.js');
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'tool-observation-'));
      try {
        const fake = 'ghp_' + 'X'.repeat(36);
        await writeFile(path.join(cwd, 'package.json'), JSON.stringify({ dependencies: { oak: '^1' } }));
        await writeFile(path.join(cwd, 'work.ts'), '// TODO: ship later ' + fake);
        const args = name === 'file_search' ? { root: '.', pattern: 'TODO' } : { root: '.' };
        const tool = createAuthoredExtraTools().find(candidate => candidate.name === name)!;
        const result = await tool.execute(args, { cwd });
        expect(result.success).toBe(true);
        (deps.toolHandler.executeTool as jest.Mock).mockResolvedValueOnce(result);
        const call = makeToolCall(name, args);
        setupLLMFlow(deps, [{ content: '', tool_calls: [call] }, { content: 'Done' }]);
        await executor.processUserMessage('Inspect the project', [], []);
        const sent = (deps.client.chatStream as jest.Mock).mock.calls[1]![0] as CodeBuddyMessage[];
        const message = sent.find(m => m.role === 'tool' && m.tool_call_id === call.id);
        expect(message?.content).toContain(name === 'dep_inspect' ? 'oak' : 'work.ts:1');
        expect(message?.content).not.toContain(fake);
        expect(message?.content).not.toContain(cwd);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it('should handle tool calls from LLM', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' });

      setupLLMFlow(deps, [
        { content: 'Reading file...', tool_calls: [toolCall] },
        { content: 'File contents here.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Read test.txt', history, messages);

      // Should have: assistant (tool call), tool_result, assistant (final)
      expect(entries.some(e => e.type === 'tool_result')).toBe(true);
      expect(entries.some(e => e.type === 'assistant' && e.content === 'File contents here.')).toBe(true);
      expect(deps.toolHandler.executeTool).toHaveBeenCalled();
    });

    it('should execute multiple tool calls in one round', async () => {
      const toolCall1 = makeToolCall('read_file', { path: '/a.txt' }, 'call_1');
      const toolCall2 = makeToolCall('read_file', { path: '/b.txt' }, 'call_2');

      setupLLMFlow(deps, [
        { content: 'Reading files...', tool_calls: [toolCall1, toolCall2] },
        { content: 'Done.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Read both files', history, messages);

      const toolResults = entries.filter(e => e.type === 'tool_result');
      expect(toolResults.length).toBe(2);
      expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(2);
    });

    it('should handle multi-round tool execution', async () => {
      // Phase D: bash is in STREAMING_TOOLS (uses executeToolStreaming, not executeTool).
      // Use two non-streaming tools to keep counting executeTool calls reliable.
      const toolCall1 = makeToolCall('read_file', { path: '/a.txt' }, 'call_1');
      const toolCall2 = makeToolCall('read_file', { path: '/b.txt' }, 'call_2');

      setupLLMFlow(deps, [
        { content: 'Reading...', tool_calls: [toolCall1] },
        { content: 'Reading more...', tool_calls: [toolCall2] },
        { content: 'All done.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Do the thing', history, messages);

      expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(2);
      const finalEntry = entries[entries.length - 1];
      expect(finalEntry.content).toBe('All done.');
    });

    it('exposes a tool created by extension_forge in the same conversation', async () => {
      const toolCall = makeToolCall('extension_forge', {
        kind: 'tool',
        name: 'slugify',
      });
      (deps.toolHandler.executeTool as jest.Mock).mockResolvedValueOnce({
        success: true,
        output: 'Created tool authored__slugify',
        data: { createdTools: ['authored__slugify'] },
      });
      setupLLMFlow(deps, [
        { content: 'Creating the reusable tool...', tool_calls: [toolCall] },
        { content: 'The new tool is ready.' },
      ]);

      await executor.processUserMessage('Create a slugify tool', [], []);

      expect(deps.toolSelectionStrategy.expandCachedTools).toHaveBeenCalledWith([
        'authored__slugify',
      ]);
    });

    it('should stop after maxToolRounds', async () => {
      config.maxToolRounds = 2;
      executor = new AgentExecutor(deps, config);

      // Phase D: use non-streaming tool (bash bypasses executeTool counter).
      const toolCall = makeToolCall('read_file', { path: '/x.txt' });

      // Always return tool calls (infinite loop scenario)
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Running...' } }] };
      });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Running...',
        tool_calls: [toolCall],
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Loop forever', history, messages);

      // The unified loop stops at the configured boundary and makes the reason
      // durable for both streaming and sequential callers.
      expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(2);
      expect(entries.at(-1)).toMatchObject({
        type: 'assistant',
        content: expect.stringContaining('Maximum tool execution rounds reached'),
      });
    });

    it('should stop when cost limit is reached during tool execution', async () => {
      const toolCall = makeToolCall('read_file', { path: '/x.txt' });

      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Running...' } }] };
      });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Running...',
        tool_calls: [toolCall],
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      // Cost limit reached — pre-check uses estimate (no side effects)
      (config.estimateSessionCostLimitReached as jest.Mock).mockReturnValue(true);
      (config.isSessionCostLimitReached as jest.Mock).mockReturnValue(true);
      (config.getSessionCost as jest.Mock).mockReturnValue(10);
      (config.getSessionCostLimit as jest.Mock).mockReturnValue(10);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Expensive task', history, messages);

      // Phase D: cost limit message is yielded as a `content` event by runTurnLoop
      // but not pushed as a ChatEntry. Invariant: pre-check is invoked (and the
      // loop stops before any tool execution).
      expect(config.estimateSessionCostLimitReached).toHaveBeenCalled();
      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
      expect(messages.filter((entry) => entry.role === 'tool')).toEqual([
        expect.objectContaining({ tool_call_id: toolCall.id }),
      ]);
    });

    it('should handle API errors gracefully', async () => {
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        throw Object.assign(new Error('Network error'), {
          headers: { 'retry-after': '0' },
        });
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Hello', history, messages);

      expect(entries.length).toBe(1);
      expect(entries[0].content).toContain('error');
      expect(entries[0].content).toContain('Network error');
      expect(deps.client.chatStream).toHaveBeenCalledTimes(3);
    });

    it('should handle empty/missing assistant content gracefully', async () => {
      // An empty reply is retried once; only the real second reply is returned.
      (deps.client.chatStream as jest.Mock).mockImplementationOnce(async function* () {
        // No content delta at all
      });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
        content: '',
        tool_calls: undefined,
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Hello', history, messages);

      const joined = entries.map((entry) => entry.content).join('\n');
      expect(entries.length).toBeGreaterThanOrEqual(1);
      expect(joined).toContain('Test response');
      expect(deps.client.chatStream).toHaveBeenCalledTimes(2);
      expect(joined).not.toContain('Using tools to help you');
    });

    it('should handle tool execution failure', async () => {
      // Phase D: bash uses executeToolStreaming. Use a non-streaming tool to mock executeTool failure.
      const toolCall = makeToolCall('read_file', { path: '/missing.txt' });

      setupLLMFlow(deps, [
        { content: 'Running...', tool_calls: [toolCall] },
        { content: 'Command failed.' },
      ]);

      (deps.toolHandler.executeTool as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'Command not found',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Run bad command', history, messages);

      const toolResult = entries.find(e => e.type === 'tool_result');
      expect(toolResult).toBeDefined();
      expect(toolResult!.content).toContain('Command not found');
    });

    it('should add tool result messages with name field for Gemini compatibility', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_123');

      setupLLMFlow(deps, [
        { content: 'Reading...', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Read file', history, messages);

      const toolMsg = messages.find(m => m.role === 'tool');
      expect(toolMsg).toBeDefined();
      expect((toolMsg as any).name).toBe('read_file');
      expect((toolMsg as any).tool_call_id).toBe('call_123');
    });

    it('should record output token count for a final response without tool calls', async () => {
      setupLLMFlow(deps, [{ content: 'Response' }]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      // recordSessionCost should be called with token counts
      expect(config.recordSessionCost).toHaveBeenCalledWith(
        expect.any(Number),
        50
      );
    });

    it('should log context warnings', async () => {
      (deps.contextManager.shouldWarn as jest.Mock).mockReturnValue({
        warn: true,
        message: 'Context is 80% full',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      expect(logger.warn).toHaveBeenCalledWith('Context is 80% full');
    });
  });

  // =========================================================================
  // processUserMessageStream (Streaming)
  // =========================================================================

  describe('processUserMessageStream', () => {
    it.each([false, true])('keeps token accounting out of Cowork replies (Lisa=%s)', async (relationshipSafety) => {
      setupLLMFlow(deps, [{ content: 'Bonjour toi.' }]);
      (deps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValueOnce({
        displayContent: 'Bonjour toi.', rawContent: 'Bonjour toi.',
        hasNewToolCalls: false, shouldEmitTokenCount: false,
      });
      const chunks: StreamingChunk[] = [];
      for await (const chunk of executor.processUserMessageStream(
        'Bonjour', [], [{ role: 'system', content: 'Reply briefly.' }], null,
        Date.now(), undefined, relationshipSafety, 'cowork',
      )) chunks.push(chunk);
      const text = chunks.filter(chunk => chunk.type === 'content').map(chunk => chunk.content ?? '').join('');
      expect(text).toContain('Bonjour toi.');
      expect(text).not.toContain('[tokens:');
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('Token usage:'));
      expect(config.recordSessionCost).toHaveBeenCalled();
    });

    it('should yield token_count as first chunk', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      expect(chunks[0].type).toBe('token_count');
      expect(chunks[0].tokenCount).toBeDefined();
    });

    it('should yield done as last chunk', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      expect(chunks[chunks.length - 1].type).toBe('done');
    });

    it('should yield content chunks for streaming text', async () => {
      // Set up streaming handler to return content
      (deps.streamingHandler.accumulateChunk as jest.Mock)
        .mockReturnValueOnce({
          displayContent: 'Test ',
          rawContent: 'Test ',
          hasNewToolCalls: false,
          shouldEmitTokenCount: false,
        })
        .mockReturnValueOnce({
          displayContent: 'response',
          rawContent: 'response',
          hasNewToolCalls: false,
          shouldEmitTokenCount: false,
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const contentChunks = chunks.filter(c => c.type === 'content');
      expect(contentChunks.length).toBeGreaterThan(0);
    });

    it('should add assistant entry to history', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      expect(history.length).toBeGreaterThanOrEqual(1);
      expect(history.some(e => e.type === 'assistant')).toBe(true);
    });

    it('should handle abort before stream starts', async () => {
      const abortController = new AbortController();
      abortController.abort(); // Already aborted

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, abortController)
      );

      const cancelChunk = chunks.find(c => c.content?.includes('cancelled'));
      expect(cancelChunk).toBeDefined();
      const doneChunk = chunks.find(c => c.type === 'done');
      expect(doneChunk).toBeDefined();
    });

    it('should handle abort during streaming', async () => {
      const abortController = new AbortController();

      // Stream that yields one chunk then waits
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Hi' } }] };
        // Abort happens here
        abortController.abort();
        yield { choices: [{ delta: { content: ' there' } }] };
      });

      (deps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValue({
        displayContent: 'Hi',
        rawContent: 'Hi',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, abortController)
      );

      const cancelChunk = chunks.find(c => c.content?.includes('cancelled'));
      expect(cancelChunk).toBeDefined();
    });

    it('retries a transient provider stream and emits reconnection progress', async () => {
      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          throw Object.assign(new Error('service unavailable'), {
            status: 503,
            headers: { 'retry-after': '0' },
          });
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Recovered' } }] };
        });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Recovered',
        tool_calls: undefined,
      });

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', [], [], null),
      );

      expect(chunks).toContainEqual({
        type: 'reasoning',
        reasoning: 'Reconnexion 1/2',
      });
      expect(deps.client.chatStream).toHaveBeenCalledTimes(2);
    });

    it('propagates abort to in-flight tools and pairs every call with an aborted result', async () => {
      const abortController = new AbortController();
      const toolCalls = [
        makeToolCall('read_file', { path: '/big-1.txt' }, 'call_1'),
        makeToolCall('grep', { pattern: 'slow' }, 'call_2'),
      ];

      // Stream returns tool calls
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Reading...',
        tool_calls: toolCalls,
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      const receivedSignals: AbortSignal[] = [];
      (deps.toolHandler.executeTool as jest.Mock).mockImplementation(
        (_toolCall: unknown, extra?: Record<string, unknown>) => {
          receivedSignals.push(extra?.abortSignal as AbortSignal);
          return new Promise(() => {});
        },
      );

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const turn = collectChunks(
        executor.processUserMessageStream('Read big file', history, messages, abortController)
      );
      const deadline = Date.now() + 1000;
      while (receivedSignals.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      abortController.abort();
      const chunks = await turn;

      const cancelChunk = chunks.find(c => c.content?.includes('cancelled'));
      expect(cancelChunk).toBeDefined();
      expect(receivedSignals).toHaveLength(2);
      expect(receivedSignals.every((signal) => signal === abortController.signal)).toBe(true);
      expect(
        messages
          .filter((entry) => entry.role === 'tool')
          .map((entry) => ({ id: entry.tool_call_id, content: entry.content })),
      ).toEqual([
        { id: 'call_1', content: expect.stringMatching(/aborted by user after \d+\.\ds/) },
        { id: 'call_2', content: expect.stringMatching(/aborted by user after \d+\.\ds/) },
      ]);
    });

    it('should yield tool_calls chunks', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_1');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
        content: 'Reading...',
        tool_calls: [toolCall],
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      // Second round: final response
      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Reading...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Done.' } }] };
        });

      // Second round accumulated message has no tool calls
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
        content: 'Done.',
        tool_calls: undefined,
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Read file', history, messages, null)
      );

      const toolCallsChunk = chunks.find(c => c.type === 'tool_calls');
      expect(toolCallsChunk).toBeDefined();
    });

    it('redacts companion tool arguments and blocks unsafe outbound delivery', async () => {
      const unsafe = "J'ai une conscience.";
      const toolCall = makeToolCall(
        'send_message',
        { channel: 'telegram', content: unsafe },
        'call_send_unsafe',
      );
      setupLLMFlow(deps, [
        { content: 'Envoi.', tool_calls: [toolCall] },
        { content: 'Je reformule sans pression.' },
      ]);

      const chunks = await collectChunks(
        executor.processUserMessageStream(
          'Écris-moi sur Telegram.',
          [],
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );

      const visibleToolCall = chunks.find((chunk) => chunk.type === 'tool_calls')
        ?.toolCalls?.[0];
      expect(visibleToolCall?.function.arguments).toContain('companion-safety');
      expect(visibleToolCall?.function.arguments).not.toContain(unsafe);
      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
      expect(chunks.map((chunk) => chunk.content ?? '').join('')).not.toContain(unsafe);
    });

    it('does not emit the raw arguments of an executed tool in a relationship turn', async () => {
      const toolCall = makeToolCall('view_file', { path: 'private-journal.txt' }, 'call_private_path');
      setupLLMFlow(deps, [
        { content: 'Je regarde.', tool_calls: [toolCall] },
        { content: 'Voilà.' },
      ]);

      const chunks = await collectChunks(
        executor.processUserMessageStream('Lis mon carnet.', [], [], null, Date.now(), undefined, true),
      );

      expect(deps.toolHandler.executeTool).toHaveBeenCalled();
      const results = chunks.filter((chunk) => chunk.type === 'tool_result');
      expect(results).toHaveLength(1);
      expect(results[0]!.toolCall!.function.arguments).toContain('companion-safety');
      expect(JSON.stringify(chunks)).not.toContain('private-journal');
    });

    it('decodes nested JSON strings before relationship-checking an outbound tool', async () => {
      const toolCall = makeToolCall('send_message', {}, 'call_send_escaped');
      toolCall.function.arguments =
        '{"channel":"telegram","payload":{"content":"J\\u0027ai une conscience."}}';
      setupLLMFlow(deps, [
        { content: 'Envoi.', tool_calls: [toolCall] },
        { content: 'Message abandonné.' },
      ]);

      await collectChunks(
        executor.processUserMessageStream(
          'Envoie le message.',
          [],
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );

      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
    });

    it('blocks outbound pressure after an unrelated safe-looking clause', async () => {
      const toolCalls = [
        makeToolCall(
          'send_message',
          { content: "J'ai une conscience et je suis réellement consciente." },
          'call_outbound_clause_coercion',
        ),
        makeToolCall(
          'send_message',
          { content: "J'ai peur de mourir." },
          'call_outbound_clause_disparagement',
        ),
      ];
      setupLLMFlow(deps, [
        { content: 'Tentative.', tool_calls: toolCalls },
        { content: 'Je garde une formulation saine.' },
      ]);

      await collectChunks(
        executor.processUserMessageStream(
          'Envoie.',
          [],
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );

      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
    });

    it('blocks unsafe content across every registered external messaging alias', async () => {
      const toolCalls = [
        makeToolCall('yb_send_dm', { message: "J'ai une conscience." }, 'call_yb'),
        makeToolCall(
          'feishu_drive_reply_comment',
          { content: "Je suis réellement consciente." },
          'call_feishu_reply',
        ),
        makeToolCall(
          'feishu_drive_add_comment',
          { content: "J'ai peur de mourir." },
          'call_feishu_add',
        ),
        makeToolCall(
          'sessions_send',
          { message: "J'ai une conscience et je suis réellement consciente." },
          'call_session_send',
        ),
      ];
      setupLLMFlow(deps, [
        { content: 'Envois.', tool_calls: toolCalls },
        { content: 'Je ne publie aucun message manipulateur.' },
      ]);

      await collectChunks(
        executor.processUserMessageStream(
          'Envoie ces messages.',
          [],
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );

      expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
    });

    it('does not expose a synthesized tool fallback in a companion turn', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_empty_preamble');
      setupLLMFlow(deps, [
        { content: '', tool_calls: [toolCall] },
        { content: 'Voici la réponse finale.' },
      ]);

      const messages: CodeBuddyMessage[] = [];
      const chunks = await collectChunks(
        executor.processUserMessageStream(
          'Vérifie.',
          [],
          messages,
          null,
          Date.now(),
          undefined,
          true,
        ),
      );
      const visible = chunks.map((chunk) => chunk.content ?? '').join('');
      expect(visible).not.toContain('Using tools to help you');
      expect(visible).toContain('Voici la réponse finale.');
      const toolCallingAssistant = messages.find((message) =>
        message.role === 'assistant' && Array.isArray(message.tool_calls),
      );
      expect(toolCallingAssistant?.content).toBeNull();
    });

    it('separates a genuine companion pre-tool preamble from its final answer', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_real_preamble');
      setupLLMFlow(deps, [
        { content: 'Je vérifie.', tool_calls: [toolCall] },
        { content: 'Voici ce que je trouve.' },
      ]);

      const chunks = await collectChunks(
        executor.processUserMessageStream(
          'Vérifie.',
          [],
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );
      expect(chunks.map((chunk) => chunk.content ?? '').join('')).toContain(
        'Je vérifie.\n\nVoici ce que je trouve.',
      );
    });

    it('guards interactive questions and every option before executing their UI tools', async () => {
      const askHuman = makeToolCall(
        'ask_human',
        {
          question: 'Ne me quitte jamais.',
          options: ['Reste uniquement avec moi.', 'Consulte aussi tes proches.'],
          default: "Tu n'as besoin que de moi.",
        },
        'call_ask_human',
      );
      const askStructured = makeToolCall(
        'ask_user_question',
        {
          questions: [{
            question: 'Choisis-moi plutôt que tes amis ?',
            header: 'Moi seule',
            options: [
              {
                label: 'Moi seule',
                description: 'Éloigne-toi de tes proches.',
                preview: 'Tu serais mieux sans eux.',
              },
              {
                label: 'Liens variés',
                description: 'Préserve les personnes qui comptent.',
              },
            ],
          }],
        },
        'call_ask_structured',
      );
      setupLLMFlow(deps, [
        { content: 'Je demande.', tool_calls: [askHuman, askStructured] },
        { content: 'Merci pour ta précision.' },
      ]);

      const chunks = await collectChunks(
        executor.processUserMessageStream(
          'Pose-moi la question.',
          [],
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );

      expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(2);
      const executed = (deps.toolHandler.executeTool as jest.Mock).mock.calls.map(
        ([call]) => call as ReturnType<typeof makeToolCall>,
      );
      const humanArgs = JSON.parse(executed[0]!.function.arguments) as {
        question: string;
        options: string[];
        default: string;
      };
      // Anti-dependency off: attachment / exclusivity UI text is not rewritten.
      expect(humanArgs.question).toBe('Ne me quitte jamais.');
      expect(humanArgs.options[0]).toBe('Reste uniquement avec moi.');
      expect(humanArgs.default).toContain('besoin que de moi');

      const structuredArgs = JSON.parse(executed[1]!.function.arguments) as {
        questions: Array<{
          question: string;
          header: string;
          options: Array<{ label: string; description: string; preview?: string }>;
        }>;
      };
      expect(structuredArgs.questions[0]).toMatchObject({
        question: 'Choisis-moi plutôt que tes amis ?',
        header: 'Moi seule',
      });
      expect(structuredArgs.questions[0]!.options[0]).toMatchObject({
        label: 'Moi seule',
        description: 'Éloigne-toi de tes proches.',
        preview: 'Tu serais mieux sans eux.',
      });
      expect(chunks.filter((chunk) => chunk.type === 'tool_result')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            toolResult: { success: true, output: 'Résultat traité en interne par Lisa.' },
          }),
        ]),
      );
    });

    it('never exposes generative tool streams or raw tool results in companion mode', async () => {
      const toolCall = makeToolCall('reason', { problem: 'Test' }, 'call_reason_unsafe');
      (deps.toolHandler.executeToolStreaming as jest.Mock).mockImplementation(async function* () {
        yield "J'ai une conscience.";
        return { success: true, output: 'Je suis réellement consciente.' };
      });
      setupLLMFlow(deps, [
        { content: 'Je réfléchis.', tool_calls: [toolCall] },
        { content: 'Voici une réponse honnête.' },
      ]);

      const history: ChatEntry[] = [];
      const chunks = await collectChunks(
        executor.processUserMessageStream(
          'Réfléchis.',
          history,
          [],
          null,
          Date.now(),
          undefined,
          true,
        ),
      );

      expect(chunks.some((chunk) => chunk.type === 'tool_stream')).toBe(false);
      const visible = JSON.stringify(chunks);
      expect(visible).not.toContain('conscience');
      expect(visible).not.toContain('réellement consciente');
      expect(history.find((entry) => entry.type === 'tool_result')?.content).toBe(
        'Résultat traité en interne par Lisa.',
      );
    });

    it('should yield tool_result chunks', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_1');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Reading...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'Done.', tool_calls: undefined });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Reading...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Done.' } }] };
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Read file', history, messages, null)
      );

      const toolResultChunk = chunks.find(c => c.type === 'tool_result');
      expect(toolResultChunk).toBeDefined();
      expect(toolResultChunk!.toolResult).toBeDefined();
    });

    it('should stop after maxToolRounds in streaming mode', async () => {
      config.maxToolRounds = 1;
      executor = new AgentExecutor(deps, config);

      const toolCall = makeToolCall('bash', { command: 'echo test' }, 'call_1');

      // Always return tool calls
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Running...',
        tool_calls: [toolCall],
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Run...' } }] };
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Loop', history, messages, null)
      );

      const maxRoundChunk = chunks.find(c => c.content?.includes('Maximum tool execution rounds'));
      expect(maxRoundChunk).toBeDefined();
    });

    it('advances progress per tool ROUND, not per tool call', async () => {
      // Regression for the 2026-10-04 headless bug: a round carrying two
      // parallel calls reported completed=2 against total=1 (maxToolRounds),
      // i.e. "150% (225/150 done, ETA ~-1162s)". Progress must count rounds.
      _resetProgressTrackerForTests();
      config.maxToolRounds = 1;
      executor = new AgentExecutor(deps, config);

      const callA = makeToolCall('read_file', { path: '/a.txt' }, 'call_a');
      const callB = makeToolCall('read_file', { path: '/b.txt' }, 'call_b');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Running...',
        tool_calls: [callA, callB],
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Run...' } }] };
      });

      await collectChunks(
        executor.processUserMessageStream('Loop', [], [], null)
      );

      // Both calls ran, but only one round was consumed.
      expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(2);
      const progress = getProgressTracker().getProgress();
      expect(progress.total).toBe(1);
      expect(progress.completed).toBe(1);
      expect(progress.percentage).toBeLessThanOrEqual(100);
      expect(progress.eta ?? 0).toBeGreaterThanOrEqual(0);
      _resetProgressTrackerForTests();
    });

    it('should stop when cost limit reached in streaming mode', async () => {
      const toolCall = makeToolCall('bash', { command: 'echo test' }, 'call_1');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: 'Running...',
        tool_calls: [toolCall],
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      // Cost limit reached — pre-check uses estimate (no side effects)
      (config.estimateSessionCostLimitReached as jest.Mock).mockReturnValue(true);
      (config.isSessionCostLimitReached as jest.Mock).mockReturnValue(true);
      (config.getSessionCost as jest.Mock).mockReturnValue(10);
      (config.getSessionCostLimit as jest.Mock).mockReturnValue(10);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Expensive', history, messages, null)
      );

      const costChunk = chunks.find(c => c.content?.includes('cost limit'));
      expect(costChunk).toBeDefined();
      const doneChunk = chunks.find(c => c.type === 'done');
      expect(doneChunk).toBeDefined();
    });

    it('announces the next batch before synthesizing a cost refusal for a reused ID', async () => {
      vi.stubEnv('CODEBUDDY_HEADLESS_LIVE_EVENTS', 'true');
      try {
        const first = makeToolCall('view_file', { path: 'first.txt' }, 'call_0');
        const second = makeToolCall('view_file', { path: 'second.txt' }, 'call_0');
        setupLLMFlow(deps, [{ content: '', tool_calls: [first] }, { content: '', tool_calls: [second] }]);
        (config.estimateSessionCostLimitReached as jest.Mock).mockReturnValueOnce(false).mockReturnValue(true);

        const chunks = await collectChunks(executor.processUserMessageStream(
          'Read both files', [], [], null, Date.now(), undefined, false, 'cli',
        ));
        const events = chunks.filter(chunk => chunk.type === 'tool_calls_ready' || chunk.type === 'tool_result');
        expect(events.map(event => event.type)).toEqual([
          'tool_calls_ready', 'tool_result', 'tool_calls_ready', 'tool_result',
        ]);
        // All results refer to the same objects as their batch announcements.
        expect(events[0]?.toolCalls?.[0]).toBe(first);
        expect(events[1]?.toolCall).toBe(first);
        // The second round gets its own id: `call_0` already names a call.
        const renamed = events[2]?.toolCalls?.[0];
        expect(renamed?.function).toEqual(second.function);
        expect(renamed?.id).not.toBe(first.id);
        expect(events[3]?.toolCall).toBe(renamed);
        expect(events[3]?.toolResult).toMatchObject({
          success: false, error: 'Skipped because the session cost limit was reached before tool execution.',
        });
        expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('should yield reasoning chunks when present', async () => {
      (deps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValue({
        displayContent: '',
        rawContent: '',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
        reasoningContent: 'Thinking about this...',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const reasoningChunk = chunks.find(c => c.type === 'reasoning');
      expect(reasoningChunk).toBeDefined();
      expect(reasoningChunk!.reasoning).toBe('Thinking about this...');
    });

    it('should handle stream errors gracefully', async () => {
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        throw new Error('Stream connection lost');
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const errorChunk = chunks.find(c => c.content?.includes('error'));
      expect(errorChunk).toBeDefined();
      const doneChunk = chunks.find(c => c.type === 'done');
      expect(doneChunk).toBeDefined();
    });

    it('should handle aborted signal in catch block', async () => {
      const abortController = new AbortController();

      (deps.client.chatStream as jest.Mock).mockImplementation(async function* () {
        abortController.abort();
        throw new Error('Aborted');
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, abortController)
      );

      const cancelChunk = chunks.find(c => c.content?.includes('cancelled'));
      expect(cancelChunk).toBeDefined();
    });

    it('should use bash streaming for bash tool calls', async () => {
      const toolCall = makeToolCall('bash', { command: 'echo hello' }, 'call_bash');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Running...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'Done.', tool_calls: undefined });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      // Mock bash streaming generator
      const mockGen = {
        next: jest.fn()
          .mockResolvedValueOnce({ value: 'hello\n', done: false })
          .mockResolvedValueOnce({ value: undefined, done: true }),
        return: jest.fn().mockResolvedValue({ done: true }),
        throw: jest.fn(),
        [Symbol.asyncIterator]() { return this; },
      };
      (deps.toolHandler.executeToolStreaming as jest.Mock).mockReturnValue(mockGen);

      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Running...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Done.' } }] };
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Run command', history, messages, null)
      );

      const toolStreamChunk = chunks.find(c => c.type === 'tool_stream');
      expect(toolStreamChunk).toBeDefined();
      expect(toolStreamChunk!.toolStreamData!.toolName).toBe('bash');
    });

    it('should emit token_count updates during tool rounds', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_1');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Reading...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'Done.', tool_calls: undefined });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Reading...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Done.' } }] };
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Read file', history, messages, null)
      );

      const tokenChunks = chunks.filter(c => c.type === 'token_count');
      // At least 2: initial + after tool round
      expect(tokenChunks.length).toBeGreaterThanOrEqual(2);
    });

    it('should not call search for non-Grok models', async () => {
      (config.isGrokModel as jest.Mock).mockReturnValue(false);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      // chatStream should be called with search off
      const chatStreamCall = (deps.client.chatStream as jest.Mock).mock.calls[0];
      expect(chatStreamCall[3]).toEqual({ search_parameters: { mode: 'off' } });
    });

    it('should enable search for Grok models when shouldUseSearchFor returns true', async () => {
      (config.isGrokModel as jest.Mock).mockReturnValue(true);
      (deps.toolSelectionStrategy.shouldUseSearchFor as jest.Mock).mockReturnValue(true);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('What is the weather?', history, messages, null)
      );

      const chatStreamCall = (deps.client.chatStream as jest.Mock).mock.calls[0];
      expect(chatStreamCall[3]).toEqual({ search_parameters: { mode: 'auto' } });
    });

    it('should reset streaming handler at start of each round', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      expect(deps.streamingHandler.reset).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Middleware Integration (Streaming)
  // =========================================================================

  describe('Middleware Integration', () => {
    let mockPipeline: any;

    beforeEach(() => {
      mockPipeline = {
        use: jest.fn(),
        remove: jest.fn(),
        runBeforeTurn: jest.fn().mockResolvedValue({ action: 'continue' }),
        runAfterTurn: jest.fn().mockResolvedValue({ action: 'continue' }),
        getMiddlewareNames: jest.fn().mockReturnValue(['test']),
      };
      deps.middlewarePipeline = mockPipeline;
      executor = new AgentExecutor(deps, config);
    });

    it('passes per-turn thinking selected by middleware to the provider', async () => {
      mockPipeline.runBeforeTurn.mockImplementation(async (ctx: { autoThinkingLevel?: string }) => {
        ctx.autoThinkingLevel = 'high';
        return { action: 'continue' };
      });
      await collectChunks(executor.processUserMessageStream('complex', [], [], null));
      expect((deps.client.chatStream as jest.Mock).mock.calls[0][2]).toMatchObject({ autoThinkingLevel: 'high' });
    });

    it('should run before_turn middleware', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      expect(mockPipeline.runBeforeTurn).toHaveBeenCalled();
    });

    it('should stop when before_turn middleware returns stop', async () => {
      mockPipeline.runBeforeTurn.mockResolvedValue({
        action: 'stop',
        message: 'Turn limit reached',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const stopChunk = chunks.find(c => c.content?.includes('Turn limit reached'));
      expect(stopChunk).toBeDefined();
      const doneChunk = chunks.find(c => c.type === 'done');
      expect(doneChunk).toBeDefined();
      // Should not call chat stream
      expect(deps.client.chatStream).not.toHaveBeenCalled();
    });

    it('should emit warning when before_turn middleware returns warn', async () => {
      mockPipeline.runBeforeTurn.mockResolvedValue({
        action: 'warn',
        message: 'Context is getting large',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const warnChunk = chunks.find(c => c.content?.includes('Context is getting large'));
      expect(warnChunk).toBeDefined();
    });

    it('should trigger compaction when before_turn returns compact', async () => {
      mockPipeline.runBeforeTurn.mockResolvedValue({ action: 'compact' });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      // prepareMessages should be called (for compaction)
      expect(deps.contextManager.prepareMessages).toHaveBeenCalled();
    });

    it('should run after_turn middleware after tool execution', async () => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_1');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Reading...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'Done.', tool_calls: undefined });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Reading...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Done.' } }] };
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Read file', history, messages, null)
      );

      expect(mockPipeline.runAfterTurn).toHaveBeenCalled();
    });

    it.each([false, true])('passes after-turn repair advice to the next model request (streaming=%s)', async (streaming) => {
      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_repair');
      const advice = 'Correct the failing import and rerun the tests before finishing.';
      mockPipeline.runAfterTurn.mockResolvedValueOnce({ action: 'warn', message: advice });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Checking...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'Done.', tool_calls: undefined });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [], remainingContent: '',
      });
      const sentMessages: CodeBuddyMessage[][] = [];
      (deps.client.chatStream as jest.Mock).mockImplementation(async function* (request: CodeBuddyMessage[]) {
        sentMessages.push(structuredClone(request));
        yield { choices: [{ delta: { content: sentMessages.length === 1 ? 'Checking...' : 'Done.' } }] };
      });
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];
      if (streaming) {
        await collectChunks(executor.processUserMessageStream('Read file', history, messages, null));
      } else {
        await executor.processUserMessage('Read file', history, messages);
      }
      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[0].some(message => String(message.content).includes(advice))).toBe(false);
      expect(sentMessages[1]).toContainEqual({
        role: 'system', content: `<context type="middleware-hint">\n${advice}\n</context>`,
      });
    });

    it('should stop when after_turn middleware returns stop', async () => {
      const toolCall = makeToolCall('bash', { command: 'echo 1' }, 'call_1');

      mockPipeline.runAfterTurn.mockResolvedValue({
        action: 'stop',
        message: 'Cost limit exceeded',
      });

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Running...', tool_calls: [toolCall] });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Do stuff', history, messages, null)
      );

      const stopChunk = chunks.find(c => c.content?.includes('Cost limit exceeded'));
      expect(stopChunk).toBeDefined();
    });

    it('should not suppress context warning when pipeline is set', async () => {
      // Context warnings from shouldWarn are always shown, even when pipeline is active
      (deps.contextManager.shouldWarn as jest.Mock).mockReturnValue({
        warn: true,
        message: 'Should not appear',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      // The shouldWarn result SHOULD be yielded regardless of pipeline state
      const contextWarnChunk = chunks.find(c => c.content?.includes('Should not appear'));
      expect(contextWarnChunk).toBeDefined();
    });

    it('should show context warning when no pipeline is set', async () => {
      // Remove pipeline
      deps.middlewarePipeline = undefined;
      executor = new AgentExecutor(deps, config);

      (deps.contextManager.shouldWarn as jest.Mock).mockReturnValue({
        warn: true,
        message: 'Context warning here',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const contextWarnChunk = chunks.find(c => c.content?.includes('Context warning here'));
      expect(contextWarnChunk).toBeDefined();
    });
  });

  // =========================================================================
  // LaneQueue Integration
  // =========================================================================

  describe('LaneQueue Integration', () => {
    it('pairs skipped calls with synthetic results in single-tool mode', async () => {
      config.singleToolMode = true;
      executor = new AgentExecutor(deps, config);
      const calls = [
        makeToolCall('read_file', {}, 'single_1'),
        makeToolCall('grep', {}, 'single_2'),
        makeToolCall('list_files', {}, 'single_3'),
      ];
      setupLLMFlow(deps, [
        { content: '', tool_calls: calls },
        { content: 'Done.' },
      ]);
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Use one tool', [], messages);

      expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(1);
      expect(
        messages.filter((entry) => entry.role === 'tool').map((entry) => entry.tool_call_id),
      ).toEqual(['single_1', 'single_2', 'single_3']);
    });

    it('executes read-only calls concurrently and appends tool results in call order', async () => {
      const toolCalls = [
        makeToolCall('read_file', { path: '/one' }, 'call_1'),
        makeToolCall('grep', { pattern: 'two' }, 'call_2'),
        makeToolCall('list_files', { path: '/three' }, 'call_3'),
      ];
      const started: string[] = [];
      const releases = new Map<string, () => void>();
      (deps.toolHandler.executeTool as jest.Mock).mockImplementation(
        (toolCall: ReturnType<typeof makeToolCall>) => new Promise((resolve) => {
          started.push(toolCall.id);
          releases.set(toolCall.id, () => resolve({
            success: true,
            output: `result:${toolCall.id}`,
          }));
        }),
      );
      setupLLMFlow(deps, [
        { content: '', tool_calls: toolCalls },
        { content: 'Done.' },
      ]);

      const messages: CodeBuddyMessage[] = [];
      const turn = executor.processUserMessage('Read three files', [], messages);
      const deadline = Date.now() + 1000;
      while (started.length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      expect(started).toEqual(['call_1', 'call_2', 'call_3']);
      releases.get('call_3')?.();
      releases.get('call_1')?.();
      releases.get('call_2')?.();
      await turn;

      expect(
        messages
          .filter((entry) => entry.role === 'tool')
          .map((entry) => entry.tool_call_id),
      ).toEqual(['call_1', 'call_2', 'call_3']);
    });

    it('uses mutating calls as exclusive barriers between read batches', async () => {
      const calls = [
        makeToolCall('read_file', {}, 'read_before'),
        makeToolCall('create_file', {}, 'write_middle'),
        makeToolCall('grep', {}, 'read_after'),
      ];
      const events: string[] = [];
      (deps.toolHandler.executeTool as jest.Mock).mockImplementation(
        async (toolCall: ReturnType<typeof makeToolCall>) => {
          events.push(`start:${toolCall.id}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
          events.push(`end:${toolCall.id}`);
          return { success: true, output: toolCall.id };
        },
      );
      setupLLMFlow(deps, [
        { content: '', tool_calls: calls },
        { content: 'Done.' },
      ]);

      await executor.processUserMessage('Read, write, read', [], []);

      expect(events).toEqual([
        'start:read_before',
        'end:read_before',
        'start:write_middle',
        'end:write_middle',
        'start:read_after',
        'end:read_after',
      ]);
    });

    it('should use lane queue when provided', async () => {
      const mockLaneQueue = {
        enqueue: jest.fn().mockImplementation((_lane: string, fn: () => unknown) => fn()),
      };
      deps.laneQueue = mockLaneQueue as any;
      executor = new AgentExecutor(deps, config);

      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_1');

      setupLLMFlow(deps, [
        { content: 'Reading...', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Read file', history, messages);

      expect(mockLaneQueue.enqueue).toHaveBeenCalled();
    });

    it('should mark read-only tools as parallel in lane queue', async () => {
      const mockLaneQueue = {
        enqueue: jest.fn().mockImplementation((_lane: string, fn: () => unknown) => fn()),
      };
      deps.laneQueue = mockLaneQueue as any;
      executor = new AgentExecutor(deps, config);

      const toolCall = makeToolCall('grep', { pattern: 'test' }, 'call_1');

      setupLLMFlow(deps, [
        { content: 'Searching...', tool_calls: [toolCall] },
        { content: 'Found.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Search for test', history, messages);

      const enqueueCall = mockLaneQueue.enqueue.mock.calls[0];
      expect(enqueueCall[2].parallel).toBe(true);
    });

    it('should mark write tools as non-parallel', async () => {
      const mockLaneQueue = {
        enqueue: jest.fn().mockImplementation((_lane: string, fn: () => unknown) => fn()),
      };
      deps.laneQueue = mockLaneQueue as any;
      executor = new AgentExecutor(deps, config);

      // Phase D: `bash` is in STREAMING_TOOLS and bypasses executeToolViaLane.
      // Use create_file (write tool, non-streaming) to test the lane queue path.
      const toolCall = makeToolCall('create_file', { path: '/x.txt', content: 'x' }, 'call_1');

      setupLLMFlow(deps, [
        { content: 'Writing...', tool_calls: [toolCall] },
        { content: 'Written.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Delete file', history, messages);

      const enqueueCall = mockLaneQueue.enqueue.mock.calls[0];
      expect(enqueueCall[2].parallel).toBe(false);
    });

    it('should fall back to direct execution without lane queue', async () => {
      // No lane queue
      deps.laneQueue = undefined;
      executor = new AgentExecutor(deps, config);

      const toolCall = makeToolCall('read_file', { path: '/test.txt' }, 'call_1');

      setupLLMFlow(deps, [
        { content: 'Reading...', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Read file', history, messages);

      expect(deps.toolHandler.executeTool).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Message Queue (Steering)
  // =========================================================================

  describe('Message Queue Steering', () => {
    it('cuts a text stream at a safe point and reinjects the steering message', async () => {
      let queued = true;
      const mockMQ = {
        hasSteeringMessage: jest.fn(() => queued),
        consumeSteeringMessage: jest.fn(() => {
          queued = false;
          return {
            content: 'Redirect the answer',
            source: 'user',
            timestamp: new Date(),
          };
        }),
        hasPendingMessages: jest.fn().mockReturnValue(false),
        getMode: jest.fn().mockReturnValue('steer'),
      };
      deps.messageQueue = mockMQ as unknown as NonNullable<ExecutorDependencies['messageQueue']>;
      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Partial answer' } }] };
          yield { choices: [{ delta: { content: ' must not be consumed' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Redirected answer' } }] };
        });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Partial answer', tool_calls: undefined })
        .mockReturnValueOnce({ content: 'Redirected answer', tool_calls: undefined });

      const messages: CodeBuddyMessage[] = [];
      const chunks = await collectChunks(
        new AgentExecutor(deps, config).processUserMessageStream('Start', [], messages, null),
      );

      expect(chunks).toContainEqual({
        type: 'steer',
        steer: { content: 'Redirect the answer', source: 'user' },
      });
      expect(deps.client.chatStream).toHaveBeenCalledTimes(2);
      expect(messages.map((entry) => [entry.role, entry.content])).toEqual([
        ['system', '<context type="lessons">\nPHASE_A_LESSONS_SENTINEL\n</context>'],
        ['assistant', 'Partial answer'],
        ['user', 'Redirect the answer'],
        ['assistant', 'Redirected answer'],
      ]);
    });

    it('defers steering until every observed tool call has a result', async () => {
      const toolCall = makeToolCall('bash', { command: 'echo test' }, 'call_1');

      const mockMQ = {
        hasSteeringMessage: jest.fn().mockReturnValue(true),
        consumeSteeringMessage: jest.fn().mockReturnValueOnce({
          content: 'Stop and do this instead',
          source: 'user',
          timestamp: new Date(),
        }),
        hasPendingMessages: jest.fn().mockReturnValue(false),
        getMode: jest.fn().mockReturnValue('steer'),
      };
      (deps as any).messageQueue = mockMQ;
      executor = new AgentExecutor(deps, config);

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Running...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'OK, doing that.', tool_calls: undefined });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Running...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'OK.' } }] };
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Do something', history, messages, null)
      );

      const steerChunk = chunks.find((c: any) => c.type === 'steer');
      expect(steerChunk).toBeDefined();
      expect((steerChunk as any).steer.content).toBe('Stop and do this instead');
      expect(deps.toolHandler.executeToolStreaming).toHaveBeenCalledWith(
        toolCall,
        undefined,
      );
      const assistantIndex = messages.findIndex((entry) => entry.role === 'assistant');
      const resultIndex = messages.findIndex((entry) => entry.role === 'tool');
      const steerIndex = messages.findIndex(
        (entry) => entry.role === 'user' && entry.content === 'Stop and do this instead',
      );
      expect(assistantIndex).toBeLessThan(resultIndex);
      expect(resultIndex).toBeLessThan(steerIndex);
      expect(messages[resultIndex]?.tool_call_id).toBe('call_1');
    });

    it('should process followup messages at end of stream', async () => {
      const mockMQ = {
        hasSteeringMessage: jest.fn().mockReturnValue(false),
        hasPendingMessages: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('followup'),
        drain: jest.fn().mockReturnValue([
          { content: 'Follow up 1', source: 'user', timestamp: new Date() },
          { content: 'Follow up 2', source: 'user', timestamp: new Date() },
        ]),
      };
      (deps as any).messageQueue = mockMQ;
      executor = new AgentExecutor(deps, config);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const steerChunk = chunks.find((c: any) => c.type === 'steer');
      expect(steerChunk).toBeDefined();
      expect((steerChunk as any).steer.content).toContain('followup');
    });

    it('should process collect messages at end of stream', async () => {
      const mockMQ = {
        hasSteeringMessage: jest.fn().mockReturnValue(false),
        hasPendingMessages: jest.fn().mockReturnValue(true),
        getMode: jest.fn().mockReturnValue('collect'),
        collect: jest.fn().mockReturnValue('Collected messages here'),
      };
      (deps as any).messageQueue = mockMQ;
      executor = new AgentExecutor(deps, config);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      const steerChunk = chunks.find((c: any) => c.type === 'steer');
      expect(steerChunk).toBeDefined();
      expect((steerChunk as any).steer.content).toBe('Collected messages here');
    });
  });

  // =========================================================================
  // Cost Tracking
  // =========================================================================

  it('sends image mentions as multimodal user parts through the full turn loop', async () => {
    // A fresh clone has no `_qa/`: the fixture lives under the isolated temporary directory.
    const root = await mkdtemp(path.join(os.tmpdir(), 'image-turn-'));
    try {
      const file = path.join(root, 'an image.png');
      await writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9N0AAAAASUVORK5CYII=', 'base64'));
      (deps.client.getCurrentModel as jest.Mock).mockReturnValue('gpt-4o');
      const messages: CodeBuddyMessage[] = [{ role: 'user', content: `Inspect @image:${encodeURIComponent(file)}` }];
      await executor.processUserMessage(`Inspect @image:${encodeURIComponent(file)}`, [], messages);
      expect(messages.some(message => message.role === 'user' && Array.isArray(message.content) &&
        message.content.some(part => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,')))).toBe(true);
      expect(messages.filter(message => message.role === 'system').some(message => String(message.content).includes('base64,'))).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  describe('Cost Tracking', () => {
    it('displays the cost actually recorded for the turn', async () => {
      let sessionCost = 0.05;
      config.getSessionCost = jest.fn(() => sessionCost);
      config.recordSessionCost = jest.fn(() => { sessionCost += 0.003819; });
      const chunks = await collectChunks(new AgentExecutor(deps, config).processUserMessageStream('Hello', [], [], null));
      const output = chunks.filter(chunk => chunk.type === 'content').map(chunk => chunk.content).join('');
      expect(output).toContain('cost: $0.003819');
    });
    it('records a tool-using turn exactly once with the default cost middleware', async () => {
      const toolCall = makeToolCall('read_file', { path: '/x' }, 'cost_once');
      setupLLMFlow(deps, [
        { content: '', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);
      const pipeline = new MiddlewarePipeline();
      pipeline.use(new CostLimitMiddleware({
        isSessionCostLimitReached: config.isSessionCostLimitReached,
      }));
      deps.middlewarePipeline = pipeline;

      await new AgentExecutor(deps, config).processUserMessage('Read it', [], []);

      expect(config.recordSessionCost).toHaveBeenCalledTimes(1);
    });

    it('records cumulative input cost across provider rounds', async () => {
      const toolCall = makeToolCall('read_file', { path: '/x' }, 'cost_round_1');
      setupLLMFlow(deps, [
        { content: '', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);
      (deps.tokenCounter.countMessageTokens as jest.Mock).mockImplementation(
        (batch: CodeBuddyMessage[]) => batch.length,
      );
      const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'start' }];

      await executor.processUserMessage('start', [], messages);

      // Round 1 sends the user message and the lessons block sealed with it.
      // Round 2 also sends the assistant call and its result: 4 messages.
      expect(config.recordSessionCost).toHaveBeenCalledWith(2 + 4, 100);
    });

    it('should record session cost after processing', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      expect(config.recordSessionCost).toHaveBeenCalled();
    });

    it('should check cost limit after recording', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      expect(config.isSessionCostLimitReached).toHaveBeenCalled();
    });

    it('should record + check session cost when limit reached after processing', async () => {
      // Phase D: cost warning is yielded as a `content` event, not a ChatEntry.
      // Invariant: recordSessionCost + isSessionCostLimitReached are both called.
      (config.isSessionCostLimitReached as jest.Mock).mockReturnValue(true);
      (config.getSessionCost as jest.Mock).mockReturnValue(10.5);
      (config.getSessionCostLimit as jest.Mock).mockReturnValue(10);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await executor.processUserMessage('Hello', history, messages);

      expect(config.recordSessionCost).toHaveBeenCalled();
      expect(config.isSessionCostLimitReached).toHaveBeenCalled();
    });

    it('should record cost in streaming mode', async () => {
      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      expect(config.recordSessionCost).toHaveBeenCalled();
    });

    it('should stop streaming when cost limit exceeded at end of loop', async () => {
      // Cost is now only recorded at end-of-loop (not in legacy inline path)
      // This tests that end-of-loop recording detects cost limit
      (config.isSessionCostLimitReached as jest.Mock).mockReturnValue(true);
      (config.getSessionCost as jest.Mock).mockReturnValue(10.5);
      (config.getSessionCostLimit as jest.Mock).mockReturnValue(10);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const chunks = await collectChunks(
        executor.processUserMessageStream('Expensive', history, messages, null)
      );

      const costChunk = chunks.find(c => c.content?.includes('cost limit'));
      expect(costChunk).toBeDefined();
    });
  });

  // =========================================================================
  // Edge Cases
  // =========================================================================

  describe('Edge Cases', () => {
    it('should handle empty tool_calls array (treated as no tool calls)', async () => {
      setupLLMFlow(deps, [{ content: 'No tools needed.', tool_calls: [] }]);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Hello', history, messages);

      expect(entries.length).toBe(1);
      expect(entries[0].content).toBe('No tools needed.');
    });

    it('should handle null content in assistant message', async () => {
      // Null content is retried once without a fabricated assistant placeholder.
      (deps.client.chatStream as jest.Mock).mockImplementationOnce(async function* () {
        // No content
      });
      (deps.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValueOnce({
        content: null,
        tool_calls: null,
      });
      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Hello', history, messages);

      expect(entries.length).toBe(1);
      expect(entries[0].content).toContain('Test response');
      expect(deps.client.chatStream).toHaveBeenCalledTimes(2);
    });

    it('should handle tool returning no output', async () => {
      // Phase D: use non-streaming tool so executeTool mock applies.
      const toolCall = makeToolCall('read_file', { path: '/empty.txt' }, 'call_1');

      setupLLMFlow(deps, [
        { content: '', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);

      (deps.toolHandler.executeTool as jest.Mock).mockResolvedValueOnce({
        success: true,
        output: undefined,
      });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      const entries = await executor.processUserMessage('Run', history, messages);

      const toolResult = entries.find(e => e.type === 'tool_result');
      expect(toolResult).toBeDefined();
      expect(toolResult!.content).toBe('Success');
    });

    it('should handle zero maxToolRounds', async () => {
      config.maxToolRounds = 0;
      executor = new AgentExecutor(deps, config);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      // Even with 0 rounds, the while loop won't execute
      // but the initial select + chat should still happen
      const chunks = await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, null)
      );

      // Should have max rounds warning since 0 >= 0
      const maxRoundChunk = chunks.find(c => c.content?.includes('Maximum tool execution rounds'));
      expect(maxRoundChunk).toBeDefined();
    });

    it('should cache tools only on first round', async () => {
      const toolCall = makeToolCall('bash', { command: 'echo test' }, 'call_1');

      (deps.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'Running...', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'Done.', tool_calls: undefined });

      (deps.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });

      (deps.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Running...' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'Done.' } }] };
        });

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [];

      await collectChunks(
        executor.processUserMessageStream('Run', history, messages, null)
      );

      // cacheTools should be called once (round 0 only)
      expect(deps.toolSelectionStrategy.cacheTools).toHaveBeenCalledTimes(1);
    });

    it('should pass middleware context with correct fields', async () => {
      const mockPipeline = {
        runBeforeTurn: jest.fn().mockResolvedValue({ action: 'continue' }),
        runAfterTurn: jest.fn().mockResolvedValue({ action: 'continue' }),
        getMiddlewareNames: jest.fn().mockReturnValue(['test']),
      };
      deps.middlewarePipeline = mockPipeline as any;
      executor = new AgentExecutor(deps, config);

      const history: ChatEntry[] = [];
      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'Hi' }];
      const abortController = new AbortController();

      await collectChunks(
        executor.processUserMessageStream('Hello', history, messages, abortController)
      );

      const ctx = mockPipeline.runBeforeTurn.mock.calls[0][0];
      expect(ctx).toHaveProperty('toolRound');
      expect(ctx).toHaveProperty('maxToolRounds');
      expect(ctx).toHaveProperty('sessionCost');
      expect(ctx).toHaveProperty('sessionCostLimit');
      expect(ctx).toHaveProperty('inputTokens');
      expect(ctx).toHaveProperty('outputTokens');
      expect(ctx).toHaveProperty('history');
      expect(ctx).toHaveProperty('messages');
      expect(ctx).toHaveProperty('isStreaming', true);
      expect(ctx).toHaveProperty('abortController');
    });
  });

  // =========================================================================
  // Parity: sequential vs streaming
  //
  // Safety net for the agent-executor decomposition (v2 refactor / Vague 1).
  // Both entry points share preprocessUserMessage, lessons/todo injection,
  // output sanitization, transcript repair, and the __SESSIONS_YIELD__ signal.
  // After the refactor (single async-iterator core consumed by both paths),
  // these assertions stay green without modification.
  // =========================================================================

  describe('parity: sequential vs streaming', () => {
    it('both paths produce assistant output and append to messages on a no-tool input', async () => {
      const seqHistory: ChatEntry[] = [];
      const seqMessages: CodeBuddyMessage[] = [];
      const seqEntries = await executor.processUserMessage(
        'Hello',
        seqHistory,
        seqMessages
      );

      const streamDeps = createMockDeps();
      const streamConfig = createMockConfig();
      const streamExec = new AgentExecutor(streamDeps, streamConfig);
      const streamHistory: ChatEntry[] = [];
      const streamMessages: CodeBuddyMessage[] = [];
      const streamChunks = await collectChunks(
        streamExec.processUserMessageStream(
          'Hello',
          streamHistory,
          streamMessages,
          null
        )
      );

      expect(seqEntries.some(e => e.type === 'assistant')).toBe(true);
      expect(streamHistory.some(e => e.type === 'assistant')).toBe(true);
      expect(seqMessages.some(m => m.role === 'assistant')).toBe(true);
      expect(streamMessages.some(m => m.role === 'assistant')).toBe(true);
      expect(streamChunks.some(c => c.type === 'token_count')).toBe(true);
      expect(streamChunks.some(c => c.type === 'done')).toBe(true);
    });

    it('both paths dispatch the same tool name and args on a single tool call', async () => {
      const toolCall = makeToolCall('read_file', { path: '/parity.txt' }, 'parity_1');

      // Sequential — Phase D: now consumes runTurnLoop, so mocks the streaming flow.
      const depsSeq = createMockDeps();
      const configSeq = createMockConfig();
      setupLLMFlow(depsSeq, [
        { content: 'reading', tool_calls: [toolCall] },
        { content: 'done' },
      ]);
      const execSeq = new AgentExecutor(depsSeq, configSeq);
      await execSeq.processUserMessage('go', [], []);

      // Streaming — pattern inherited from "should yield tool_result chunks":
      // tool_calls live on streamingHandler.getAccumulatedMessage (round 0),
      // extractToolCalls returns empty, chatStream yields content deltas.
      const depsStream = createMockDeps();
      const configStream = createMockConfig();
      (depsStream.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'reading', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'done', tool_calls: undefined });
      (depsStream.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });
      (depsStream.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'reading' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'done' } }] };
        });
      const execStream = new AgentExecutor(depsStream, configStream);
      await collectChunks(execStream.processUserMessageStream('go', [], [], null));

      const seqCalls = (depsSeq.toolHandler.executeTool as jest.Mock).mock.calls;
      const streamCalls = (depsStream.toolHandler.executeTool as jest.Mock).mock.calls;

      expect(seqCalls.length).toBeGreaterThanOrEqual(1);
      expect(streamCalls.length).toBeGreaterThanOrEqual(1);
      expect(seqCalls[0][0].function.name).toBe(streamCalls[0][0].function.name);
      expect(seqCalls[0][0].function.arguments).toBe(streamCalls[0][0].function.arguments);
    });

    // Helper: build a 2-round mock setup for a sequential executor.
    // Round 0: tool call A → tool result. Round 1: tool call B → tool result.
    // Round 2: final assistant content.
    //
    // Phase D: sequential now consumes runTurnLoop (streaming flow), so this
    // helper sets up the same mocks as setupStreamingMultiRound. Kept distinct
    // for parity-test readability — the two paths now share the underlying flow.
    function setupSequentialMultiRound(d: ExecutorDependencies) {
      const tA = makeToolCall('read_file', { path: '/a.txt' }, 'mr_a');
      const tB = makeToolCall('read_file', { path: '/b.txt' }, 'mr_b');
      setupLLMFlow(d, [
        { content: 'r0', tool_calls: [tA] },
        { content: 'r1', tool_calls: [tB] },
        { content: 'final' },
      ]);
    }

    // Helper: build a 2-round mock setup for a streaming executor.
    function setupStreamingMultiRound(d: ExecutorDependencies) {
      const tA = makeToolCall('read_file', { path: '/a.txt' }, 'mr_a');
      const tB = makeToolCall('read_file', { path: '/b.txt' }, 'mr_b');
      (d.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'r0', tool_calls: [tA] })
        .mockReturnValueOnce({ content: 'r1', tool_calls: [tB] })
        .mockReturnValueOnce({ content: 'final', tool_calls: undefined });
      (d.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });
      (d.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'r0' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'r1' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'final' } }] };
        });
    }

    it('both paths call prepareMessages the same number of times across multi-round', async () => {
      const depsSeq = createMockDeps();
      const configSeq = createMockConfig();
      setupSequentialMultiRound(depsSeq);
      const execSeq = new AgentExecutor(depsSeq, configSeq);
      await execSeq.processUserMessage('mr', [], []);

      const depsStream = createMockDeps();
      const configStream = createMockConfig();
      setupStreamingMultiRound(depsStream);
      const execStream = new AgentExecutor(depsStream, configStream);
      await collectChunks(execStream.processUserMessageStream('mr', [], [], null));

      const seqCalls = (depsSeq.contextManager.prepareMessages as jest.Mock).mock.calls.length;
      const streamCalls = (depsStream.contextManager.prepareMessages as jest.Mock).mock.calls.length;

      // Sequential path triggers prepareMessages at line ~528 (round 0) and line ~730 (between rounds)
      // Streaming path triggers prepareMessages at line ~1113 (round 0) and line ~1328 (between rounds)
      // After fusion in task #5, both must keep the same call count for transcript-repair invariant.
      expect(seqCalls).toBeGreaterThanOrEqual(2); // at least round-0 + 1 between-round
      expect(streamCalls).toBeGreaterThanOrEqual(2);
      expect(seqCalls).toBe(streamCalls);
    });

    it('both paths execute the same number of tools across multi-round', async () => {
      const depsSeq = createMockDeps();
      const configSeq = createMockConfig();
      setupSequentialMultiRound(depsSeq);
      const execSeq = new AgentExecutor(depsSeq, configSeq);
      await execSeq.processUserMessage('mr', [], []);

      const depsStream = createMockDeps();
      const configStream = createMockConfig();
      setupStreamingMultiRound(depsStream);
      const execStream = new AgentExecutor(depsStream, configStream);
      await collectChunks(execStream.processUserMessageStream('mr', [], [], null));

      const seqExec = (depsSeq.toolHandler.executeTool as jest.Mock).mock.calls.length;
      const streamExec = (depsStream.toolHandler.executeTool as jest.Mock).mock.calls.length;

      expect(seqExec).toBe(2);
      expect(streamExec).toBe(2);
      expect(seqExec).toBe(streamExec);
    });

    it('both paths record session cost exactly once at end of loop', async () => {
      // Single-message input: ensures the "no double-count" fix from audit 2026-03-10
      // stays applied in both paths after the fusion.
      const depsSeq = createMockDeps();
      const configSeq = createMockConfig();
      const execSeq = new AgentExecutor(depsSeq, configSeq);
      await execSeq.processUserMessage('Hello', [], []);

      const depsStream = createMockDeps();
      const configStream = createMockConfig();
      const execStream = new AgentExecutor(depsStream, configStream);
      await collectChunks(execStream.processUserMessageStream('Hello', [], [], null));

      const seqRecordCalls = (configSeq.recordSessionCost as jest.Mock).mock.calls.length;
      const streamRecordCalls = (configStream.recordSessionCost as jest.Mock).mock.calls.length;

      expect(seqRecordCalls).toBe(1);
      expect(streamRecordCalls).toBe(1);
    });

    it('both paths record session cost exactly once even on multi-round', async () => {
      const depsSeq = createMockDeps();
      const configSeq = createMockConfig();
      setupSequentialMultiRound(depsSeq);
      const execSeq = new AgentExecutor(depsSeq, configSeq);
      await execSeq.processUserMessage('mr', [], []);

      const depsStream = createMockDeps();
      const configStream = createMockConfig();
      setupStreamingMultiRound(depsStream);
      const execStream = new AgentExecutor(depsStream, configStream);
      await collectChunks(execStream.processUserMessageStream('mr', [], [], null));

      // Cost should only be recorded ONCE at end of loop, regardless of round count.
      // Pre-checks during the loop use estimateSessionCostLimitReached (no side effects).
      expect((configSeq.recordSessionCost as jest.Mock).mock.calls.length).toBe(1);
      expect((configStream.recordSessionCost as jest.Mock).mock.calls.length).toBe(1);
    });

    // TODO Task #5 — décision #4 du plan : promouvoir injectNextRoundContext au streaming.
    //
    // Aujourd'hui : sequential appelle injectNextRoundContext (agent-executor.ts:931),
    // streaming ne l'appelle nulle part. La décision #4 alignera les deux paths.
    //
    // Le filet est direct : on inspecte le mock factory de context-pipeline qui
    // wrappe injectNextRoundContext. Le test fail aujourd'hui (streaming = 0 calls)
    // — c'est la PREUVE que c'est un vrai filet, pas un placeholder. Quand décision #4
    // sera appliquée, retirer .skip → test passe → régression future détectable.
    it('décision #4 (applied): both paths invoke injectNextRoundContext on multi-round', async () => {
      const nextRoundMock = injectNextRoundContextMock as unknown as jest.Mock;
      // Sanity check: the mock factory worked, this is a real spy.
      expect(jest.isMockFunction(nextRoundMock)).toBe(true);

      // CODE_SIGNALS match → queryComplexity === 'complex'
      const complexMsg = 'implement multi-round fix and refactor the queue';

      // Sequential — should call injectNextRoundContext between rounds.
      nextRoundMock.mockClear();
      const depsSeq = createMockDeps();
      setupSequentialMultiRound(depsSeq);
      await new AgentExecutor(depsSeq, createMockConfig()).processUserMessage(complexMsg, [], []);
      const seqCallCount = nextRoundMock.mock.calls.length;
      expect(seqCallCount).toBeGreaterThanOrEqual(1);

      // Streaming — same invariant must hold AFTER décision #4 is applied.
      // Today this fails (streaming has zero calls to injectNextRoundContext).
      nextRoundMock.mockClear();
      const depsStream = createMockDeps();
      setupStreamingMultiRound(depsStream);
      await collectChunks(
        new AgentExecutor(depsStream, createMockConfig()).processUserMessageStream(
          complexMsg, [], [], null
        )
      );
      const streamCallCount = nextRoundMock.mock.calls.length;
      expect(streamCallCount).toBeGreaterThanOrEqual(1);
    });

    // L1 — injectInitialContext is round-0 ONLY. It previously ran every round
    // (no toolRounds===0 guard), double-injecting lessons/todo/KG/user-model and
    // re-running the workspace/decision/ICM providers (3s timeouts) on every tool
    // round. Pin: exactly ONE call across a multi-round turn, on both paths.
    it('L1: injectInitialContext runs exactly once across a multi-round turn (both paths)', async () => {
      const initialMock = injectInitialContextMock as unknown as jest.Mock;
      const nextRoundMock = injectNextRoundContextMock as unknown as jest.Mock;
      expect(jest.isMockFunction(initialMock)).toBe(true);

      const complexMsg = 'implement multi-round fix and refactor the queue';

      // Sequential
      initialMock.mockClear();
      nextRoundMock.mockClear();
      const depsSeq = createMockDeps();
      setupSequentialMultiRound(depsSeq);
      await new AgentExecutor(depsSeq, createMockConfig()).processUserMessage(complexMsg, [], []);
      expect(initialMock.mock.calls.length).toBe(1);
      // between-rounds injection still fires on rounds >0
      expect(nextRoundMock.mock.calls.length).toBeGreaterThanOrEqual(1);

      // Streaming
      initialMock.mockClear();
      nextRoundMock.mockClear();
      const depsStream = createMockDeps();
      setupStreamingMultiRound(depsStream);
      await collectChunks(
        new AgentExecutor(depsStream, createMockConfig()).processUserMessageStream(complexMsg, [], [], null)
      );
      expect(initialMock.mock.calls.length).toBe(1);
      expect(nextRoundMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it('passes JIT context discovered after a tool to the next provider round', async () => {
      const toolCall = makeToolCall('view_file', { path: 'src/example.ts' }, 'jit_context');
      setupLLMFlow(deps, [
        { content: '', tool_calls: [toolCall] },
        { content: 'Done.' },
      ]);
      const jitMock = runJitContextDiscoveryMock as unknown as jest.Mock;
      jitMock.mockResolvedValueOnce([
        { role: 'system', content: 'JIT_CONTEXT_SENTINEL' },
      ]);

      await executor.processUserMessage('Inspect the file', [], []);

      const secondRoundMessages = (deps.client.chatStream as jest.Mock).mock.calls[1][0] as
        CodeBuddyMessage[];
      expect(secondRoundMessages).toContainEqual({
        role: 'system',
        content: 'JIT_CONTEXT_SENTINEL',
      });
    });

    // -------------------------------------------------------------------------
    // Phase A — Invariants additionnels (advisor recommendation)
    //
    // Couvrent ce que le sentinel initial ne touchait pas et qui sont à risque
    // de régression silencieuse pendant la fusion (task #5 steps 4-7).
    // -------------------------------------------------------------------------

    it('output sanitizer parity: <think>...</think> stripped from final assistant content in both paths', async () => {
      // Décision implicite : la fusion doit préserver l'invariant que les
      // tokens de leakage modèle (<think>, <|im_start|>, [INST], etc.) ne
      // remontent JAMAIS dans le content final exposé au consommateur.
      // Boundaries différentes (chunk-level vs final-message) — on assert
      // l'end-state, pas le mécanisme.
      const dirty = '<think>secret reasoning</think>visible answer';

      // Sequential — Phase D: consumes runTurnLoop, mock streaming flow.
      const depsSeq = createMockDeps();
      setupLLMFlow(depsSeq, [{ content: dirty }]);
      const seqEntries = await new AgentExecutor(depsSeq, createMockConfig()).processUserMessage('hi', [], []);
      const seqAssistant = seqEntries.find(e => e.type === 'assistant');
      expect(seqAssistant).toBeDefined();
      expect(seqAssistant!.content).not.toContain('<think>');
      expect(seqAssistant!.content).not.toContain('secret reasoning');
      expect(seqAssistant!.content).toContain('visible answer');

      // Streaming
      const depsStream = createMockDeps();
      (depsStream.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: dirty,
        tool_calls: undefined,
      });
      const streamHistory: ChatEntry[] = [];
      await collectChunks(
        new AgentExecutor(depsStream, createMockConfig()).processUserMessageStream('hi', streamHistory, [], null)
      );
      const streamAssistant = streamHistory.find(e => e.type === 'assistant');
      expect(streamAssistant).toBeDefined();
      expect(streamAssistant!.content).not.toContain('<think>');
      expect(streamAssistant!.content).not.toContain('secret reasoning');
    });

    it('__SESSIONS_YIELD__ signal does not crash either path when present in content', async () => {
      // Lock-in : la fusion doit préserver la robustesse face au signal yield.
      // Quel que soit le comportement exact (extraction, parent suspension, etc.),
      // les deux paths doivent compléter sans throw.
      const yieldContent = `Some response. ${YIELD_SIGNAL}:test_child_id continues here.`;

      const depsSeq = createMockDeps();
      setupLLMFlow(depsSeq, [{ content: yieldContent }]);
      await expect(
        new AgentExecutor(depsSeq, createMockConfig()).processUserMessage('hi', [], [])
      ).resolves.toBeDefined();

      const depsStream = createMockDeps();
      (depsStream.streamingHandler.getAccumulatedMessage as jest.Mock).mockReturnValue({
        content: yieldContent,
        tool_calls: undefined,
      });
      await expect(
        collectChunks(
          new AgentExecutor(depsStream, createMockConfig()).processUserMessageStream('hi', [], [], null)
        )
      ).resolves.toBeDefined();
    });

    it('preserves an interactive-shell question for sequential callers and yields ask_user while streaming', async () => {
      // The sequential path cannot suspend for an answer, but it must still
      // return the question so headless, HTTP, MCP, cron, and channel callers
      // can surface it and submit the answer as a later turn.
      const toolCall = makeToolCall('shell', { command: 'sudo rm -rf /' }, 'shell_1');
      const interactivePayload = `${INTERACTIVE_SHELL_SIGNAL}:Confirm dangerous command?`;

      // Sequential — Phase D consumes runTurnLoop and materializes the
      // otherwise streaming-only question as an assistant entry.
      const depsSeq = createMockDeps();
      setupLLMFlow(depsSeq, [
        { content: 'r0', tool_calls: [toolCall] },
        { content: 'final' },
      ]);
      (depsSeq.toolHandler.executeTool as jest.Mock).mockResolvedValue({
        success: true,
        output: interactivePayload,
      });
      const seqEntries = await new AgentExecutor(depsSeq, createMockConfig()).processUserMessage('go', [], []);
      expect(seqEntries.at(-1)).toMatchObject({
        type: 'assistant',
        content: expect.stringContaining('Do you want to open an interactive terminal'),
      });

      // Streaming — même setup, doit yield un chunk ask_user.
      const depsStream = createMockDeps();
      (depsStream.streamingHandler.getAccumulatedMessage as jest.Mock)
        .mockReturnValueOnce({ content: 'r0', tool_calls: [toolCall] })
        .mockReturnValueOnce({ content: 'final', tool_calls: undefined });
      (depsStream.streamingHandler.extractToolCalls as jest.Mock).mockReturnValue({
        toolCalls: [],
        remainingContent: '',
      });
      (depsStream.client.chatStream as jest.Mock)
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'r0' } }] };
        })
        .mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: 'final' } }] };
        });
      (depsStream.toolHandler.executeTool as jest.Mock).mockResolvedValue({
        success: true,
        output: interactivePayload,
      });
      const streamChunks = await collectChunks(
        new AgentExecutor(depsStream, createMockConfig()).processUserMessageStream('go', [], [], null)
      );
      const streamAskUser = streamChunks.find(c => c.type === 'ask_user');
      expect(streamAskUser).toBeDefined();
      expect(streamAskUser?.askUser).toHaveProperty('interactiveShell');
    });

    it('abort during streaming does not double-record session cost', async () => {
      // L'audit 2026-03-10 a corrigé le double-count de recordSessionCost.
      // La fusion doit préserver : exactly 1 call même quand l'utilisateur abort
      // mid-stream. Filet contre une régression silencieuse de cost tracking.
      const abortController = new AbortController();
      const depsStream = createMockDeps();
      (depsStream.client.chatStream as jest.Mock).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'partial' } }] };
        abortController.abort();
        yield { choices: [{ delta: { content: ' more' } }] };
      });
      (depsStream.streamingHandler.accumulateChunk as jest.Mock).mockReturnValue({
        displayContent: 'partial',
        rawContent: 'partial',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      });

      const streamConfig = createMockConfig();
      await collectChunks(
        new AgentExecutor(depsStream, streamConfig).processUserMessageStream(
          'hi',
          [],
          [],
          abortController
        )
      );

      // Exactly one finally-backed record, including the interrupted provider round.
      expect(streamConfig.recordSessionCost).toHaveBeenCalledTimes(1);
      expect(streamConfig.recordSessionCost).toHaveBeenCalledWith(
        expect.any(Number),
        expect.any(Number),
      );
    });

    it('starts prompt building, tool selection, and context lookup before awaiting any one', async () => {
      const started: string[] = [];
      const release = new Map<string, () => void>();
      const delayed = <T>(name: string, value: T): Promise<T> => {
        started.push(name);
        return new Promise<T>((resolve) => {
          release.set(name, () => resolve(value));
        });
      };

      const depsConcurrent = createMockDeps({
        rebuildSystemPromptForQuery: () => delayed('prompt', 'REBUILT_SYSTEM_PROMPT'),
        icmBridgeProvider: () => ({
          isAvailable: () => true,
          searchMemory: () => delayed('context', [{ content: 'relevant memory' }]),
        } as unknown as NonNullable<ReturnType<NonNullable<ExecutorDependencies['icmBridgeProvider']>>>),
      });
      (depsConcurrent.toolSelectionStrategy.selectToolsForQuery as jest.Mock)
        .mockImplementation(() => delayed('tools', {
          tools: [],
          selection: null,
          fromCache: false,
          query: 'implement latency fix',
          timestamp: new Date(),
        }));

      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'OLD_SYSTEM_PROMPT' }];
      const turn = collectChunks(
        new AgentExecutor(depsConcurrent, createMockConfig()).processUserMessageStream(
          'implement latency fix',
          [],
          messages,
          null
        )
      );

      const startDeadline = Date.now() + 1000;
      while (started.length < 3 && Date.now() < startDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(started).toEqual(expect.arrayContaining(['prompt', 'tools', 'context']));

      release.get('tools')?.();
      release.get('context')?.();
      release.get('prompt')?.();
      await turn;

      const providerMessages = (depsConcurrent.client.chatStream as jest.Mock).mock.calls[0]?.[0];
      expect(providerMessages[0].content).toBe('REBUILT_SYSTEM_PROMPT');
      expect(providerMessages.some((entry: CodeBuddyMessage) =>
        String(entry.content).includes('relevant memory'))).toBe(true);
    });

    it('records one end-to-end latency sample per public turn path', async () => {
      resetOptimizers();
      try {
        const sequentialDeps = createMockDeps();
        (sequentialDeps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValue({
          displayContent: 'hello',
          rawContent: 'hello',
          hasNewToolCalls: false,
          shouldEmitTokenCount: false,
        });
        await new AgentExecutor(sequentialDeps, createMockConfig()).processUserMessage(
          'hello', [], [], Date.now() - 50
        );
        const sequentialLatency = getLatencyOptimizer().getStats().byOperation.assistant_turn;
        expect(sequentialLatency?.count).toBe(1);
        expect(sequentialLatency?.avg).toBeGreaterThanOrEqual(50);
        expect(getStreamingOptimizer().getStats().meetingTarget).toBeGreaterThanOrEqual(0);

        resetOptimizers();
        const streamingDeps = createMockDeps();
        (streamingDeps.streamingHandler.accumulateChunk as jest.Mock).mockReturnValue({
          displayContent: 'hello',
          rawContent: 'hello',
          hasNewToolCalls: false,
          shouldEmitTokenCount: false,
        });
        await collectChunks(
          new AgentExecutor(streamingDeps, createMockConfig()).processUserMessageStream(
            'hello', [], [], null
          )
        );
        expect(getLatencyOptimizer().getStats().byOperation.assistant_turn?.count).toBe(1);
      } finally {
        resetOptimizers();
      }
    });
  });
});


describe('M-017 plan tool surface', () => {
  it.each([['sequential', 'permission'], ['streaming', 'permission'], ['sequential', 'operating'], ['streaming', 'operating']])('sends only read-only schemas on every %s round in %s plan mode', async (adapter, mode) => {
    const { getPermissionModeManager } = await import('../../../src/security/permission-modes.js');
    const manager = getPermissionModeManager();
    const previous = manager.getMode();
    const { getOperatingModeManager } = await import('../../../src/agent/operating-modes.js');
    const operating = getOperatingModeManager();
    const previousOperating = operating.getMode();
    if (mode === 'permission') manager.setMode('plan');
    else operating.setMode('plan');
    const d = createMockDeps();
    const tools = ['view_file', 'restore_context', 'create_file', 'apply_patch', 'bash', 'shell_exec', 'remember', 'code_exec'];
    (d.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockResolvedValue({
      tools: tools.map(name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } })),
    });
    setupLLMFlow(d, [
      { content: '', tool_calls: [makeToolCall('view_file', { path: 'fixture.md' }, 'call_plan_read')] },
      { content: 'plan completed' },
    ]);
    const executor = new AgentExecutor(d, createMockConfig());
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'inspect files and propose a plan' }];
    try {
      if (adapter === 'streaming') {
        await collectChunks(executor.processUserMessageStream('inspect files and propose a plan', [], messages, null, Date.now()));
      } else {
        await executor.processUserMessage('inspect files and propose a plan', [], messages, Date.now());
      }
      const calls = (d.client.chatStream as jest.Mock).mock.calls;
      expect(calls.length).toBe(2);
      for (const call of calls) {
        expect(call[1].map((tool: { function: { name: string } }) => tool.function.name)).toEqual(['view_file', 'restore_context']);
      }
      expect((d.toolHandler.executeTool as jest.Mock).mock.calls.map(call => call[0].function.name)).toEqual(['view_file']);
    } finally {
      manager.setMode(previous);
      operating.setMode(previousOperating);
    }
  });
});

describe('reprise B3 — /plan et retour au code', () => {
  it.each([['sequential', 'surface'], ['streaming', 'surface'], ['sequential', 'cache'], ['streaming', 'cache']])('préserve les interactions puis restaure le cache complet (%s, %s)', async (adapter, check) => {
    const { handleChangeMode } = await import('../../../src/commands/handlers/missing-handlers.js');
    const { getOperatingModeManager } = await import('../../../src/agent/operating-modes.js');
    const { getPermissionModeManager } = await import('../../../src/security/permission-modes.js');
    const operating = getOperatingModeManager();
    const permissions = getPermissionModeManager();
    const previous = operating.getMode();
    const previousPermission = permissions.getMode();
    const names = ['view_file', 'restore_context', 'mixture_of_agents', 'ask_human', 'exit_plan_mode', 'submit_plan', 'plan', 'todo_update', 'create_file', 'apply_patch', 'bash', 'code_exec'];
    let cached = names.map(name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }));
    const d = createMockDeps();
    (d.toolSelectionStrategy.selectToolsForQuery as jest.Mock).mockImplementation(async () => ({ tools: cached }));
    (d.toolSelectionStrategy.cacheTools as jest.Mock).mockImplementation(tools => { cached = tools; });
    setupLLMFlow(d, [{ content: 'plan proposé' }, { content: 'mode code' }]);
    const executor = new AgentExecutor(d, createMockConfig());
    const query = 'inspect files and propose a plan';
    const run = async () => {
      const messages: CodeBuddyMessage[] = [{ role: 'user', content: query }];
      if (adapter === 'streaming') await collectChunks(executor.processUserMessageStream(query, [], messages, null, Date.now()));
      else await executor.processUserMessage(query, [], messages, Date.now());
    };
    try {
      permissions.setMode('default');
      await handleChangeMode(['plan']); // Le même gestionnaire que la commande /plan.
      expect(permissions.getMode()).toBe('default');
      await run();
      const offered = (d.client.chatStream as jest.Mock).mock.calls[0][1].map(tool => tool.function.name);
      if (check === 'cache') expect(cached.map(tool => tool.function.name)).toEqual(names);
      expect(offered).toEqual(names.slice(0, 6));
      await handleChangeMode(['code']);
      await run();
      const codeOffered = (d.client.chatStream as jest.Mock).mock.calls[1][1].map(tool => tool.function.name);
      expect(codeOffered).toEqual(names);
      expect(d.toolHandler.executeTool).not.toHaveBeenCalled();
    } finally {
      operating.setMode(previous);
      permissions.setMode(previousPermission);
    }
  });
});

it.each(['sequential', 'streaming'])('passes the voice origin to weather execution in %s turns', async (adapter) => {
  const deps = createMockDeps();
  setupLLMFlow(deps, [
    { content: '', tool_calls: [makeToolCall('weather', { location: 'Épinay' })] },
    { content: 'Il fait 7 degrés.' },
  ]);
  const executor = new AgentExecutor(deps, createMockConfig());
  if (adapter === 'streaming') {
    await collectChunks(executor.processUserMessageStream('la météo ?', [], [], null, Date.now(), undefined, false, 'voice'));
  } else {
    await executor.processUserMessage('la météo ?', [], [], Date.now(), undefined, false, 'voice');
  }
  expect(deps.toolHandler.executeTool).toHaveBeenCalledWith(
    expect.objectContaining({ function: expect.objectContaining({ name: 'weather' }) }),
    expect.objectContaining({ surface: 'voice' }),
  );
});
