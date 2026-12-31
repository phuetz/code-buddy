import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/memory/decision-memory.js', () => ({
  getDecisionMemory: () => ({ getDecisionPromptEnhancement: () => '', extractDecisions: () => ({ decisions: [] }) }),
}));
type Call = { function: { arguments: string } };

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
    contextManager: {
      prepareMessages: vi.fn().mockImplementation((m: unknown[]) => m),
      prepareMessagesRaw: vi.fn().mockImplementation((m: unknown[]) => m),
      getContextEngine: vi.fn().mockReturnValue(null),
      shouldWarn: vi.fn().mockReturnValue({ warn: false }),
    } as never,
    tokenCounter: {
      countTokens: vi.fn().mockReturnValue(10),
      countMessageTokens: vi.fn().mockReturnValue(100),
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


describe('mémoire de précompaction dans le dossier du tour', () => {
  it.each(['streaming', 'séquentiel'])('écrit dans la session et laisse le dossier de lancement intact (%s)', async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'memoire-tour-'));
    const launch = join(root, 'lancement');
    const session = join(root, 'session');
    mkdirSync(launch); mkdirSync(session);
    // Pas de chdir global : les deux chemins sont distincts même dans un worker Vitest.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(launch);
    try {
      const deps = createDeps({});
      vi.mocked(deps.toolHandler.getWorkingDirectory).mockReturnValue(session);
      vi.mocked(deps.contextManager.shouldWarn).mockReturnValueOnce({ warn: true, message: 'Contexte à compacter' });
      vi.mocked(deps.client.chat).mockResolvedValue({ choices: [{ message: { content: '- Préférence témoin : thème bleu.' } }] } as never);
      vi.mocked(deps.client.chatStream).mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Entendu.' } }] } as never;
      });
      vi.mocked(deps.streamingHandler.getAccumulatedMessage).mockReturnValue({ content: 'Entendu.' } as never);
      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Je préfère le bleu.' },
        { role: 'assistant', content: 'Compris.' },
        { role: 'user', content: 'Garde cette préférence.' },
        { role: 'assistant', content: 'Entendu.' },
      ];
      const executor = new AgentExecutor(deps, createConfig(1));
      if (mode === 'streaming') {
        for await (const event of executor.processUserMessageStream('Continue.', [], messages, null)) void event;
      } else {
        await executor.processUserMessage('Continue.', [], messages);
      }
      expect(deps.client.chat).toHaveBeenCalled();
      expect(existsSync(join(launch, 'MEMORY.md')), 'aucune mémoire dans le dossier de lancement').toBe(false);
      expect(readFileSync(join(session, 'MEMORY.md'), 'utf8')).toContain('- Préférence témoin : thème bleu.');
    } finally {
      cwd.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
