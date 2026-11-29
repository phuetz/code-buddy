/**
 * Chasse aux bogues 2026-11-09 — zone agent-execution.
 *
 * Défaut allégué : le pré-contrôle de coût avant les outils
 * (`agent-executor.ts:2267`) n'estime que le prompt de la ronde courante,
 * alors que le coût réellement enregistré en fin de tour somme les entrées de
 * TOUTES les rondes (`totalInputTokensForCost`). `sessionCost` n'étant mis à
 * jour qu'en fin de tour, aucune barrière ne voit les rondes déjà facturées.
 *
 * Le modèle de coût ci-dessous reproduit la sémantique de production :
 * `estimateSessionCostLimitReached(i, o)` = `sessionCost + cost(i, o) >= limit`
 * (base-agent.ts:369 + codebuddy-agent.ts:2411) et `recordSessionCost` ajoute
 * `cost(i, o)` à `sessionCost` (codebuddy-agent.ts:2365).
 *
 * Fournisseur scripté local (aucun modèle, aucun réseau).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AgentExecutor,
  type ExecutorConfig,
  type ExecutorDependencies,
} from '../../src/agent/execution/agent-executor.js';
import type { StreamingChunk } from '../../src/agent/types.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };

const TOKENS_PER_MESSAGE = 1000;
const USD_PER_TOKEN = 0.0001; // 1 000 jetons = 0,10 $
const LIMIT_USD = 1;
const TOOL_ROUNDS = 4;

function createDeps(): ExecutorDependencies {
  return {
    client: {
      chat: vi.fn(),
      chatStream: vi.fn(),
      getCurrentModel: vi.fn().mockReturnValue('fixture-model'),
      getProviderName: vi.fn().mockReturnValue('fixture'),
    } as never,
    toolHandler: {
      executeTool: vi.fn().mockResolvedValue({ success: true, output: 'ok' }),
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
      getTokenCount: vi.fn().mockReturnValue(0),
      hasYieldedToolCalls: vi.fn().mockReturnValue(false),
    } as never,
    contextManager: {
      prepareMessages: vi.fn().mockImplementation((m: unknown[]) => m),
      prepareMessagesRaw: vi.fn().mockImplementation((m: unknown[]) => m),
      getContextEngine: vi.fn().mockReturnValue(null),
      shouldWarn: vi.fn().mockReturnValue({ warn: false }),
    } as never,
    tokenCounter: {
      countTokens: vi.fn().mockReturnValue(10),
      countMessageTokens: vi.fn().mockImplementation((batch: unknown[]) => batch.length * TOKENS_PER_MESSAGE),
      dispose: vi.fn(),
    } as never,
  };
}

/** Même sémantique que CodeBuddyAgent : sessionCost n'avance qu'à recordSessionCost. */
function createCostModel(): { config: ExecutorConfig; state: { sessionCost: number } } {
  const state = { sessionCost: 0 };
  const cost = (input: number, output: number): number => (input + output) * USD_PER_TOKEN;
  const config: ExecutorConfig = {
    maxToolRounds: 50,
    isGrokModel: vi.fn().mockReturnValue(false),
    recordSessionCost: vi.fn((input: number, output: number) => {
      const c = cost(input, output);
      state.sessionCost += c;
      return c;
    }),
    isSessionCostLimitReached: vi.fn(() => state.sessionCost >= LIMIT_USD),
    estimateSessionCostLimitReached: vi.fn(
      (input: number, output: number) => state.sessionCost + cost(input, output) >= LIMIT_USD,
    ),
    getSessionCost: vi.fn(() => state.sessionCost),
    getSessionCostLimit: vi.fn(() => LIMIT_USD),
  };
  return { config, state };
}

/** Rondes 1..TOOL_ROUNDS : un appel d'outil distinct ; ronde suivante : réponse finale. */
function scriptProvider(deps: ExecutorDependencies): { rounds: () => number } {
  let round = 0;
  let current: Call[] = [];
  const stream = deps.client.chatStream as unknown as ReturnType<typeof vi.fn>;
  const acc = deps.streamingHandler.getAccumulatedMessage as unknown as ReturnType<typeof vi.fn>;
  stream.mockImplementation(async function* () {
    round += 1;
    current = round <= TOOL_ROUNDS
      ? [{ id: `call_view_${round}`, type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: `src/f${round}.ts` }) } }]
      : [];
    yield { choices: [{ delta: { content: current.length ? '' : 'final answer' } }] };
  });
  acc.mockImplementation(() => ({ content: current.length ? '' : 'final answer', tool_calls: current.length ? current : undefined }));
  return { rounds: () => round };
}

describe('pré-contrôle de coût de session à l’intérieur d’un tour', () => {
  it('compte les rondes déjà facturées du tour et s’arrête avant les outils dès que le plafond est atteint', async () => {
    const deps = createDeps();
    const { config, state } = createCostModel();
    const executor = new AgentExecutor(deps, config);
    scriptProvider(deps);
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Inspecte les fichiers' },
    ];

    const chunks: StreamingChunk[] = [];
    for await (const chunk of executor.processUserMessageStream('Inspecte les fichiers', [], messages, null)) {
      chunks.push(chunk);
    }

    const estimateCalls = (config.estimateSessionCostLimitReached as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const recordCalls = (config.recordSessionCost as unknown as ReturnType<typeof vi.fn>).mock.calls;
    // Diagnostic lisible en cas d'échec.
    const diag = JSON.stringify({ estimateCalls, recordCalls, finalSessionCost: state.sessionCost });

    // Prompts mesurés par ronde : 2000, 4000, 7000, 9000 jetons ; cumul du tour
    // 2000, 6000, 13000 -> 0,20 $, 0,60 $, 1,30 $. La 3e ronde franchit le
    // plafond de 1 $ : ses outils ne doivent pas tourner.
    expect(deps.toolHandler.executeTool, diag).toHaveBeenCalledTimes(2);
    expect(
      chunks.some((c) => c.type === 'content' && c.content?.includes('Session cost limit reached')),
      diag,
    ).toBe(true);
  });
});
