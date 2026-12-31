import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentExecutor,
  type ExecutorConfig,
  type ExecutorDependencies,
} from '../../../src/agent/execution/agent-executor.js';
import type { CodeBuddyClient, CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import type { ToolHandler } from '../../../src/agent/tool-handler.js';
import type { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import type { StreamingHandler } from '../../../src/agent/streaming/index.js';
import type { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';
import type { TokenCounter } from '../../../src/utils/token-counter.js';
import type { ChatEntry } from '../../../src/agent/types.js';

// Fictitious position (Lyon), already rounded as the WS layer formats it.
const LOCATION_BLOCK = [
  '<location_context ephemeral="true">',
  'lat: 45.758',
  'lon: 4.832',
  'accuracy_m: 25',
  'age_min: 1',
  'mode: live',
  '</location_context>',
].join('\n');

function makeExecutor(clientOverrides: Record<string, unknown> = {}) {
  const chatStream = vi.fn(async function* () {
    yield { choices: [{ delta: { content: 'Tu es près de Bellecour.' } }] };
  });
  const dependencies: ExecutorDependencies = {
    client: {
      chatStream,
      getCurrentModel: () => 'qwen3:4b-instruct',
      getProviderName: () => 'Local',
      isSubscriptionAuth: () => false,
      ...clientOverrides,
    } as unknown as CodeBuddyClient,
    toolHandler: {
      getWorkingDirectory: () => process.cwd(),
      getRunId: () => undefined,
      setRunId: () => undefined,
    } as unknown as ToolHandler,
    toolSelectionStrategy: {
      selectToolsForQuery: async () => ({
        tools: [],
        selection: null,
        fromCache: false,
        query: 'q',
        timestamp: new Date(),
      }),
      cacheTools: () => undefined,
      shouldUseSearchFor: () => false,
    } as unknown as ToolSelectionStrategy,
    streamingHandler: {
      reset: () => undefined,
      accumulateChunk: () => ({
        displayContent: 'Tu es près de Bellecour.',
        rawContent: 'Tu es près de Bellecour.',
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      }),
      flushDisplayContent: () => '',
      extractToolCalls: () => ({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: () => ({ content: 'Tu es près de Bellecour.', tool_calls: undefined }),
      getTokenCount: () => 1,
      hasYieldedToolCalls: () => false,
    } as unknown as StreamingHandler,
    contextManager: {
      shouldAutoCompact: () => false,
      getStats: () => ({ isNearLimit: false }),
      shouldWarn: () => ({ warn: false }),
    } as unknown as ContextManagerV2,
    tokenCounter: {
      countTokens: () => 1,
      countMessageTokens: () => 2,
    } as unknown as TokenCounter,
  };
  const config: ExecutorConfig = {
    maxToolRounds: 1,
    isGrokModel: () => false,
    recordSessionCost: () => undefined,
    isSessionCostLimitReached: () => false,
    estimateSessionCostLimitReached: () => false,
    getSessionCost: () => 0,
    getSessionCostLimit: () => 10,
  };
  return { executor: new AgentExecutor(dependencies, config), chatStream };
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
    // consume
  }
}

function providerMessages(chatStream: ReturnType<typeof vi.fn>, call: number): CodeBuddyMessage[] {
  return chatStream.mock.calls[call]?.[0] as CodeBuddyMessage[];
}

describe('AgentExecutor location context', () => {
  it('sends <location_context> to the provider for this turn only, never into history', async () => {
    const { executor, chatStream } = makeExecutor();
    const history: ChatEntry[] = [];
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'base prompt' }];

    await drain(executor.processUserMessageStream(
      'où suis-je ?',
      history,
      messages,
      null,
      Date.now(),
      undefined,
      false,
      'websocket',
      undefined,
      LOCATION_BLOCK,
    ));

    const firstRequest = providerMessages(chatStream, 0);
    const injected = firstRequest.filter(
      (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('<location_context'),
    );
    expect(injected).toHaveLength(1);
    expect(injected[0]?.content).toBe(LOCATION_BLOCK);

    const persisted = JSON.stringify({ history, messages });
    expect(persisted).not.toContain('location_context');
    expect(persisted).not.toContain('45.758');

    // Next turn without a shared position: nothing left over.
    await drain(executor.processUserMessageStream(
      'et maintenant ?',
      history,
      messages,
      null,
      Date.now(),
      undefined,
      false,
      'websocket',
    ));
    expect(JSON.stringify(providerMessages(chatStream, 1))).not.toContain('location_context');
  });

  // With stable chronology (OpenAI-compatible opt-in, or native Anthropic with
  // mid-conversation system messages) the executor persists the context blocks
  // it sends into `messages`. The position block must stay out of that slice.
  describe('stable chronology (blocks persisted into messages)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const cases: Array<{
      name: string;
      model: string;
      client: Record<string, unknown>;
      env?: Record<string, string>;
    }> = [
      {
        name: 'OpenAI-compatible with CODEBUDDY_OPENAI_STABLE_CONTEXT=true',
        model: 'qwen3:4b-instruct',
        client: { isOpenAICompatible: () => true },
        env: { CODEBUDDY_OPENAI_STABLE_CONTEXT: 'true' },
      },
      {
        name: 'native Anthropic with mid-conversation system messages',
        model: 'claude-opus-5-5',
        client: { isAnthropicNative: () => true },
      },
    ];

    for (const c of cases) {
      it(`keeps <location_context> out of messages, ${c.name}`, async () => {
        for (const [k, v] of Object.entries(c.env ?? {})) vi.stubEnv(k, v);
        const { executor, chatStream } = makeExecutor({
          getCurrentModel: () => c.model,
          ...c.client,
        });
        const history: ChatEntry[] = [];
        const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'base prompt' }];

        await drain(executor.processUserMessageStream(
          'où suis-je ?', history, messages, null, Date.now(),
          undefined, false, 'websocket', undefined, LOCATION_BLOCK,
        ));

        // The request of this turn carries the position, exactly once.
        const sent = providerMessages(chatStream, 0).filter(
          (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('<location_context'),
        );
        expect(sent).toHaveLength(1);
        expect(sent[0]?.content).toBe(LOCATION_BLOCK);

        // Nothing of it persisted.
        const persisted = JSON.stringify({ history, messages });
        expect(persisted).not.toContain('location_context');
        expect(persisted).not.toContain('45.758');

        // Next turn, nothing shared (e.g. after bmp.location.stop): no trace.
        await drain(executor.processUserMessageStream(
          'et maintenant ?', history, messages, null, Date.now(),
          undefined, false, 'websocket',
        ));
        expect(JSON.stringify(providerMessages(chatStream, 1))).not.toContain('location_context');
        expect(JSON.stringify(providerMessages(chatStream, 1))).not.toContain('45.758');
      });
    }
  });
});
