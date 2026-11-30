/**
 * Chasse aux bugs 2026-11-09 — zone agent-execution.
 *
 * Dans runTurnLoop (src/agent/execution/agent-executor.ts), la boucle de flux
 * coupe au premier fragment dès que `messageQueue.hasSteeringMessage()` est vrai,
 * même si ce fragment ne porte aucun texte (delta OpenAI `{role, content:''}`).
 * Le contrôle D1 « Empty provider response » s'exécute ensuite AVANT la
 * consommation du steer : le tour échoue et l'orientation reste dans la file.
 *
 * Comportement correct : l'orientation est consommée, injectée comme message
 * utilisateur, et un second appel au fournisseur produit la réponse réorientée.
 *
 * - témoin : le premier fragment porte déjà du texte → steer consommé (doit passer) ;
 * - cas visé : le premier fragment est un delta de rôle vide → même attente.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentExecutor } from '../../src/agent/execution/agent-executor.js';
import type { ExecutorConfig, ExecutorDependencies } from '../../src/agent/execution/agent-executor.js';
import { StreamingHandler } from '../../src/agent/streaming/streaming-handler.js';
import { MessageQueue } from '../../src/agent/message-queue.js';
import type { ChatEntry, StreamingChunk } from '../../src/agent/types.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

type RawChunk = { choices: Array<{ delta: Record<string, unknown> }> };

function makeDeps(
  queue: MessageQueue,
  firstStreamChunks: RawChunk[],
): ExecutorDependencies {
  const chatStream = vi
    .fn()
    .mockImplementationOnce(async function* () {
      // L'utilisateur tape son orientation pendant que le modèle n'a encore
      // émis aucun jeton visible.
      queue.enqueue({ content: 'Réponds en anglais', source: 'cli', timestamp: new Date() });
      for (const chunk of firstStreamChunks) yield chunk;
    })
    .mockImplementationOnce(async function* () {
      yield { choices: [{ delta: { content: 'Redirected answer' } }] };
    });
  return {
    client: {
      chat: vi.fn(),
      chatStream,
      getCurrentModel: vi.fn().mockReturnValue('test-model'),
      getProviderName: vi.fn().mockReturnValue('test-provider'),
    } as unknown as ExecutorDependencies['client'],
    toolHandler: {
      executeTool: vi.fn().mockResolvedValue({ success: true, output: 'unused' }),
      getWorkingDirectory: vi.fn().mockReturnValue(process.cwd()),
    } as unknown as ExecutorDependencies['toolHandler'],
    toolSelectionStrategy: {
      selectToolsForQuery: vi.fn().mockResolvedValue({
        tools: [],
        selection: null,
        fromCache: false,
        query: '',
        timestamp: new Date(),
      }),
      cacheTools: vi.fn(),
      shouldUseSearchFor: vi.fn().mockReturnValue(false),
      clearCache: vi.fn(),
      setActiveSkill: vi.fn(),
      expandCachedTools: vi.fn().mockResolvedValue(1),
    } as unknown as ExecutorDependencies['toolSelectionStrategy'],
    // Vrai gestionnaire de flux, comme dans CodeBuddyAgent.
    streamingHandler: new StreamingHandler({
      model: 'test-model',
      trackTokens: false,
      sanitizeOutput: true,
      extractToolCalls: false,
    }),
    contextManager: {
      prepareMessages: vi.fn().mockImplementation((msgs: unknown[]) => msgs),
      prepareMessagesRaw: vi.fn().mockImplementation((msgs: unknown[]) => msgs),
      getContextEngine: vi.fn().mockReturnValue(null),
      shouldWarn: vi.fn().mockReturnValue({ warn: false }),
    } as unknown as ExecutorDependencies['contextManager'],
    tokenCounter: {
      countTokens: vi.fn().mockReturnValue(100),
      countMessageTokens: vi.fn().mockReturnValue(500),
      dispose: vi.fn(),
    } as unknown as ExecutorDependencies['tokenCounter'],
    // Vraie file, en mode steer (`/busy steer`).
    messageQueue: queue,
  };
}

function makeConfig(): ExecutorConfig {
  return {
    maxToolRounds: 50,
    isGrokModel: vi.fn().mockReturnValue(false),
    recordSessionCost: vi.fn(),
    isSessionCostLimitReached: vi.fn().mockReturnValue(false),
    estimateSessionCostLimitReached: vi.fn().mockReturnValue(false),
    getSessionCost: vi.fn().mockReturnValue(0),
    getSessionCostLimit: vi.fn().mockReturnValue(10),
  } as unknown as ExecutorConfig;
}

async function runTurn(firstStreamChunks: RawChunk[]) {
  const queue = new MessageQueue();
  queue.setMode('steer');
  queue.startProcessing();
  const deps = makeDeps(queue, firstStreamChunks);
  const history: ChatEntry[] = [];
  const messages: CodeBuddyMessage[] = [];
  const events: StreamingChunk[] = [];
  for await (const event of new AgentExecutor(deps, makeConfig()).processUserMessageStream(
    'Bonjour',
    history,
    messages,
    null,
  )) {
    events.push(event);
  }
  return { queue, deps, history, events };
}

function expectSteeredTurn(result: Awaited<ReturnType<typeof runTurn>>) {
  const errors = result.history
    .filter((entry) => typeof entry.content === 'string' && entry.content.startsWith('Sorry, I encountered an error'))
    .map((entry) => entry.content);
  expect(errors).toEqual([]);
  expect(result.events).toContainEqual({
    type: 'steer',
    steer: { content: 'Réponds en anglais', source: 'cli' },
  });
  expect(result.queue.hasSteeringMessage()).toBe(false);
  expect(result.deps.client.chatStream).toHaveBeenCalledTimes(2);
  const last = result.history[result.history.length - 1];
  expect([last?.type, last?.content]).toEqual(['assistant', 'Redirected answer']);
}

describe('steer reçu avant le premier jeton visible', () => {
  beforeEach(() => {
    // Budget de relance à vide par défaut (0), indépendant de l'environnement appelant.
    vi.stubEnv('CODEBUDDY_MAX_EMPTY_RETRIES', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('témoin : premier fragment déjà textuel → orientation consommée et réponse réorientée', async () => {
    const result = await runTurn([
      { choices: [{ delta: { content: 'Bonjour' } }] },
      { choices: [{ delta: { content: ' à vous' } }] },
    ]);
    expectSteeredTurn(result);
  });

  it('premier fragment = delta de rôle vide → orientation consommée, pas d’erreur « Empty provider response »', async () => {
    const result = await runTurn([
      { choices: [{ delta: { role: 'assistant', content: '' } }] },
      { choices: [{ delta: { content: 'Bonjour' } }] },
    ]);
    expectSteeredTurn(result);
  });
});
