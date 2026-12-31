import { afterEach, expect, it, vi } from 'vitest';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import { CodeBuddyClient, type CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import { StreamingHandler } from '../../../src/agent/streaming/streaming-handler.js';
import { getConfigManager } from '../../../src/config/toml-config.js';
import type { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import type { ToolHandler } from '../../../src/agent/tool-handler.js';
import type { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';
import type { TokenCounter } from '../../../src/utils/token-counter.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('resumes pause_turn without inventing user text and bills every iteration once', async () => {
  const manager = getConfigManager();
  vi.spyOn(manager, 'getConfig').mockReturnValue({ ...manager.getConfig(), advisor: { native_enabled: true, conversation_max_uses: 1 } });
  const requests: Record<string, unknown>[] = [];
  const model = 'claude-haiku-5-5';
  const pending = { type: 'server_tool_use', name: 'advisor', id: 'srv_1', input: {} };
  const result = { type: 'advisor_tool_result', tool_use_id: 'srv_1', content: { type: 'advisor_redacted_result', encrypted_content: 'unchanged' } };
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    requests.push(JSON.parse(String(init.body)));
    const first = requests.length === 1;
    const content = first ? [pending] : [result, { type: 'text', text: 'Terminé.' }];
    const usage = { input_tokens: 10, output_tokens: 5, iterations: [
      { type: 'message', input_tokens: 10, output_tokens: 5 },
      ...(!first ? [{ type: 'advisor_message', model: 'claude-sonnet-5-5', input_tokens: 100, output_tokens: 20 }] : []),
    ] };
    const events = [{ type: 'message_start', message: { id: `msg_${requests.length}`, model, role: 'assistant', type: 'message', content: [], usage } },
      ...content.map((block, index) => ({ type: 'content_block_start', index, content_block: block })),
      { type: 'message_delta', delta: { stop_reason: first ? 'pause_turn' : 'end_turn' }, usage }, { type: 'message_stop' }];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  }));
  const client = new CodeBuddyClient('test', model, 'https://api.anthropic.com', { enableFallbacks: false, enableCredentialPool: false });
  const deps: ExecutorDependencies = {
    client,
    toolHandler: { getWorkingDirectory: () => process.cwd(), getRunId: () => undefined, setRunId: () => undefined } as unknown as ToolHandler,
    toolSelectionStrategy: { selectToolsForQuery: async () => ({ tools: [], selection: null, fromCache: false, query: 'Bonjour', timestamp: new Date() }), cacheTools: () => undefined, shouldUseSearchFor: () => false } as unknown as ToolSelectionStrategy,
    streamingHandler: new StreamingHandler({ trackTokens: false }),
    contextManager: { shouldAutoCompact: () => false, getStats: () => ({ isNearLimit: false }), shouldWarn: () => ({ warn: false }) } as unknown as ContextManagerV2,
    tokenCounter: { countTokens: () => 1, countMessageTokens: () => 2 } as unknown as TokenCounter,
  };
  const recordSessionCost = vi.fn();
  const config: ExecutorConfig = { maxToolRounds: 1, isGrokModel: () => false, recordSessionCost, isSessionCostLimitReached: () => false, estimateSessionCostLimitReached: () => false, getSessionCost: () => 0, getSessionCostLimit: () => 10 };
  const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Bonjour' }];
  await new AgentExecutor(deps, config).processUserMessage('Bonjour', [], messages, Date.now(), undefined, false, 'test');
  expect(requests).toHaveLength(2);
  expect(requests[1]!.tools).toEqual(requests[0]!.tools);
  expect(messages.filter(m => m.role === 'user')).toHaveLength(1);
  expect(messages[1]?.anthropic_content).toEqual([pending]);
  expect(messages[2]?.anthropic_content).toEqual([result, { type: 'text', text: 'Terminé.' }]);
  expect(recordSessionCost).toHaveBeenCalledTimes(1);
  expect(recordSessionCost.mock.calls[0]![2].costParts).toHaveLength(3);
  deps.streamingHandler.dispose();
});
