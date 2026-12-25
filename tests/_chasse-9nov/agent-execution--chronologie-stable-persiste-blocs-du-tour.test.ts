import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AgentExecutor,
  type ExecutorConfig,
  type ExecutorDependencies,
} from '../../src/agent/execution/agent-executor.js';
import type { CodeBuddyClient, CodeBuddyMessage } from '../../src/codebuddy/client.js';
import type { ToolHandler } from '../../src/agent/tool-handler.js';
import type { ToolSelectionStrategy } from '../../src/agent/execution/tool-selection-strategy.js';
import type { StreamingHandler } from '../../src/agent/streaming/index.js';
import type { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import type { TokenCounter } from '../../src/utils/token-counter.js';
import type { ChatEntry } from '../../src/agent/types.js';
import { removeTestDir } from '../helpers/tmp.js';

// Chasse aux bogues du 9/11 : sous chronologie stable, les blocs réservés au
// tour (octets d'un @fichier, contexte compagnon) ne doivent jamais entrer dans
// `messages`, et chaque ronde du tour doit les porter une seule fois — comme
// <location_context> depuis 450a3e920e.

const FILE_SENTINEL = 'OCTETS-FICHIER-SENTINELLE-9NOV';
const COMPANION_SENTINEL = 'CONTEXTE-COMPAGNON-TOUR-1';

type Round = { content: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> };

function makeExecutor(model: string, clientOverrides: Record<string, unknown>, cwd: string) {
  // Turn 1: one tool round then a final answer. Turn 2: a final answer.
  const rounds: Round[] = [
    { content: '', tool_calls: [{ id: 'call_view_1', type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: 'notes.txt' }) } }] },
    { content: 'Lu.' },
    { content: 'Rien de plus.' },
  ];
  let current: Round = { content: '' };
  const chatStream = vi.fn(async function* () {
    yield { choices: [{ delta: { content: current.content } }] };
  });
  const executeTool = vi.fn(async () => ({ success: true, output: 'contenu lu par outil' }));
  const dependencies: ExecutorDependencies = {
    client: {
      chatStream,
      getCurrentModel: () => model,
      getProviderName: () => 'test-provider',
      isSubscriptionAuth: () => false,
      ...clientOverrides,
    } as unknown as CodeBuddyClient,
    toolHandler: {
      executeTool,
      getWorkingDirectory: () => cwd,
      getRunId: () => undefined,
      setRunId: () => undefined,
    } as unknown as ToolHandler,
    toolSelectionStrategy: {
      selectToolsForQuery: async () => ({ tools: [], selection: null, fromCache: false, query: 'q', timestamp: new Date() }),
      cacheTools: () => undefined,
      shouldUseSearchFor: () => false,
    } as unknown as ToolSelectionStrategy,
    streamingHandler: {
      // reset() is called once per provider round: advance the scripted reply.
      reset: () => { current = rounds.shift() ?? { content: 'fin' }; },
      accumulateChunk: () => ({
        displayContent: current.content,
        rawContent: current.content,
        hasNewToolCalls: false,
        shouldEmitTokenCount: false,
      }),
      flushDisplayContent: () => '',
      extractToolCalls: () => ({ toolCalls: [], remainingContent: '' }),
      getAccumulatedMessage: () => ({ content: current.content, tool_calls: current.tool_calls }),
      getTokenCount: () => 1,
      hasYieldedToolCalls: () => false,
    } as unknown as StreamingHandler,
    contextManager: {
      shouldAutoCompact: () => false,
      getStats: () => ({ isNearLimit: false }),
      shouldWarn: () => ({ warn: false }),
    } as unknown as ContextManagerV2,
    tokenCounter: { countTokens: () => 1, countMessageTokens: () => 2 } as unknown as TokenCounter,
  };
  const config: ExecutorConfig = {
    maxToolRounds: 5,
    isGrokModel: () => false,
    recordSessionCost: () => undefined,
    isSessionCostLimitReached: () => false,
    estimateSessionCostLimitReached: () => false,
    getSessionCost: () => 0,
    getSessionCostLimit: () => 10,
  };
  return { executor: new AgentExecutor(dependencies, config), chatStream, executeTool };
}

function copies(list: CodeBuddyMessage[] | undefined, needle: string): number {
  return (list ?? []).filter((m) => typeof m.content === 'string' && m.content.includes(needle)).length;
}

async function observe(model: string, client: Record<string, unknown>) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'chasse-chrono-stable-'));
  try {
    await writeFile(path.join(cwd, 'notes.txt'), `${FILE_SENTINEL}\n`);
    const { executor, chatStream, executeTool } = makeExecutor(model, client, cwd);
    const history: ChatEntry[] = [];
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'base prompt' }];

    // The agent pushes the user turn before calling the executor.
    messages.push({ role: 'user', content: 'lis @notes.txt' });
    await executor.processUserMessage('lis @notes.txt', history, messages, Date.now(),
      COMPANION_SENTINEL, false, 'websocket');
    const afterTurn1 = structuredClone(messages);

    messages.push({ role: 'user', content: 'et ensuite ?' });
    await executor.processUserMessage('et ensuite ?', history, messages, Date.now(),
      undefined, false, 'websocket');

    const request = (call: number) => chatStream.mock.calls[call]?.[0] as CodeBuddyMessage[] | undefined;
    return {
      providerCalls: chatStream.mock.calls.length,
      toolExecuted: executeTool.mock.calls.length,
      round1: { file: copies(request(0), FILE_SENTINEL), companion: copies(request(0), COMPANION_SENTINEL) },
      round2: { file: copies(request(1), FILE_SENTINEL), companion: copies(request(1), COMPANION_SENTINEL) },
      persistedAfterTurn1: { file: copies(afterTurn1, FILE_SENTINEL), companion: copies(afterTurn1, COMPANION_SENTINEL) },
      turn2Request: { file: copies(request(2), FILE_SENTINEL), companion: copies(request(2), COMPANION_SENTINEL) },
    };
  } finally {
    removeTestDir(cwd);
  }
}

const EXPECTED = {
  providerCalls: 3,
  toolExecuted: 1,
  round1: { file: 1, companion: 1 },
  round2: { file: 1, companion: 1 },
  persistedAfterTurn1: { file: 0, companion: 0 },
  turn2Request: { file: 0, companion: 0 },
};

describe('chronologie stable : blocs réservés au tour', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('témoin non stable (qwen3:4b-instruct) : une copie par ronde, rien dans messages ni au tour 2', async () => {
    expect(await observe('qwen3:4b-instruct', {})).toEqual(EXPECTED);
  });

  it('Anthropic natif claude-opus-5-5 : mêmes garanties que le témoin', async () => {
    expect(await observe('claude-opus-5-5', { isAnthropicNative: () => true })).toEqual(EXPECTED);
  });
});
