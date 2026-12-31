import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { PromptBuilder } from '../../../src/services/prompt-builder.js';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import { CodeBuddyClient, type CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import { StreamingHandler } from '../../../src/agent/streaming/streaming-handler.js';
import type { ToolSelectionStrategy } from '../../../src/agent/execution/tool-selection-strategy.js';
import type { ToolHandler } from '../../../src/agent/tool-handler.js';
import type { ContextManagerV2 } from '../../../src/context/context-manager-v2.js';
import type { TokenCounter } from '../../../src/utils/token-counter.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('OpenAI compatible stable prefix through the real turn loop', () => {
  it.each([true, false])('keeps the wire prefix stable across runtime changes (prospective snapshots: %s)', async (snapshots) => {
    vi.stubEnv('CODEBUDDY_OPENAI_STABLE_CONTEXT', String(snapshots));
    const captured: Array<{ raw: string; body: { messages: CodeBuddyMessage[] } }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const raw = String(init?.body);
      captured.push({ raw, body: JSON.parse(raw) });
      const events = [
        { id: 'offline', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Terminé.' }, finish_reason: null }] },
        { id: 'offline', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }));
    const cwd = mkdtempSync(join(tmpdir(), 'prefix-contract-'));
    let day = 16;
    const builder = new PromptBuilder({ yoloMode: false, memoryEnabled: true, morphEditorEnabled: false, cwd },
      { cacheSystemPrompt: () => undefined } as never, undefined, { getIntroManager: () => ({ loadIntro: async () => ({ content: `INTRO_RUNTIME_${day}`, sources: [] }) }) } as never,
      { initialize: async () => undefined, getContextForPrompt: () => `<persistent_memory>mémoire ${day}</persistent_memory>` } as never);
    const prompt = () => builder.buildForQuery(day === 16
      ? 'Refactor the authentication module and implement robust validation across all files' : 'Thanks',
      undefined, 'gpt-4o', `CUSTOM_RUNTIME_${day}`);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-16T12:00:00Z'));
    const c = new CodeBuddyClient('offline-placeholder', 'gpt-4o', 'https://api.openai.com/v1', { enableFallbacks: false, enableCredentialPool: false });
    const deps: ExecutorDependencies = {
      client: c,
      rebuildSystemPromptForQuery: prompt,
      toolHandler: { getWorkingDirectory: () => process.cwd(), getRunId: () => undefined, setRunId: () => undefined } as unknown as ToolHandler,
      toolSelectionStrategy: { selectToolsForQuery: async () => ({ tools: [], selection: null, fromCache: false, query: 'Bonjour', timestamp: new Date() }), cacheTools: () => undefined, shouldUseSearchFor: () => false } as unknown as ToolSelectionStrategy,
      streamingHandler: new StreamingHandler({ trackTokens: false }),
      contextManager: { shouldAutoCompact: () => false, getStats: () => ({ isNearLimit: false }), shouldWarn: () => ({ warn: false }) } as unknown as ContextManagerV2,
      tokenCounter: { countTokens: () => 1, countMessageTokens: () => 2 } as unknown as TokenCounter,
    };
    const config: ExecutorConfig = { maxToolRounds: 1, isGrokModel: () => false, recordSessionCost: () => undefined, isSessionCostLimitReached: () => false, estimateSessionCostLimitReached: () => false, getSessionCost: () => 0, getSessionCostLimit: () => 10 };
    const executor = new AgentExecutor(deps, config);
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: await prompt() }, { role: 'user', content: 'Bonjour' }];
    await executor.processUserMessage('Bonjour', [], messages, Date.now(), undefined, false, 'test');
    const previous = structuredClone(messages);
    day = 17;
    vi.setSystemTime(new Date('2026-10-17T12:00:00Z'));
    messages.push({ role: 'user', content: 'Merci' });
    await executor.processUserMessage('Merci', [], messages, Date.now(), undefined, false, 'test');
    rmSync(cwd, { recursive: true, force: true });
    const boundary = JSON.stringify('<context type="runtime">').slice(1, -1);
    const prefixes = captured.map(capture => JSON.stringify(capture.body.messages[0]).split(boundary)[0]!);
    const commonBytes = (a: string, b: string) => {
      const left = Buffer.from(a), right = Buffer.from(b);
      let i = 0; while (i < Math.min(left.length, right.length) && left[i] === right[i]) i++;
      return i;
    };
    const proof = { prospectiveSnapshots: snapshots, requests: captured, prefixBytes: prefixes.map(p => Buffer.byteLength(p)),
      prefixSha256: prefixes.map(p => createHash('sha256').update(p).digest('hex')),
      identicalPrefixBytes: commonBytes(prefixes[0]!, prefixes[1]!),
      commonRequestBytes: commonBytes(captured[0]!.raw, captured[1]!.raw) };
    const dir = process.env.CACHE_QA_ARTIFACTS;
    if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `02-prefix-${snapshots ? '' : 'default-'}${process.env.QA_PHASE ?? 'green'}.json`), JSON.stringify(proof, null, 2)); }
    expect(captured).toHaveLength(2);
    expect(prefixes[1]).toBe(prefixes[0]);
    expect(prefixes[0]).toContain('<security_rules>');
    expect(prefixes[0]).toContain('<available_tools>');
    expect(prefixes[0]).not.toMatch(/2026-10-|mémoire 16|mémoire 17|CUSTOM_RUNTIME|INTRO_RUNTIME/);
    if (snapshots) {
      expect(captured[1]!.body.messages.slice(0, captured[0]!.body.messages.length)).toEqual(captured[0]!.body.messages);
      expect(messages.slice(0, previous.length)).toEqual(previous);
    } else {
      // The default keeps one current system snapshot; historical conversation
      // turns still remain intact. Full system snapshot chronology is opt-in.
      expect(messages.slice(1, previous.length)).toEqual(previous.slice(1));
    }
    const serialized = JSON.stringify(captured[1]!.body.messages);
    for (const value of ['2026-10-17', 'mémoire 17', 'CUSTOM_RUNTIME_17', 'INTRO_RUNTIME_17']) expect(serialized).toContain(value);
    if (snapshots) {
      for (const value of ['2026-10-16', 'mémoire 16', 'CUSTOM_RUNTIME_16', 'INTRO_RUNTIME_16']) expect(serialized).toContain(value);
      expect(serialized.indexOf('mémoire 16')).toBeLessThan(serialized.indexOf('Merci'));
      expect(serialized.indexOf('mémoire 17')).toBeGreaterThan(serialized.indexOf('Merci'));
    }
  });
});
