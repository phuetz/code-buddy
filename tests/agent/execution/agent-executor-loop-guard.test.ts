/**
 * P1 acceptance — the tool loop guard wired into runTurnLoop.
 *
 * Deterministic local fixture provider (no model, no network): each LLM round
 * returns one tool call; the tool handler returns the same result.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeTmpDir, removeTmpDir } from '../../helpers/tmp.js';
import { AgentExecutor, type ExecutorConfig, type ExecutorDependencies } from '../../../src/agent/execution/agent-executor.js';
import * as toolHooks from '../../../src/agent/execution/tool-hooks.js';
import { MessageQueue } from '../../../src/agent/message-queue.js';
import type { ChatEntry, StreamingChunk } from '../../../src/agent/types.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import { getGlobalEventBus } from '../../../src/events/event-bus.js';
import { wireDomainEventBridge } from '../../../src/sensory/domain-event-bridge.js';
import { getRuleTemplate } from '../../../src/sensory/rule-templates.js';
import { ruleMatches, wireSensoryRules } from '../../../src/sensory/sensory-rules-engine.js';
import baselineMessages from '../economizer/baseline-messages.json' with { type: 'json' };
import * as economizerAuxiliary from '../../../src/agent/economizer/auxiliary.js';
import { resetObservationVariator } from '../../../src/context/observation-variator.js';
import { LoopDetectionService } from '../../../src/agent/loop-detection-service.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };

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
      executeTool: vi.fn().mockResolvedValue({ success: true, output: 'export const answer = 42;' }),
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

/** Fixture provider: `plan(round)` returns the tool calls for that round (empty = final answer). */
function scriptProvider(deps: ExecutorDependencies, plan: (round: number) => Call[]): { rounds: () => number } {
  let round = 0;
  const stream = deps.client.chatStream as unknown as ReturnType<typeof vi.fn>;
  const acc = deps.streamingHandler.getAccumulatedMessage as unknown as ReturnType<typeof vi.fn>;
  let current: Call[] = [];
  stream.mockImplementation(async function* () {
    round += 1;
    current = plan(round);
    yield { choices: [{ delta: { content: current.length ? '' : 'final answer' } }] };
  });
  acc.mockImplementation(() => ({ content: current.length ? '' : 'final answer', tool_calls: current.length ? current : undefined }));
  return { rounds: () => round };
}

async function runStream(executor: AgentExecutor, messages: CodeBuddyMessage[]): Promise<StreamingChunk[]> {
  const chunks: StreamingChunk[] = [];
  for await (const chunk of executor.processUserMessageStream('Inspect src/a.ts', [], messages, null)) chunks.push(chunk);
  return chunks;
}

function guardMessages(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
  return messages.filter((m) => typeof m.content === 'string' && m.content.includes('<context type="loop-guard">'));
}

describe('AgentExecutor tool loop guard (P1)', () => {
  const bus = getGlobalEventBus();
  let loopEvents: Array<Record<string, unknown>>;
  let listenerId: string;

  beforeEach(() => {
    loopEvents = [];
    listenerId = bus.on('agent:loop_detected', (evt) => { loopEvents.push(evt as unknown as Record<string, unknown>); });
  });
  afterEach(() => {
    bus.off(listenerId);
  });

  it.each(['followup', 'collect'] as const)('keeps a refused tool paired with its answer before %s messages', async mode => {
    const refusal = 'USER_DATA_PROTECTED: fixture read-only';
    const hook = vi.spyOn(toolHooks, 'runPreToolUseHook').mockResolvedValueOnce({
      allowed: false,
      feedback: refusal,
    });
    onTestFinished(() => hook.mockRestore());
    const deps = createDeps();
    deps.messageQueue = new MessageQueue();
    deps.messageQueue.setMode(mode);
    deps.messageQueue.startProcessing();
    deps.messageQueue.enqueue({ content: 'Next question', source: 'user', timestamp: new Date() });
    const executor = new AgentExecutor(deps, createConfig());
    scriptProvider(deps, round => round === 1 ? [toolCall('edit_file', { path: 'fixture.txt' }, round)] : []);
    vi.mocked(deps.streamingHandler.accumulateChunk).mockImplementation((chunk) => ({
      displayContent: chunk.choices?.[0]?.delta?.content ?? '',
      rawContent: chunk.choices?.[0]?.delta?.content ?? '',
      hasNewToolCalls: false,
      shouldEmitTokenCount: false,
    }));
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Inspect src/a.ts' }];

    const history: ChatEntry[] = [];
    const chunks: StreamingChunk[] = [];
    for await (const event of executor.processUserMessageStream('Inspect src/a.ts', history, messages, null)) {
      chunks.push(event);
    }

    expect(deps.toolHandler.executeTool).not.toHaveBeenCalled();
    expect(messages.some(message => message.role === 'tool' && message.content === refusal)).toBe(true);
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'tool_result',
      toolCall: expect.objectContaining({ id: 'call_edit_file_1' }),
      toolResult: expect.objectContaining({ success: false, error: refusal }),
    }));
    const text = chunks.filter(chunk => chunk.type === 'content').map(chunk => chunk.content).join('');
    expect(text).toMatch(/final answer[\s\S]*A requested tool action was blocked[\s\S]*\[tokens:/);
    const finalAnswer = history.filter(entry => entry.type === 'assistant').at(-1);
    expect(finalAnswer?.content).toMatch(/^final answer\n\nA requested tool action was blocked/);
    expect(messages.at(-2)).toMatchObject({ role: 'assistant', content: finalAnswer?.content });
    expect(messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('Next question') });
    expect(history.at(-1)).toMatchObject({ type: 'user', content: messages.at(-1)?.content });
  });

  it('reports the repeated hook refusal stop only once', async () => {
    const hook = vi.spyOn(toolHooks, 'runPreToolUseHook').mockResolvedValue({ allowed: false, feedback: 'fixture denied' });
    onTestFinished(() => hook.mockRestore());
    const deps = createDeps();
    scriptProvider(deps, round => [toolCall('edit_file', { path: `fixture-${round}.txt` }, round)]);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Edit fixture files' }];
    const chunks = await runStream(new AgentExecutor(deps, createConfig()), messages);
    expect(messages.at(-1)?.content).toMatch(/^Stopped after repeated action refusals/);
    expect(chunks.filter(chunk => chunk.type === 'tool_result')).toHaveLength(3);
    expect(chunks.some(chunk => chunk.content?.includes('A requested tool action was blocked'))).toBe(false);
  });

  it('streaming: 5 identical view_file calls inject exactly one guard message and one event', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig());
    const provider = scriptProvider(deps, (round) => (round <= 5 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []));
    const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Inspect src/a.ts' }];

    const chunks = await runStream(executor, messages);

    expect(guardMessages(messages)).toHaveLength(1);
    expect(loopEvents).toHaveLength(1);
    expect(loopEvents[0]).toMatchObject({ loopType: 'repeated_call', count: 5 });
    expect(chunks.some((c) => c.type === 'run_event')).toBe(false);
    // The warning does not end the task: the model gets a 6th round and answers.
    expect(provider.rounds()).toBe(6);
    expect(chunks.filter((c) => c.type === 'content' && c.content?.includes('Loop guard:'))).toHaveLength(1);
  });

  it('streaming: recidivism (8 identical calls) stops before maxToolRounds with a distinct run event', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    const provider = scriptProvider(deps, (round) => [toolCall('view_file', { path: 'src/a.ts' }, round)]);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Inspect src/a.ts' }];

    const chunks = await runStream(executor, messages);

    expect(provider.rounds()).toBe(8);
    expect((deps.toolHandler.executeTool as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(8);
    const runEvent = chunks.find((c) => c.type === 'run_event');
    expect(runEvent?.runEvent).toMatchObject({ eventType: 'loop_guard_stopped', data: { action: 'stop', loopType: 'repeated_call' } });
    const text = chunks.filter((c) => c.type === 'content').map((c) => c.content).join('');
    expect(text).toContain('Stopped by the loop guard');
    expect(text).not.toContain('Maximum tool execution rounds reached');
    expect(loopEvents.map((e) => e.detail)).toHaveLength(2);
    expect(chunks.at(-1)?.type).toBe('done');
  });

  it('sequential processUserMessage shares the same guard (same runTurnLoop)', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    const provider = scriptProvider(deps, (round) => [toolCall('view_file', { path: 'src/a.ts' }, round)]);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Inspect src/a.ts' }];

    const entries = await executor.processUserMessage('Inspect src/a.ts', [], messages);

    expect(provider.rounds()).toBe(8);
    expect(guardMessages(messages)).toHaveLength(1);
    expect(entries.some((e) => e.type === 'assistant' && e.content.includes('Stopped by the loop guard'))).toBe(true);
  });

  it('YOLO round budget (400) does not disable the guard', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(400));
    const provider = scriptProvider(deps, (round) => [toolCall('view_file', { path: 'src/a.ts' }, round)]);
    const chunks = await runStream(executor, [{ role: 'user', content: 'Inspect src/a.ts' }]);
    expect(provider.rounds()).toBe(8);
    expect(chunks.some((c) => c.type === 'run_event' && c.runEvent?.eventType === 'loop_guard_stopped')).toBe(true);
  });

  it('stops after three action refusals even when tool arguments keep changing', async () => {
    const deps = createDeps();
    vi.mocked(deps.toolHandler.executeTool).mockResolvedValue({ success: false, error: 'refused', actionDecision: {
      outcome: 'deny', source: 'confirmation', scope: 'fixture', reason: 'refused',
    } });
    const executor = new AgentExecutor(deps, createConfig(400));
    const provider = scriptProvider(deps, round => [toolCall('view_file', { path: `attempt-${round}` }, round)]);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'retry refused actions' }];
    const chunks = await runStream(executor, messages);
    expect(provider.rounds()).toBe(3);
    expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(3);
    expect(chunks.some(c => c.runEvent?.eventType === 'action_refusals_stopped')).toBe(true);
    expect(chunks.at(-1)?.type).toBe('done');
    const calls = messages.filter(m => m.role === 'assistant' && 'tool_calls' in m).flatMap(m => (m as { tool_calls: Call[] }).tool_calls);
    const results = messages.filter(m => m.role === 'tool');
    expect(results).toHaveLength(calls.length);
  });

  it('repeat-safe polling tools called 10 times never trigger', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    scriptProvider(deps, (round) => (round <= 10 ? [toolCall('process', { action: 'list' }, round)] : []));
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'wait for the job' }];
    const chunks = await runStream(executor, messages);
    expect(guardMessages(messages)).toHaveLength(0);
    expect(loopEvents).toHaveLength(0);
    expect(chunks.some((c) => c.type === 'run_event')).toBe(false);
  });

  it('detects an A→B cycle repeated five times', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    scriptProvider(deps, (round) => (round <= 10
      ? [round % 2 ? toolCall('view_file', { path: 'a' }, round) : toolCall('search', { query: 'a' }, round)]
      : []));
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'loop' }];
    await runStream(executor, messages);
    expect(guardMessages(messages)).toHaveLength(1);
    expect(loopEvents[0]).toMatchObject({ loopType: 'repeated_cycle' });
  });

  it('does not execute the tail of a serial batch after the loop stop, while pairing every call', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig());
    scriptProvider(deps, () => Array.from({ length: 20 }, (_, i) => toolCall('view_file', { path: 'a' }, i)));
    const chunks = await runStream(executor, [{ role: 'user', content: 'loop batch' }]);
    expect(deps.toolHandler.executeTool).toHaveBeenCalledTimes(8);
    expect(chunks.filter(c => c.type === 'tool_result')).toHaveLength(20);
    expect(chunks.some(c => c.runEvent?.eventType === 'loop_guard_stopped')).toBe(true);
    expect(loopEvents.some(event => event.count === 5)).toBe(true);
  });

  it('a new task starts with fresh counters', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    scriptProvider(deps, (round) => (round <= 4 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []));
    const first: CodeBuddyMessage[] = [{ role: 'user', content: 'turn 1' }];
    await runStream(executor, first);
    // Second task: 4 more identical calls — would be 8 in total if counters leaked.
    scriptProvider(deps, (round) => (round <= 4 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []));
    const second: CodeBuddyMessage[] = [{ role: 'user', content: 'turn 2' }];
    await runStream(executor, second);
    expect(guardMessages(first)).toHaveLength(0);
    expect(guardMessages(second)).toHaveLength(0);
    expect(loopEvents).toHaveLength(0);
  });

  it('the agent-loop-alert rule template matches the percept produced by the domain bridge', async () => {
    const unwire = wireDomainEventBridge();
    const percepts: Array<{ modality?: string; kind?: string; payload?: unknown }> = [];
    const perceptId = bus.on('sensory:perception', (evt) => {
      const meta = (evt as unknown as { metadata?: { modality?: string; kind?: string; payload?: unknown } }).metadata;
      if (meta) percepts.push(meta);
    });
    try {
      const deps = createDeps();
      const executor = new AgentExecutor(deps, createConfig());
      scriptProvider(deps, (round) => (round <= 5 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []));
      await runStream(executor, [{ role: 'user', content: 'Inspect src/a.ts' }]);
      const template = getRuleTemplate('agent-loop-alert');
      expect(template).toBeDefined();
      const rule = template!.build();
      const matching = percepts.filter((p) => ruleMatches(rule, p, new Date('2026-09-15T12:00:00')));
      expect(matching).toHaveLength(1);
      expect(matching[0]?.payload).toMatchObject({ loopType: 'repeated_call', count: 5 });
    } finally {
      bus.off(perceptId);
      unwire();
    }
  });

  it.each(['streaming', 'sequential'] as const)('%s: agent:loop_detected → percept → agent-loop-alert rule fires its alert action', async (mode) => {
    const unwire = wireDomainEventBridge();
    const executed: Array<{ action: unknown; ctx: { modality?: string; kind?: string; payload?: Record<string, unknown> } }> = [];
    const unwireRules = wireSensoryRules({
      rules: [getRuleTemplate('agent-loop-alert')!.build()],
      execute: async (action, ctx) => { executed.push({ action, ctx }); return { ok: true }; },
    });
    try {
      const deps = createDeps();
      const executor = new AgentExecutor(deps, createConfig());
      scriptProvider(deps, (round) => [toolCall('view_file', { path: 'src/a.ts' }, round)]);
      const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Inspect src/a.ts' }];
      if (mode === 'streaming') await runStream(executor, messages);
      else await executor.processUserMessage('Inspect src/a.ts', [], messages);
      await new Promise((r) => setTimeout(r, 10));
      // warn + stop emit two events; the rule cooldown (5 min) lets exactly one alert through.
      expect(loopEvents).toHaveLength(2);
      expect(executed).toHaveLength(1);
      expect(executed[0]!.action).toMatchObject({ type: 'alert' });
      expect(executed[0]!.ctx).toMatchObject({ modality: 'agent', kind: 'loop_detected', payload: { loopType: 'repeated_call', count: 5 } });
    } finally {
      unwireRules();
      unwire();
    }
  });

  it('design choice: a changing polling output is progress for the guard, a loop for the older args-only LoopDetectionService', async () => {
    const deps = createDeps();
    let n = 0;
    (deps.toolHandler.executeTool as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ success: true, output: `progress ${++n}%` }));
    const executor = new AgentExecutor(deps, createConfig(50));
    scriptProvider(deps, (round) => (round <= 10 ? [toolCall('view_file', { path: 'build.log' }, round)] : []));
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'watch the build log' }];
    await runStream(executor, messages);
    expect(guardMessages(messages)).toHaveLength(0);
    expect(loopEvents).toHaveLength(0);

    const legacy = new LoopDetectionService(false);
    const verdicts = Array.from({ length: 10 }, () => legacy.checkToolCallLoop({ name: 'view_file', args: { path: 'build.log' } }).isLoop);
    expect(verdicts.includes(true)).toBe(true);
  });
});

describe('first-use restore_context tip (P4)', () => {
  let hintsDir: string;
  // Recovery observations are keyed by tool call id: fresh ids avoid restoring another test's output.
  const uniqueCall = (name: string, args: Record<string, unknown>): Call => ({ id: `call_hint_${Math.random().toString(36).slice(2)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  beforeEach(() => {
    hintsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-hints-'));
    vi.stubEnv('CODEBUDDY_HINTS_DIR', hintsDir);
    vi.stubEnv('CODEBUDDY_LM_RESIZER', 'false');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(hintsDir, { recursive: true, force: true });
  });

  it('a shortened tool output shows the tip once per profile, on streaming and sequential runs', async () => {
    const deps = createDeps();
    (deps.toolHandler.executeTool as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ success: true, output: Array.from({ length: 4000 }, (_, i) => `build step ${i}: compiled module_${i * 7919 % 10007}.ts`).join('\n') });
    const executor = new AgentExecutor(deps, createConfig(50));
    scriptProvider(deps, (round) => (round === 1 ? [uniqueCall('view_file', { path: 'build.log' })] : []));
    const chunks = await runStream(executor, [{ role: 'user', content: 'read the build log' }]);
    const tips = chunks.filter((c) => c.type === 'content' && c.content?.includes('restore_context'));
    expect(tips).toHaveLength(1);
    expect(fs.existsSync(path.join(hintsDir, 'restore_context'))).toBe(true);

    scriptProvider(deps, (round) => (round === 1 ? [uniqueCall('view_file', { path: 'build.log' })] : []));
    const again = await runStream(executor, [{ role: 'user', content: 'read it again' }]);
    expect(again.filter((c) => c.type === 'content' && c.content?.includes('Tip: long tool outputs'))).toHaveLength(0);

    scriptProvider(deps, (round) => (round === 1 ? [uniqueCall('view_file', { path: 'build.log' })] : []));
    const entries = await executor.processUserMessage('sequential read', [], [{ role: 'user', content: 'sequential read' }]);
    expect(JSON.stringify(entries)).not.toContain('Tip: long tool outputs');
  });

  it('a short tool output never marks the hint', async () => {
    const deps = createDeps();
    const executor = new AgentExecutor(deps, createConfig(50));
    scriptProvider(deps, (round) => (round === 1 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []));
    await runStream(executor, [{ role: 'user', content: 'read' }]);
    expect(fs.readdirSync(hintsDir)).toEqual([]);
  });
});

describe('compact tool discovery reaches the next provider request', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['stream', 'sequential'])('%s preserves promoted tools and resets promotion at the next user turn', async (mode) => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_PROMPT_COMPACT', 'true');
    const deps = createDeps();
    const names = ['view_file', 'bash', 'search', 'tool_search', 'str_replace_editor', 'restore_context',
      'create_file', 'find_files', 'write_file', 'patch', 'multi_edit', 'image_edit'];
    const tools = names.map(name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } }));
    vi.mocked(deps.toolSelectionStrategy.selectToolsForQuery).mockResolvedValue({
      tools, selection: null, fromCache: false, query: '', timestamp: new Date(),
    } as never);
    vi.mocked(deps.toolHandler.executeTool).mockResolvedValue({
      success: true, output: 'Tools loaded', data: { names: ['write_file', 'patch', 'multi_edit', 'image_edit'] },
    });
    scriptProvider(deps, round => round === 1 ? [toolCall('tool_search', { query: 'edit' }, round)] : []);
    const executor = new AgentExecutor(deps, createConfig());
    if (mode === 'stream') await runStream(executor, []);
    else await executor.processUserMessage('Edit the file', [], []);
    const requests = vi.mocked(deps.client.chatStream).mock.calls;
    expect(requests[0]?.[1]?.map(t => t.function.name)).not.toContain('image_edit');
    for (const name of ['write_file', 'patch', 'multi_edit', 'image_edit']) {
      expect(requests[1]?.[1]?.map(t => t.function.name)).toContain(name);
    }
    await executor.processUserMessage('A new task', [], []);
    expect(requests[2]?.[1]?.map(t => t.function.name)).not.toContain('image_edit');
  });
});

describe('local prompt evaluation stream events', () => {
  it.each([true, false])('emits a UI wait phase on every local provider round (local=%s)', async local => {
    const deps = createDeps();
    deps.client.isEffectiveTargetLocal = vi.fn().mockReturnValue(local);
    scriptProvider(deps, round => round === 1 ? [toolCall('view_file', { path: 'a.ts' }, round)] : []);
    const messages: CodeBuddyMessage[] = [];
    const chunks = await runStream(new AgentExecutor(deps, createConfig()), messages);
    expect(chunks.filter(chunk => chunk.type === 'prompt_progress')).toHaveLength(local ? 2 : 0);
    expect(messages.some(message => String(message.content).includes('Évaluation du prompt'))).toBe(false);
    for (const call of vi.mocked(deps.client.chatStream).mock.calls) {
      expect(call[2]?.signal).toBeInstanceOf(AbortSignal);
      expect(call[2]?.signal?.aborted).toBe(true); // closed on completion
    }
  });
});

describe('Economizer integration at the existing guard boundary', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('keeps provider messages byte-identical with absent versus false economizer flags', async () => {
    // An empty workspace keeps local, untracked project lessons (.codebuddy/lessons.md) out of the capture.
    const workDir = makeTmpDir('cb-economizer-baseline-');
    onTestFinished(() => removeTmpDir(workDir));
    const createIsolatedDeps = (): ExecutorDependencies => {
      const deps = createDeps();
      vi.mocked(deps.toolHandler.getWorkingDirectory).mockReturnValue(workDir);
      return deps;
    };
    // Warm the existing JIT discovery cache, as in the 8775cea993 reference capture.
    const warmDeps = createIsolatedDeps();
    scriptProvider(warmDeps, round => round === 1 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []);
    await runStream(new AgentExecutor(warmDeps, createConfig()), [{ role: 'user', content: 'Inspect src/a.ts' }]);
    const run = async (absent: boolean) => {
      resetObservationVariator();
      for (const key of ['TOOLS', 'FACTS', 'JUDGE', 'COST', 'ANALYSIS']) {
        if (absent) delete process.env[`CODEBUDDY_ECONOMIZER_${key}`];
        else vi.stubEnv(`CODEBUDDY_ECONOMIZER_${key}`, 'false');
      }
      const deps = createIsolatedDeps();
      scriptProvider(deps, round => round === 1 ? [toolCall('view_file', { path: 'src/a.ts' }, round)] : []);
      const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Inspect src/a.ts' }];
      await runStream(new AgentExecutor(deps, createConfig()), messages);
      return JSON.stringify(messages);
    };
    const absent = await run(true);
    expect(absent).toBe(JSON.stringify(baselineMessages));
    expect(absent).toBe(await run(false));
  });

  it('a missing judge provider neither stops early nor bypasses the deterministic stop', async () => {
    vi.stubEnv('CODEBUDDY_ECONOMIZER_JUDGE', 'true');
    vi.stubEnv('CODEBUDDY_AUXILIARY_ECONOMIZER_MODEL', '');
    const deps = createDeps();
    const provider = scriptProvider(deps, round => [toolCall('view_file', { path: 'src/a.ts' }, round)]);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Inspect src/a.ts' }];
    const chunks = await runStream(new AgentExecutor(deps, createConfig()), messages);
    expect(provider.rounds()).toBe(8);
    expect(chunks.some(c => c.type === 'run_event' && c.runEvent?.eventType === 'loop_guard_stopped')).toBe(true);
    expect(JSON.stringify(messages)).not.toContain('economizer-redirect');
  });
});


it('economizer redirects once while the deterministic guard still stops on observation eight', async () => {
  vi.stubEnv('CODEBUDDY_ECONOMIZER_JUDGE', 'true');
  const judge = vi.spyOn(economizerAuxiliary, 'judgeEconomizerLoop').mockResolvedValue({ stuck: true, confidence: 0.9, redirect: 'Inspecter une autre cause.' });
  try {
    const deps = createDeps();
    const provider = scriptProvider(deps, round => [toolCall('view_file', { path: 'src/a.ts' }, round)]);
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Inspect src/a.ts' }];
    await runStream(new AgentExecutor(deps, createConfig()), messages);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(messages.filter(m => typeof m.content === 'string' && m.content.includes('economizer-redirect'))).toHaveLength(1);
    expect(provider.rounds()).toBe(8);
  } finally { judge.mockRestore(); vi.unstubAllEnvs(); }
});
