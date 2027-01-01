import { expect, it, vi } from 'vitest';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { MessageHistoryManager } from '../../src/agent/facades/message-history-manager.js';
import { compactMessagesForModel, compactMessagesForModelAsync } from '../../src/codebuddy/provider-handoff.js';
import { convertMessages } from '../../src/codebuddy/providers/provider-chatgpt-responses.js';
import { toOllamaNativeMessages } from '../../src/codebuddy/providers/ollama-native-transport.js';
import { toAnthropicMessages } from '../../src/codebuddy/providers/anthropic-message-codec.js';
import { GeminiNativeProvider } from '../../src/codebuddy/providers/provider-gemini-native.js';
import { ContextCompressor } from '../../src/context/compression.js';
import { EnhancedContextCompressor } from '../../src/context/enhanced-compression.js';
import { ContextCompactionError, ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { SmartCompactionEngine, type Message } from '../../src/context/smart-compaction.js';
import { createTokenCounter } from '../../src/context/token-counter.js';
import { repairToolCallPairs } from '../../src/context/transcript-repair.js';

import { DefaultContextEngine } from '../../src/context/default-context-engine.js';
import { prepareIsolatedTurnMessages, prepareTurnMessages, compactTurnMessagesInPlace } from '../../src/agent/execution/context-pipeline.js';
import { partitionHistory } from '../../src/context/turn-boundary.js';
import { restoreSessionHistory } from '../../src/persistence/session-history.js';
import { ContextManagerV3 } from '../../src/context/context-manager-v3.js';
import { compactMessages } from '../../src/context/compaction/index.js';
import { pruneMessages, toPrunableMessage } from '../../src/context/pruning/index.js';
import { truncateToolArgs } from '../../src/context/two-phase-compaction.js';
import { applyToolOutputMasking, expireOldToolResults, pruneImageContent } from '../../src/context/tool-output-masking.js';
import { slimToolResultsToFit } from '../../src/agent/execution/context-pipeline.js';
import type { ChatEntry } from '../../src/agent/types.js';
import { onWindows } from '../helpers/slow-powershell.js';

vi.mock('../../src/providers/auxiliary-llm.js', () => ({
  resolveAuxiliaryLlm: () => ({ status: 'blocked' }), clientFromDecision: () => null,
}));

const gemini = new GeminiNativeProvider({
  model: 'fixture', apiKey: '', baseURL: 'http://127.0.0.1:1', defaultMaxTokens: 512, geminiRequestTimeoutMs: 1,
});

function* samples() {
  let seed = 629;
  const draw = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (let i = 0; i < 24; i++) {
    const input: Message[] = [{ role: 'system', content: 'instructions' }];
    let start = 0;
    const turns = 2 + draw(6);
    for (let j = 0; j < turns; j++) {
      start = input.length;
      input.push({ role: 'user', content: 'request-' + j + (j ? '' : ' older'.repeat(2500)) });
      const calls = Array.from({ length: 1 + draw(4) }, (_, k) => ({
        id: 'id_' + j + '_' + k, type: 'function' as const,
        function: { name: 'read_' + j + '_' + k, arguments: '{}' },
      }));
      input.push({ role: 'assistant', content: null, tool_calls: calls });
      for (const call of calls) input.push({
        role: 'tool', tool_call_id: call.id, name: call.function.name, content: 'value-' + call.id,
      });
      if (draw(3)) input.push({ role: 'assistant', content: 'answer-' + j });
    }
    yield { input, start, keep: 1 + draw(4) };
  }
}

it.each(['v3', 'enhanced', 'legacy', 'handoff', 'async', 'history', 'openai', 'anthropic', 'gemini', 'grok', 'ollama', 'lmstudio'] as const)(
  'preserves chronological groups and the entire last exchange in %s (seed 629)', async mode => {
    const counter = createTokenCounter();
    for (const { input, start, keep } of samples()) {
      const before = structuredClone(input);
      const messages = input as CodeBuddyMessage[];
      let output: CodeBuddyMessage[];
      if (mode === 'v3') {
        output = new ContextCompressor(counter).compress(messages, 90, { preserveRecentMessages: keep }).messages;
      } else if (mode === 'enhanced') {
        output = new EnhancedContextCompressor(counter, {
          slidingWindow: { windowSize: keep, overlapSize: 1, summarizeOldMessages: true }, enableArchiving: false,
        }).compress(messages, 90).messages;
      } else if (mode === 'legacy') {
        const manager = new ContextManagerV2({
          enableEnhancedCompression: false, maxContextTokens: 512, responseReserveTokens: 0, recentMessagesCount: keep,
        });
        try { output = manager.prepareMessages(messages); } finally { manager.dispose(); }
      } else if (mode === 'history') {
        const history = new MessageHistoryManager({ maxMessagesSize: keep });
        history.setMessages(messages);
        output = history.getMessages();
      } else if (mode === 'handoff' || mode === 'async') {
        output = await (mode === 'async' ? compactMessagesForModelAsync : compactMessagesForModel)(messages, 'fixture', 40);
      } else {
        const engine = new SmartCompactionEngine({ provider: mode, channelType: 'cli', maxTokens: 90 });
        output = (await engine.compact(input)).messages as CodeBuddyMessage[];
      }
      expect(input).toEqual(before);
      expect(output.slice(start - input.length)).toEqual(before.slice(start));
      expect(repairToolCallPairs(output)).toEqual(output);
      const ids = output.filter(m => m.role === 'tool').map(m => m.tool_call_id);
      expect(ids).toEqual(input.filter(m => m.role === 'tool' && ids.includes(m.tool_call_id!)).map(m => m.tool_call_id));
      const responses = convertMessages(output).input;
      expect(responses.flatMap(item => item.type === 'function_call' ? [item.call_id] : [])).toEqual(ids);
      expect(responses.flatMap(item => item.type === 'function_call_output' ? [item.call_id] : [])).toEqual(ids);
      const native = toOllamaNativeMessages(output as Record<string, unknown>[]);
      expect(native.filter(m => m.role === 'tool').map(m => m.tool_name)).toEqual(ids.map(id => id.replace('id_', 'read_')));
      const blocks = toAnthropicMessages(output).messages.flatMap(m => m.content);
      expect(blocks.filter(b => b.type === 'tool_use').map(b => b.id)).toEqual(ids);
      expect(blocks.filter(b => b.type === 'tool_result').map(b => b.tool_use_id)).toEqual(ids);
      const body = gemini['buildGeminiBody'](output);
      const parts = (body.contents as { parts: { functionCall?: { name: string }; functionResponse?: { name: string } }[] }[]).flatMap(m => m.parts);
      expect(parts.flatMap(p => p.functionResponse?.name ?? [])).toEqual(parts.flatMap(p => p.functionCall?.name ?? []));
    }
  }, onWindows(120_000, 30_000),
);

it('replaces an in-flight placeholder with the real result and removes duplicate native tool blocks', () => {
  const assistant: CodeBuddyMessage = {
    role: 'assistant', content: null,
    tool_calls: [{ type: 'function', id: 'r', function: { name: 'read', arguments: '{}' } }],
    anthropic_content: [{ type: 'tool_use', id: 'r', name: 'read', input: {} }],
  };
  const repaired = repairToolCallPairs([
    assistant,
    { role: 'tool', tool_call_id: 'r', content: '[result lost during compaction]' },
    { role: 'tool', tool_call_id: 'r', content: 'real' },
    structuredClone(assistant),
  ]);
  expect.soft(repaired[1]?.content).toBe('real');
  expect(toAnthropicMessages(repaired).messages.flatMap(m => m.content).filter(b => b.type === 'tool_use')).toHaveLength(1);
});

it('keeps the active tool round when a legacy summary would start inside it', () => {
  const manager = new ContextManagerV2({
    maxContextTokens: 512, responseReserveTokens: 0, recentMessagesCount: 1, enableEnhancedCompression: false,
  });
  const input = samples().next().value!.input as CodeBuddyMessage[];
  const active = input.slice(input.map(m => m.role).lastIndexOf('user'));
  active.push({ role: 'assistant', content: 'final' });
  try {
    const output = manager.prepareMessages([...input.slice(0, 2), ...active]);
    expect(output.slice(-active.length)).toEqual(active);
  } finally { manager.dispose(); }
});

it('keeps the previous parallel group when the window starts at its last result', () => {
  const calls = ['a', 'b'].map(id => ({
    id, type: 'function' as const, function: { name: 'read', arguments: '{}' },
  }));
  const previous: CodeBuddyMessage[] = [
    { role: 'assistant', content: null, tool_calls: calls },
    ...calls.map(({ id }) => ({ role: 'tool' as const, tool_call_id: id, content: id })),
  ];
  const current: CodeBuddyMessage = { role: 'user', content: 'next' };
  const history = new MessageHistoryManager({ maxMessagesSize: 2 });
  history.setMessages([{ role: 'user', content: 'old' }, ...previous, current]);
  expect(history.getMessages()).toEqual([
    { role: 'assistant', content: '[Conversation Summary]\n1 earlier message — old' },
    ...previous, current,
  ]);
  const turns = [{ role: 'user' as const, content: 'old' }, ...previous, current, ...previous];
  const repaired = repairToolCallPairs(turns);
  expect(repaired.slice(-4)).toEqual(turns.slice(-4));
  expect(repaired).toHaveLength(turns.length);
  expect(repairToolCallPairs(repaired)).toEqual(repaired);
});

it('does not fill in an outstanding parallel result when setting the live buffer', () => {
  const calls = ['a', 'b'].map(id => ({
    id, type: 'function' as const, function: { name: 'read', arguments: '{}' },
  }));
  const partial: CodeBuddyMessage[] = [
    { role: 'user', content: 'read' },
    { role: 'assistant', content: null, tool_calls: calls },
    { role: 'tool', tool_call_id: 'a', content: 'first' },
  ];
  const history = new MessageHistoryManager();
  history.setMessages(partial);
  expect(history.getMessages()).toEqual(partial);
});

it('keeps instructions and the active request in the multi-stage fallback and TTL pipeline', async () => {
  const instruction = { role: 'system' as const, content: 'base instruction' };
  const active = [{ role: 'user' as const, content: 'current '.repeat(4000) },
    { role: 'system' as const, content: 'current instruction' }];
  const input = [instruction, { role: 'user' as const, content: 'old '.repeat(500) }, ...active];
  const result = await compactMessages(input, 100, {
    config: { minMessages: 2, maxRetries: 0, flushToMemory: false },
  });
  expect(result.messages[0]).toEqual(instruction);
  expect(result.messages.slice(-2)).toEqual(active);
  const items = input.map((message, index) => toPrunableMessage(message, index));
  expect(pruneMessages(items).messages.slice(-2)).toEqual(items.slice(-2));
});

const seed = 15122026;
function* reusedIds() {
  let state = seed;
  const draw = (n: number) => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n;
  for (let sample = 0; sample < 12; sample++) {
    const input: Message[] = [{ role: 'system', content: 'base' }];
    const entries: ChatEntry[] = [];
    const timestamp = new Date(0);
    const turns = 2 + draw(3);
    let active = 0;
    for (let turn = 0; turn < turns; turn++) {
      if (turn) input.push({ role: 'system', content: 'lesson-' + turn });
      active = input.length;
      const content = 'decision-' + turn + (turn ? '' : ' archive'.repeat(1800));
      input.push({ role: 'user', content });
      entries.push({ type: 'user', content, timestamp });
      const rounds = 2 + draw(2);
      for (let round = 0; round < rounds; round++) {
        const ids = ['shared', 'history_1', 'history_2'].slice(0, 2 + draw(2));
        const calls = ids.map(id => ({
          type: 'function' as const, id,
          function: { name: 'read_' + turn + '_' + round + '_' + id, arguments: '{}' },
        }));
        input.push({ role: 'assistant', content: null, tool_calls: calls });
        entries.push({ type: 'assistant', content: '', toolCalls: calls, timestamp });
        for (const call of calls) {
          const value = 'value-' + call.function.name;
          input.push({ role: 'tool', tool_call_id: call.id, content: value });
          entries.push({ type: 'tool_call', content: '', toolCall: call, timestamp },
            { type: 'tool_result', content: value, toolCall: call, timestamp });
        }
        if (draw(3) === 0) input.push({ role: 'system', content: 'hint-' + turn + '-' + round });
      }
    }
    yield { input, entries, active };
  }
}

// Compare payloads and relative positions independently of the alias allocator.
function signature(message: Message) {
  return [message.role, message.content ?? '', message.tool_calls?.map(call => call.function)];
}
it.each(['N1 resume', 'N2 repair', 'N3 smart', 'N8 clones', 'legacy', 'isolated', 'pipeline', 'in place',
  'owning', 'plugin', 'explorer', 'worker', 'truncate', 'summarize', 'hybrid', 'enhanced', 'v3',
  'compress', 'enhanced direct', 'history', 'handoff', 'handoff async', 'chunks', 'fallback',
  'mask', 'expire', 'images', 'args', 'slim', 'prune'])(
  'round identities, order and coverage in %s (seed ' + seed + ')', async mode => {
    for (const { input, entries, active } of reusedIds()) {
      if (mode === 'N3 smart') {
        // Isolate N3 from pairing defects: even a plain suffix needs a real summary.
        const simple = [input[0]!, input[1]!, input[active - 1]!, input[active]!];
        const engine = new SmartCompactionEngine({ provider: 'openai', channelType: 'cli', maxTokens: 200 });
        const compacted = await engine.compact(simple);
        expect(compacted.messages.some(m => m.content?.includes('decision-0'))).toBe(true);
      }
      const raw = structuredClone(input) as CodeBuddyMessage[];
      let output: Message[];
      const cfg = { maxContextTokens: 1100, responseReserveTokens: 0 };
      const manager = mode === 'v3' ? new ContextManagerV3(cfg)
        : new ContextManagerV2({ ...cfg, enableEnhancedCompression: mode === 'enhanced' });
      try {
        const counter = createTokenCounter();
        switch (mode) {
          case 'isolated': output = prepareIsolatedTurnMessages(raw) as Message[]; break;
          case 'pipeline': output = prepareTurnMessages(manager as ContextManagerV2, raw) as Message[]; break;
          case 'in place':
            compactTurnMessagesInPlace(manager as ContextManagerV2, raw);
            output = raw as Message[];
            break;
          case 'explorer': case 'worker':
            output = new DefaultContextEngine().prepareSubagentSpawn(raw, mode) as Message[];
            break;
          case 'owning': case 'plugin': {
            const engine = new DefaultContextEngine();
            Object.assign(engine, { ownsCompaction: mode === 'owning' });
            engine.assemble = items => ({
              messages: structuredClone(items.slice(items.map(m => m.role).lastIndexOf('user'))), tokenCount: 0,
            });
            (manager as ContextManagerV2).setContextEngine(engine);
            output = manager.prepareMessages(raw) as Message[];
            break;
          }
          case 'truncate': case 'hybrid': case 'summarize': {
            const options = { provider: 'openai' as const, channelType: 'cli' as const, maxTokens: 10000 };
            const total = new SmartCompactionEngine(options).estimateTokens(input);
            const ratio = { truncate: 0.9, hybrid: 0.65, summarize: 0.4 }[mode];
            const engine = new SmartCompactionEngine({ ...options, targetTokens: total * ratio });
            const result = await engine.compact(raw as Message[]);
            expect(result.result.strategy).toBe(mode);
            output = result.messages;
            break;
          }
          case 'N1 resume': output = restoreSessionHistory(structuredClone(entries)) as Message[]; break;
          case 'N2 repair': output = repairToolCallPairs(raw) as Message[]; break;
          case 'N3 smart': output = (await new SmartCompactionEngine({
            provider: 'openai', channelType: 'cli', maxTokens: 800,
          }).compact(raw as Message[])).messages; break;
          case 'N8 clones': {
            const { conversation, restore } = partitionHistory(raw);
            expect(restore(structuredClone(conversation.slice(-input.length + active)))).toEqual([
              ...input.slice(0, active).filter(m => m.role === 'system'), ...input.slice(active),
            ]);
            continue;
          }
          case 'compress': output = new ContextCompressor(counter).compress(raw, 1100,
            { preserveSystemPrompt: true }).messages as Message[]; break;
          case 'enhanced direct': output = new EnhancedContextCompressor(counter,
            { enableArchiving: false }).compress(raw, 1100).messages as Message[]; break;
          case 'history': {
            const history = new MessageHistoryManager({ maxMessagesSize: 5 });
            history.setMessages(raw);
            output = history.getMessages() as Message[];
            break;
          }
          case 'handoff': output = compactMessagesForModel(raw, 'fixture', 1100) as Message[]; break;
          case 'handoff async': output = await compactMessagesForModelAsync(raw, 'fixture', 1100) as Message[]; break;
          case 'chunks': case 'fallback':
            output = (await compactMessages(raw, 1100, {
              config: { minMessages: 2, maxRetries: mode === 'chunks' ? 1 : 0, flushToMemory: false },
              summarizer: async () => 'decision-0',
            })).messages as Message[];
            break;
          case 'mask': case 'expire': case 'images': case 'args': case 'slim': case 'prune': {
            // In-place filters receive the canonical provider transcript.
            const prepared = repairToolCallPairs(raw);
            if (mode === 'mask') applyToolOutputMasking(prepared);
            if (mode === 'expire') expireOldToolResults(prepared, 30, 20);
            if (mode === 'images') pruneImageContent(prepared);
            if (mode === 'prune') {
              const items = prepared.map((m, i) => toPrunableMessage(m, i));
              expect(pruneMessages(items).messages.slice(active)).toEqual(items.slice(active));
            }
            output = (mode === 'args' ? truncateToolArgs(prepared).messages :
              mode === 'slim' ? slimToolResultsToFit(manager as ContextManagerV2, prepared) : prepared) as Message[];
            break;
          }
          default: output = manager.prepareMessages(raw) as Message[];
        }
      } finally { manager.dispose(); }
      const tools = (list: Message[]) => list.filter(m => m.role === 'tool');
      if (mode === 'N1 resume' || mode === 'N2 repair') {
        expect(tools(output).map(m => m.content)).toEqual(tools(input).map(m => m.content));
      }
      const expected = mode === 'N1 resume' ? input.filter(m => m.role !== 'system') : input;
      const start = expected.findLastIndex(m => m.role === 'user');
      const tail = output.slice(start - expected.length);
      expect(tail.map(signature)).toEqual(expected.slice(start).map(signature));
      const latest = expected.findLastIndex(m => !!m.tool_calls);
      if (mode !== 'N1 resume') expect(output.slice(latest - expected.length)).toEqual(expected.slice(latest));
      expect(output.filter(m => m.role === 'system' && /^(base|lesson-|hint-)/.test(String(m.content))))
        .toEqual(expected.filter(m => m.role === 'system'));
      const ids = new Set<string>();
      let previous = -1;
      for (const [i, msg] of output.entries()) {
        for (const [j, call] of (msg.tool_calls ?? []).entries()) {
          expect(ids.has(call.id)).toBe(false);
          ids.add(call.id);
          const result = output[i + j + 1];
          expect(result).toMatchObject({ role: 'tool', tool_call_id: call.id });
          if (mode === 'expire' && result?.content === '[Tool result expired]') continue;
          expect(result?.content).toBe('value-' + call.function.name);
        }
        const index = expected.findIndex(m => JSON.stringify(signature(m)) === JSON.stringify(signature(msg)));
        if (index >= 0) { expect(index).toBeGreaterThan(previous); previous = index; }
      }
      expect(tools(output)).toHaveLength(ids.size);
      if (tools(output).length < tools(expected).length || !output.some(m => m.content === expected.find(m => m.role === 'user')?.content)) {
        expect(output.some(m => /summary|summarized|conversation context/i.test(String(m.content)))).toBe(true);
      }
    }
  }, onWindows(120_000, 30_000),
);

it('reserves existing aliases and replaces generated summaries without accumulating instructions', () => {
  const { input } = reusedIds().next().value!;
  const repaired = repairToolCallPairs(input as CodeBuddyMessage[]);
  const ids = repaired.flatMap(m => m.role === 'tool' ? [m.tool_call_id] : []);
  expect(new Set(ids).size).toBe(ids.length);
  const old = { role: 'system', content: '[Conversation Summary]\nstale' };
  const { system, restore } = partitionHistory([old, ...input]);
  expect(system).not.toContain(old);
  expect(restore([])).not.toContain(old);
});

it('does not give an unfinished call the result of the next declaration in a saved turn', () => {
  const timestamp = new Date();
  const call = (name: string) => ({
    type: 'function' as const, id: 'same', function: { name, arguments: '{}' },
  });
  const result = restoreSessionHistory([
    { type: 'user', content: 'read', timestamp },
    { type: 'tool_call', content: '', toolCall: call('first'), timestamp },
    { type: 'tool_call', content: '', toolCall: call('last'), timestamp },
    { type: 'tool_result', content: 'latest', toolCall: call('last'), timestamp },
  ]);
  expect(result).toEqual([
    { role: 'user', content: 'read' },
    { role: 'assistant', content: '[Missing tool result: first (same)]' },
    { role: 'assistant', content: '', tool_calls: [call('last')] },
    { role: 'tool', content: 'latest', tool_call_id: 'same' },
  ]);
});

function toolRounds(first: number, count: number): CodeBuddyMessage[] {
  return Array.from({ length: count }, (_, index): CodeBuddyMessage[] => {
    const id = 'call_' + (first + index);
    return [
      { role: 'assistant', content: null, tool_calls: [{
        id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ id }) },
      }] },
      { role: 'tool', tool_call_id: id, content: id + ' ' + 'payload '.repeat(38) },
    ];
  }).flat();
}

const longRequest: CodeBuddyMessage[] = [
  { role: 'system', content: 'SYS_BASE' },
  { role: 'user', content: '[Conversation Summary]\nInspect all files' },
];

function compactLongTurn(mode: string, limit: number) {
  const config = { maxContextTokens: limit, responseReserveTokens: 0 };
  const manager = mode === 'v3' ? new ContextManagerV3(config)
    : new ContextManagerV2({ ...config, enableEnhancedCompression: mode === 'enhanced' });
  return {
    prepare(input: CodeBuddyMessage[], budgetLimit = limit) {
      manager.updateConfig({ maxContextTokens: budgetLimit });
      let output = input;
      if (mode === 'in-place' && manager instanceof ContextManagerV2) {
        compactTurnMessagesInPlace(manager, input);
      } else {
        output = manager.prepareMessages(input);
      }
      const budget = manager instanceof ContextManagerV2 ? manager.effectiveLimit : budgetLimit;
      expect(manager.getStats(output).totalTokens).toBeLessThanOrEqual(budget);
      return output;
    },
    dispose: () => manager.dispose(),
  };
}

function expectMarker(messages: CodeBuddyMessage[], sentRounds: number) {
  const markers = messages.filter(m => m.role === 'assistant' && m.content);
  expect(markers).toHaveLength(1);
  expect(messages[2]).toBe(markers[0]);
  const omitted = 2 * (sentRounds - messages.filter(m => m.role === 'tool').length);
  const count = String(markers[0]!.content).match(/^\[(?:Conversation Summary\]\n|Summary: )(\d+)/);
  expect(Number(count?.[1])).toBe(omitted);
}

for (const mode of ['legacy', 'enhanced', 'v3', 'in-place']) {
  it(`repeated compaction: ${mode} replaces the marker for 40 passes on one request`, () => {
    const manager = compactLongTurn(mode, 900);
    let messages = [...longRequest];
    try {
      for (let pass = 0; pass < 40; pass++) {
        const batch = toolRounds(pass * 15, 15);
        messages.push(...batch);
        messages = manager.prepare(messages);
        expect(messages.slice(0, 2)).toEqual(longRequest);
        expect(messages.slice(-2)).toEqual(batch.slice(-2));
        expectMarker(messages, 15 * (pass + 1));
      }
    } finally { manager.dispose(); }
  });

  it(`repeated compaction: ${mode} budgets the marker at every one-token boundary`, () => {
    const batch = toolRounds(0, 20);
    const failures: number[] = [];
    const manager = compactLongTurn(mode, 900);
    try {
      for (const start of [380, 860, 1100]) {
        for (let limit = start; limit <= start + 60; limit++) {
          try {
            const output = manager.prepare([...longRequest, ...batch], limit);
            expect(output.slice(0, 2)).toEqual(longRequest);
            expect(output.slice(-2)).toEqual(batch.slice(-2));
            expectMarker(output, 20);
          } catch (error) {
            if (!(error instanceof ContextCompactionError) || error.code !== 'COMPACTION_EXCEEDS_LIMIT') throw error;
            failures.push(limit);
          }
        }
      }
    } finally { manager.dispose(); }
    expect(failures).toEqual([]);
  // 183 consecutive compactions with the same manager. Darwin CI reached 34 s.
  }, process.platform === 'darwin' ? 90_000 : onWindows(120_000, 30_000));
}

it('repeated compaction: preserves real text, active instructions and a pending call', () => {
  const manager = new ContextManagerV2({ maxContextTokens: 410, responseReserveTokens: 0 });
  const text: CodeBuddyMessage[] = [
    { role: 'assistant', content: '[Summary: 7]' },
    { role: 'system', content: '[Conversation Summary]\nKeep this instruction' },
    { role: 'assistant', content: 'I checked the first directory.' },
  ];
  const newest = toolRounds(99, 1);
  const pending = toolRounds(100, 1)[0]!;
  const messages = [...longRequest, ...toolRounds(0, 6), ...text, ...toolRounds(6, 8), ...newest, pending];
  try {
    compactTurnMessagesInPlace(manager, messages, { pendingToolCallIds: ['call_100'] });
    expect(messages.slice(0, 2)).toEqual(longRequest);
    expect(messages.filter(m => text.includes(m))).toEqual(text);
    expect(messages.slice(-3)).toEqual([...newest, pending]);
  } finally { manager.dispose(); }
});

it('repeated compaction: refuses only when the mandatory exchange itself overflows', () => {
  const batch = toolRounds(0, 3);
  const mandatory = [...longRequest, ...batch.slice(-2)];
  const counter = new ContextManagerV3({ maxContextTokens: 900, responseReserveTokens: 0 });
  const exact = counter.getStats(mandatory).totalTokens;
  counter.dispose();
  const tight = compactLongTurn('v3', exact);
  const short = compactLongTurn('v3', exact - 1);
  try {
    expect(tight.prepare([...longRequest, ...batch])).toEqual(mandatory);
    expect(() => short.prepare([...longRequest, ...batch])).toThrow(ContextCompactionError);
  } finally { tight.dispose(); short.dispose(); }
});

const shortTurn: CodeBuddyMessage[] = [
  { role: 'system', content: 'SYS_BASE' },
  { role: 'user', content: 'Hello!' },
  { role: 'assistant', content: 'Hi!' },
  { role: 'user', content: 'Inspect all files' },
];

function expectTwoTurns(messages: CodeBuddyMessage[], batch: CodeBuddyMessage[], sent: number) {
  const marker = /^\[(?:Conversation Summary\]\n|Summary: )(\d+)/;
  const markers = messages.filter(m => m.role === 'assistant' && marker.test(String(m.content)));
  expect(messages[0]).toEqual(shortTurn[0]);
  expect(messages.filter(m => m === shortTurn[3])).toHaveLength(1);
  expect(messages.slice(-2)).toEqual(batch.slice(-2));
  expect(markers).toHaveLength(1);
  expect(Number(String(markers[0]!.content).match(marker)![1])).toBe(sent - (messages.length - 2));
}

for (const mode of ['legacy', 'enhanced', 'v3', 'in-place']) {
  it(`repeated compaction: ${mode} keeps a long second turn after a short first one`, () => {
    const manager = compactLongTurn(mode, 900);
    let messages = [...shortTurn];
    try {
      for (let pass = 0; pass < 20; pass++) {
        const batch = toolRounds(pass * 15, 15);
        messages.push(...batch);
        messages = manager.prepare(messages);
        expectTwoTurns(messages, batch, 3 + 30 * (pass + 1));
      }
    } finally { manager.dispose(); }
  });

  it(`repeated compaction: ${mode} never restores the short first turn over budget`, () => {
    const batch = toolRounds(0, 20);
    const manager = compactLongTurn(mode, 900);
    try {
      for (const start of [380, 860, 1100]) {
        for (let limit = start; limit <= start + 60; limit++) {
          expectTwoTurns(manager.prepare([...shortTurn, ...batch], limit), batch, 43);
        }
      }
    } finally { manager.dispose(); }
  // The same 183 compactions as above.
  }, process.platform === 'darwin' ? 90_000 : onWindows(120_000, 30_000));
}
