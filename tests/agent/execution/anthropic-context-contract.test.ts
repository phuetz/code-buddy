import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import { CodeBuddyClient, type CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import { StreamingHandler } from '../../../src/agent/streaming/streaming-handler.js';
import type { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import type { ToolHandler } from '../../../src/agent/tool-handler.js';
import type { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';
import type { TokenCounter } from '../../../src/utils/token-counter.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Native Claude context through the real turn loop', () => {
  it('keeps refreshed native context ephemeral across resumed turns', async () => {
    const captured: Array<{ raw: string; body: { system: unknown[]; messages: unknown[] } }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const raw = String(init?.body);
      captured.push({ raw, body: JSON.parse(raw) });
      const events = [
        { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-5', role: 'assistant', type: 'message', content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Terminé.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }));
    let day = 16;
    const prompt = () => `IDENTITÉ STABLE\n- Current date: 2026-10-${day}\n<lessons_context>leçon ${day}</lessons_context>\n<context type="todo">tâche ${day}</context>\n<persistent_memory>mémoire ${day}</persistent_memory>\n<jit_context>JIT ${day}</jit_context>`;
    const c = new CodeBuddyClient('offline-placeholder', 'claude-sonnet-5-5', 'https://api.anthropic.com/v1', { enableFallbacks: false, enableCredentialPool: false });
    const deps: ExecutorDependencies = {
      client: c,
      rebuildSystemPromptForQuery: async () => prompt(),
      toolHandler: { getWorkingDirectory: () => process.cwd(), getRunId: () => undefined, setRunId: () => undefined } as unknown as ToolHandler,
      toolSelectionStrategy: { selectToolsForQuery: async () => ({ tools: [], selection: null, fromCache: false, query: 'Bonjour', timestamp: new Date() }), cacheTools: () => undefined, shouldUseSearchFor: () => false } as unknown as ToolSelectionStrategy,
      streamingHandler: new StreamingHandler({ trackTokens: false }),
      contextManager: { shouldAutoCompact: () => false, getStats: () => ({ isNearLimit: false }), shouldWarn: () => ({ warn: false }) } as unknown as ContextManagerV2,
      tokenCounter: { countTokens: () => 1, countMessageTokens: () => 2 } as unknown as TokenCounter,
    };
    const config: ExecutorConfig = { maxToolRounds: 1, isGrokModel: () => false, recordSessionCost: () => undefined, isSessionCostLimitReached: () => false, estimateSessionCostLimitReached: () => false, getSessionCost: () => 0, getSessionCostLimit: () => 10 };
    const executor = new AgentExecutor(deps, config);
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: prompt() }, { role: 'user', content: 'Bonjour' }];
    await executor.processUserMessage('Bonjour', [], messages, Date.now(), undefined, false, 'test');
    const previous = structuredClone(messages);
    day = 17;
    messages.push({ role: 'user', content: 'Merci' });
    await executor.processUserMessage('Merci', [], messages, Date.now(), undefined, false, 'test');
    const dir = process.env.ANTHROPIC_QA_ARTIFACTS;
    if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'step-3-executor.json'), JSON.stringify(captured, null, 2)); }
    expect(captured).toHaveLength(2);
    expect(JSON.stringify(captured[0]!.body.system[0])).not.toMatch(/2026|leçon|tâche|mémoire|JIT/);
    expect(messages.slice(0, previous.length)).toEqual(previous);
    expect(messages.filter(message => message.role === 'system')).toHaveLength(1);
    const serialized = JSON.stringify(captured[1]!.body);
    for (const kind of ['leçon', 'tâche', 'mémoire', 'JIT']) {
      expect(serialized).not.toContain(`${kind} 16`);
      expect(serialized).toContain(`${kind} 17`);
    }
    expect(JSON.stringify(messages)).not.toContain('JIT 17');
  });
});
