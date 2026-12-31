/**
 * Interactive `promptProfile === 'lite'` tool-core invariant for tool-capable
 * local models (`gemma4*`, `Qwen3.6-*-GGUF*`).
 *
 * When `isHeadlessLocalPromptCompact()` is false (interactive CLI / Cowork),
 * `AgentExecutor` must still preserve the compact coding core (`tool_search`,
 * `create_file`, `str_replace_editor`) alongside `view_file`, `bash`, `search`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentExecutor,
  type ExecutorConfig,
  type ExecutorDependencies,
} from '../../../src/agent/execution/agent-executor.js';
import { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import { HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE } from '../../../src/config/headless-local-prompt.js';
import { initializeToolRegistry } from '../../../src/codebuddy/tools.js';
import type { CodeBuddyMessage, CodeBuddyTool } from '../../../src/codebuddy/client.js';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function makeExecutorForModel(modelName: string) {
  const strategy = new ToolSelectionStrategy({ useRAG: false, enableCaching: false });
  const selectSpy = vi.spyOn(strategy, 'selectToolsForQuery');

  const chatStream = vi.fn().mockImplementation(async function* () {
    yield { choices: [{ delta: { content: 'ok' } }] };
  });

  const deps: ExecutorDependencies = {
    client: {
      chat: vi.fn(),
      chatStream,
      getCurrentModel: vi.fn().mockReturnValue(modelName),
      getProviderName: vi.fn().mockReturnValue('ollama'),
    } as never,
    toolHandler: {
      executeTool: vi.fn(),
      getWorkingDirectory: vi.fn().mockReturnValue(process.cwd()),
    } as never,
    toolSelectionStrategy: strategy,
    streamingHandler: {
      reset: vi.fn(),
      accumulateChunk: vi.fn().mockReturnValue({
        displayContent: '',
        rawContent: '',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      }),
      extractToolCalls: vi.fn().mockReturnValue({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: vi.fn().mockReturnValue({ content: 'ok', tool_calls: undefined }),
      getTokenCount: vi.fn().mockReturnValue(1),
      hasYieldedToolCalls: vi.fn().mockReturnValue(false),
    } as never,
    contextManager: {
      prepareMessages: vi.fn().mockImplementation((m: unknown[]) => m),
      prepareMessagesRaw: vi.fn().mockImplementation((m: unknown[]) => m),
      getContextEngine: vi.fn().mockReturnValue(null),
      shouldWarn: vi.fn().mockReturnValue({ warn: false }),
    } as never,
    tokenCounter: {
      countTokens: vi.fn().mockReturnValue(1),
      countMessageTokens: vi.fn().mockReturnValue(1),
      dispose: vi.fn(),
    } as never,
  };

  const config: ExecutorConfig = {
    maxToolRounds: 5,
    isGrokModel: vi.fn().mockReturnValue(false),
    recordSessionCost: vi.fn(),
    isSessionCostLimitReached: vi.fn().mockReturnValue(false),
    estimateSessionCostLimitReached: vi.fn().mockReturnValue(false),
    getSessionCost: vi.fn().mockReturnValue(0),
    getSessionCostLimit: vi.fn().mockReturnValue(10),
  };

  return { executor: new AgentExecutor(deps, config), selectSpy, chatStream };
}

describe('AgentExecutor interactive lite profile core tools', () => {
  const previousCompact = process.env.CODEBUDDY_PROMPT_COMPACT;

  beforeEach(() => {
    // Force interactive path (`isHeadlessLocalPromptCompact() === false`)
    process.env.CODEBUDDY_PROMPT_COMPACT = 'false';
    initializeToolRegistry();
  });

  afterEach(() => {
    if (previousCompact === undefined) delete process.env.CODEBUDDY_PROMPT_COMPACT;
    else process.env.CODEBUDDY_PROMPT_COMPACT = previousCompact;
    vi.restoreAllMocks();
  });

  it.each(['gemma4:12b', 'Qwen3.6-35B-A3B-MTP-GGUF'])(
    'includes tool_search, create_file, and str_replace_editor for %s in interactive mode',
    async (modelName) => {
      const { executor, selectSpy, chatStream } = makeExecutorForModel(modelName);
      const query = 'Corrige le calcul dans total.mjs sans passer par un heredoc bash';
      const messages: CodeBuddyMessage[] = [{ role: 'user', content: query }];

      for await (const _chunk of executor.processUserMessageStream(
        query,
        [],
        messages,
        null,
        Date.now(),
        undefined,
        false,
        'cli',
      )) {
        /* drain stream */
      }

      expect(selectSpy).toHaveBeenCalledTimes(1);
      const passedAlwaysInclude = selectSpy.mock.calls[0]?.[1]?.alwaysInclude ?? [];
      for (const coreTool of HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE) {
        expect(
          passedAlwaysInclude,
          `${modelName}: interactive lite alwaysInclude missing ${coreTool}`,
        ).toContain(coreTool);
      }

      const sentTools = (chatStream.mock.calls[0]?.[1] ?? []) as CodeBuddyTool[];
      const sentNames = sentTools.map((t) => t.function.name);
      expect(sentNames).toContain('tool_search');
      expect(sentNames).toContain('create_file');
      expect(sentNames).toContain('str_replace_editor');
      expect(sentNames).toContain('view_file');
      expect(sentNames).toContain('bash');
      expect(sentNames).toContain('search');
    },
  );
});
