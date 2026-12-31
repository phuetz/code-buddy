/**
 * Chasse aux bogues 2026-11-09 — zone agent-execution.
 *
 * QualityGateMiddleware (priorité 200) est enregistré dans le pipeline réel
 * (codebuddy-agent.ts) et documenté comme « Auto-delegate to
 * CodeGuardian/SecurityReview ». Ce test fait tourner la VRAIE boucle
 * AgentExecutor.processUserMessageStream avec un fournisseur scripté :
 * 6 rondes de str_replace_editor sur six fichiers, puis une réponse finale en
 * prose sans outil. Comportement attendu : la porte qualité s'exécute au moins
 * une fois (runGates appelé, getGateRunCount() >= 1).
 *
 * runGates est remplacé par un double qui ne délègue rien (aucun agent, aucun
 * réseau) ; seul le câblage boucle → middleware est mis à l'épreuve.
 */
import { describe, expect, it, vi } from 'vitest';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../src/agent/execution/agent-executor.js';
import { MiddlewarePipeline } from '../../src/agent/middleware/pipeline.js';
import { QualityGateMiddleware, type GateResult } from '../../src/agent/middleware/quality-gate-middleware.js';
import type { StreamingChunk } from '../../src/agent/types.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };

const FINAL_ANSWER =
  'I have finished implementing the feature across all six files and every edit has been applied.';

function toolCall(name: string, args: Record<string, unknown>, round: number): Call {
  return { id: `call_${name}_${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

function createDeps(): ExecutorDependencies {
  return {
    client: {
      chat: vi.fn(),
      chatStream: vi.fn(),
      getCurrentModel: vi.fn().mockReturnValue('fixture-model'),
      getProviderName: vi.fn().mockReturnValue('fixture'),
    } as never,
    toolHandler: {
      executeTool: vi.fn().mockResolvedValue({ success: true, output: 'Edited file.' }),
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
    contextManager: {
      prepareMessages: vi.fn().mockImplementation((m: unknown[]) => m),
      prepareMessagesRaw: vi.fn().mockImplementation((m: unknown[]) => m),
      getContextEngine: vi.fn().mockReturnValue(null),
      shouldWarn: vi.fn().mockReturnValue({ warn: false }),
    } as never,
    tokenCounter: {
      countTokens: vi.fn().mockReturnValue(10),
      countMessageTokens: vi.fn().mockReturnValue(10),
      dispose: vi.fn(),
    } as never,
  };
}

function createConfig(maxToolRounds = 50): ExecutorConfig {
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

/** Fournisseur scripté : `plan(round)` donne les appels d'outils de la ronde (vide = réponse finale). */
function scriptProvider(deps: ExecutorDependencies, plan: (round: number) => Call[]): { rounds: () => number } {
  let round = 0;
  const stream = deps.client.chatStream as unknown as ReturnType<typeof vi.fn>;
  const acc = deps.streamingHandler.getAccumulatedMessage as unknown as ReturnType<typeof vi.fn>;
  let current: Call[] = [];
  stream.mockImplementation(async function* () {
    round += 1;
    current = plan(round);
    yield { choices: [{ delta: { content: current.length ? '' : FINAL_ANSWER } }] };
  });
  acc.mockImplementation(() => ({
    content: current.length ? '' : FINAL_ANSWER,
    tool_calls: current.length ? current : undefined,
  }));
  return { rounds: () => round };
}

describe('QualityGateMiddleware dans la boucle réelle (chasse 9/11)', () => {
  it('après 6 rondes d’édition puis une réponse finale en prose, la porte qualité s’exécute', async () => {
    const runGates = vi
      .spyOn(QualityGateMiddleware.prototype as unknown as { runGates: () => Promise<GateResult[]> }, 'runGates')
      .mockResolvedValue([{ gateId: 'code-guardian', passed: true, findings: [], structured: true }]);
    const afterTurn = vi.spyOn(QualityGateMiddleware.prototype, 'afterTurn');
    // Sonde : pour chaque afterTurn, la ronde, la fin de l'historique et le verdict de détection.
    type Ctx = { toolRound: number; changedFiles?: string[]; history: Array<{ type: string; toolCalls?: unknown[] }> };
    const proto = QualityGateMiddleware.prototype as unknown as { detectImplementationComplete: (c: Ctx) => boolean };
    const originalDetect = proto.detectImplementationComplete;
    const probes: string[] = [];
    vi.spyOn(proto, 'detectImplementationComplete').mockImplementation(function (this: unknown, c: Ctx) {
      const verdict = originalDetect.call(this, c);
      const tail = c.history.slice(-4).map((e) => (e.type === 'assistant' ? `assistant(toolCalls=${e.toolCalls?.length ?? 0})` : e.type));
      probes.push(`r${c.toolRound} files=${c.changedFiles?.length ?? 0} tail=[${tail.join(',')}] -> ${verdict}`);
      return verdict;
    });

    const gate = new QualityGateMiddleware();
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    executor.setMiddlewarePipeline(new MiddlewarePipeline().use(gate));

    const provider = scriptProvider(deps, (round) =>
      round <= 6
        ? [toolCall('str_replace_editor', { command: 'str_replace', path: `src/f${round - 1}.ts`, old_str: 'a', new_str: 'b' }, round)]
        : [],
    );
    const messages: CodeBuddyMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Implement the feature in src/f0.ts … src/f5.ts' },
    ];

    const chunks: StreamingChunk[] = [];
    for await (const chunk of executor.processUserMessageStream(
      'Implement the feature in src/f0.ts … src/f5.ts', [], messages, null,
    )) {
      chunks.push(chunk);
    }

    // Le scénario s'est bien déroulé : 6 rondes d'outils + 1 réponse finale.
    expect(provider.rounds()).toBe(7);
    expect(afterTurn).toHaveBeenCalled();

    // Comportement documenté : au moins une porte qualité après >= 3 rondes avec fichiers modifiés.
    expect(
      runGates,
      `afterTurn appelé ${afterTurn.mock.calls.length} fois, runGates jamais ; détection : ${probes.join(' | ')}`,
    ).toHaveBeenCalled();
    expect(gate.getGateRunCount()).toBeGreaterThanOrEqual(1);
  });

  it('sans aucun fichier modifié, la bonne réponse reste la réponse finale', async () => {
    vi.restoreAllMocks();
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    const gate = new QualityGateMiddleware();
    executor.setMiddlewarePipeline(new MiddlewarePipeline().use(gate));
    const provider = scriptProvider(deps, (round) =>
      round <= 4 ? [toolCall('view_file', { path: `src/f${round}.ts` }, round)] : [],
    );
    const question = 'Où est défini le port ?';
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: question }];
    for await (const _chunk of executor.processUserMessageStream(question, [], messages, null)) { /* vidé */ }
    // Quatre lectures puis une réponse : pas de relance, pas de contrôle sur rien.
    expect(provider.rounds()).toBe(5);
    expect(gate.getGateRunCount()).toBe(0);
    expect(JSON.stringify(messages)).not.toContain('Quality Gate');
  });

  it('lire ne déclenche rien, quoi que disent les fichiers lus ou le tour d’avant', async () => {
    vi.restoreAllMocks();
    const read = (round: number) => [
      toolCall('view_file', { path: `src/f${round}.ts` }, round),
      toolCall('str_replace_editor', { command: 'view', path: `src/g${round}.ts` }, round),
    ];
    const deps = createDeps();
    (deps.toolHandler.executeTool as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (call: Call) => (
      call.function.arguments.includes('perdu')
        ? { success: false, error: 'old_str introuvable' }
        : { success: true, output: '// updated src/server.ts\n// file: src/port.ts' }));
    const executor = new AgentExecutor(deps, createConfig(50));
    const gate = new QualityGateMiddleware();
    executor.setMiddlewarePipeline(new MiddlewarePipeline().use(gate));
    // Une modification d'un tour précédent, puis une modification refusée dans celui-ci.
    const before = toolCall('create_file', { path: 'src/ancien.ts', content: 'x' }, 0);
    const history = [
      { type: 'user', content: 'Crée src/ancien.ts', timestamp: new Date() },
      { type: 'assistant', content: '', timestamp: new Date(), toolCalls: [before] },
      { type: 'tool_result', content: 'created src/ancien.ts', timestamp: new Date(), toolCall: before, toolResult: { success: true, output: 'ok' } },
      { type: 'user', content: 'Où est défini le port ?', timestamp: new Date() },
    ];
    const provider = scriptProvider(deps, (round) => {
      if (round > 4) return [];
      return round === 2 ? [toolCall('str_replace_editor', { command: 'str_replace', path: 'src/perdu.ts', old_str: 'a', new_str: 'b' }, round)] : read(round);
    });
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Où est défini le port ?' }];
    for await (const _chunk of executor.processUserMessageStream('Où est défini le port ?', history as never, messages, null)) { /* vidé */ }
    expect(provider.rounds()).toBe(5);
    expect(gate.getGateRunCount()).toBe(0);
  });
});
