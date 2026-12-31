import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const providerMocks = vi.hoisted(() => ({
  create: vi.fn(),
  getModelInfo: vi.fn(() => ({ provider: 'xai' })),
  explicitlyConfigured: false,
}));

vi.mock('openai', () => {
  class MockOpenAI {
    chat = { completions: { create: providerMocks.create } };
  }

  return { default: MockOpenAI };
});

vi.mock('../../../src/utils/model-utils.js', () => ({
  getModelInfo: providerMocks.getModelInfo,
}));

vi.mock('../../../src/utils/retry.js', () => ({
  retry: vi.fn((fn: () => Promise<unknown>) => fn()),
  RetryStrategies: { llmApi: {} },
  RetryPredicates: { llmApiError: vi.fn(() => false) },
}));

vi.mock('../../../src/agent/extended-thinking.js', () => ({
  getExtendedThinking: () => ({ getThinkingConfig: () => ({}), isExplicitlyConfigured: () => providerMocks.explicitlyConfigured }),
  THINKING_LEVEL_BUDGETS: { high: 8192, xhigh: 16384 },
}));

import { OpenAICompatProvider } from '../../../src/codebuddy/providers/provider-openai-compat.js';
import { TurnMetricsRecorder } from '../../../src/observability/turn-metrics.js';
import { logger } from '../../../src/utils/logger.js';

function createProvider(
  baseURL = 'https://api.x.ai/v1',
  model = 'grok-code-fast-1',
): OpenAICompatProvider {
  return new OpenAICompatProvider({
    apiKey: 'test-key',
    baseURL,
    model,
    defaultMaxTokens: 8192,
    getCircuitBreakerConfig: () => undefined,
  });
}

function successResponse() {
  return {
    choices: [{
      message: { role: 'assistant', content: 'ok' },
      finish_reason: 'stop',
    }],
  };
}

async function* successStream() {
  yield {
    id: 'chunk-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'grok-code-fast-1',
    choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
  };
}

async function* emptyStream() {
  // Deliberately empty: simulates a 200 response whose async iterator closes
  // without producing an assistant chunk.
}

beforeEach(() => {
  providerMocks.explicitlyConfigured = false;
  providerMocks.create.mockReset();
  providerMocks.getModelInfo.mockReset().mockReturnValue({ provider: 'xai' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OpenAICompatProvider request payloads', () => {
  it('sends the per-turn automatic thinking budget on xAI requests', async () => {
    providerMocks.create.mockResolvedValueOnce(successResponse()).mockResolvedValueOnce(successStream());
    const provider = createProvider();
    const options = { autoThinkingLevel: 'high' } as never;
    await provider.chat([{ role: 'user', content: 'complex' }], [], options);
    for await (const _chunk of provider.chatStream([{ role: 'user', content: 'complex' }], [], options)) { /* drain */ }
    expect(providerMocks.create.mock.calls[0]?.[0].thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(providerMocks.create.mock.calls[1]?.[0].thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
  });

  it('respects an explicit off setting and does not send the hint to other providers', async () => {
    providerMocks.explicitlyConfigured = true;
    providerMocks.create.mockResolvedValueOnce(successResponse()).mockResolvedValueOnce(successResponse());
    await createProvider().chat([{ role: 'user', content: 'complex' }], [], { autoThinkingLevel: 'xhigh' });
    providerMocks.explicitlyConfigured = false;
    await createProvider('https://api.openai.com/v1', 'other-model').chat([{ role: 'user', content: 'complex' }], [], { autoThinkingLevel: 'xhigh' });
    expect(providerMocks.create.mock.calls[0]?.[0].thinking).toBeUndefined();
    expect(providerMocks.create.mock.calls[1]?.[0].thinking).toBeUndefined();
  });

  it('measures from request send to the first token-bearing chunk and complete message', async () => {
    const now = vi.fn()
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(130)
      .mockReturnValueOnce(160)
      .mockReturnValueOnce(165);
    const recorder = new TurnMetricsRecorder({
      persist: false,
      clock: {
        now,
        timestamp: () => '2026-09-03T12:00:00.000Z',
      },
    });
    const endSpy = vi.spyOn(recorder, 'endTurn');
    providerMocks.create.mockResolvedValueOnce((async function* () {
      yield {
        id: 'role-only',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'grok-code-fast-1',
        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
      };
      yield {
        id: 'first-token',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'grok-code-fast-1',
        choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
      };
    })());

    for await (const _chunk of createProvider().chatStream(
      [{ role: 'user', content: 'hello' }],
      [],
      {
        turnMetrics: {
          recorder,
          inputTokens: 11,
          getOutputTokens: () => 3,
        },
      },
    )) { /* drain */ }

    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(endSpy.mock.results[0]?.value).toMatchObject({
      provider: 'grok',
      model: 'grok-code-fast-1',
      ttftMs: 30,
      ttfmMs: 60,
      totalMs: 65,
      inputTokens: 11,
      outputTokens: 3,
    });
    expect(now).toHaveBeenCalledTimes(4);
  });

  it('does not record a failed stream as a completed latency sample', async () => {
    const recorder = new TurnMetricsRecorder({ persist: false });
    const end = vi.spyOn(recorder, 'endTurn');
    providerMocks.create.mockRejectedValueOnce(new Error('fetch failed'));
    const drain = async () => {
      for await (const _chunk of createProvider().chatStream([{ role: 'user', content: 'hello' }], [], { turnMetrics: { recorder } })) { /* drain */ }
    };
    await expect(drain()).rejects.toThrow();
    expect(end).not.toHaveBeenCalled();
  });

  it.each(['response', 'fallback'])('records successful %s adaptation as a completed latency sample', async (mode) => {
    const recorder = new TurnMetricsRecorder({ persist: false });
    const end = vi.spyOn(recorder, 'endTurn');
    if (mode === 'response') {
      providerMocks.create.mockResolvedValueOnce(successResponse());
    } else {
      providerMocks.create.mockResolvedValueOnce({ unexpected: true }).mockResolvedValueOnce(successResponse());
    }
    for await (const _chunk of createProvider().chatStream(
      [{ role: 'user', content: 'hello' }], [], { turnMetrics: { recorder } },
    )) { /* drain */ }
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-streaming response with empty choices', async () => {
    providerMocks.create.mockResolvedValueOnce({ choices: [] });

    await expect(createProvider().chat([{ role: 'user', content: 'hello' }], []))
      .rejects.toThrow('Empty provider response');
  });

  it('rejects an empty stream when its non-streaming fallback is also empty', async () => {
    providerMocks.create
      .mockResolvedValueOnce(emptyStream())
      .mockResolvedValueOnce({ choices: [] });

    const drain = async (): Promise<void> => {
      for await (const _chunk of createProvider().chatStream(
        [{ role: 'user', content: 'hello' }],
        [],
      )) {
        /* drain */
      }
    };

    await expect(drain()).rejects.toThrow('Empty provider response');
  });

  it('warns and marks an xAI response when requested search is not honored', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    providerMocks.create.mockResolvedValueOnce(successResponse());

    const response = await createProvider().chat(
      [{ role: 'user', content: 'What is the latest news?' }],
      [],
      { searchOptions: { search_parameters: { mode: 'auto' } } },
    );

    const payload = providerMocks.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.search_parameters).toBeUndefined();
    expect(response.searchHonored).toBe(false);
    expect(warnSpy.mock.calls.some(([message]) => String(message).includes('without search'))).toBe(true);
  });

  it('marks streamed xAI chunks as without search', async () => {
    providerMocks.create.mockResolvedValueOnce(successStream());

    const chunks = [];
    for await (const chunk of createProvider().chatStream(
      [{ role: 'user', content: 'What is the latest news?' }],
      [],
      { searchOptions: { search_parameters: { mode: 'auto' } } },
    )) {
      chunks.push(chunk as typeof chunk & { searchHonored?: boolean });
    }

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.searchHonored).toBe(false);
  });

  it('omits tools and tool_choice from non-streaming requests without tools', async () => {
    providerMocks.create.mockResolvedValueOnce(successResponse());

    await createProvider().chat([{ role: 'user', content: 'hello' }], []);

    const payload = providerMocks.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('tools');
    expect(payload).not.toHaveProperty('tool_choice');
  });

  it.each(['required', 'none'] as const)('preserves explicit tool_choice=%s while streaming', async toolChoice => {
    providerMocks.create.mockResolvedValueOnce(successStream());
    const tools = [{ type: 'function' as const, function: { name: 'self_describe', description: 'Read own code', parameters: { type: 'object', properties: {} } } }];
    for await (const _chunk of createProvider().chatStream(
      [{ role: 'user', content: 'Inspect your code' }], tools, { tool_choice: toolChoice },
    )) { /* drain */ }
    expect(providerMocks.create.mock.calls[0]?.[0]).toMatchObject({ tools, tool_choice: toolChoice });
  });

  it('omits tools and tool_choice from streaming requests without tools', async () => {
    providerMocks.create.mockResolvedValueOnce(successStream());

    for await (const _chunk of createProvider().chatStream(
      [{ role: 'user', content: 'hello' }],
      [],
    )) { /* drain */ }

    const payload = providerMocks.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('tools');
    expect(payload).not.toHaveProperty('tool_choice');
  });

  it('sends tools and tool_choice=auto to Lemonade for Qwen3.6 GGUF', async () => {
    providerMocks.getModelInfo.mockReturnValue({ provider: 'unknown', maxTokens: 32768, isSupported: true });
    providerMocks.create.mockResolvedValueOnce(successResponse());
    const tools = [{
      type: 'function' as const,
      function: { name: 'peer_tool_invoke', description: 'Invoke a peer tool', parameters: { type: 'object', properties: {} } },
    }];
    const provider = createProvider('http://127.0.0.1:13305/api/v1', 'Qwen3.6-35B-A3B-MTP-GGUF');

    await provider.chat([{ role: 'user', content: 'Retrieve oracle.txt from peer B' }], tools);

    const payload = providerMocks.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.tools).toEqual(tools);
    expect(payload.tool_choice).toBe('auto');
  });

  it('still sends tools for Qwen3.6 GGUF even on an LM Studio local port', async () => {
    providerMocks.getModelInfo.mockReturnValue({ provider: 'lmstudio', maxTokens: 32768, isSupported: true });
    providerMocks.create.mockResolvedValueOnce(successResponse());
    const tools = [{
      type: 'function' as const,
      function: { name: 'peer_tool_invoke', description: 'Invoke a peer tool', parameters: { type: 'object', properties: {} } },
    }];
    const provider = createProvider('http://127.0.0.1:1234/v1', 'Qwen3.6-35B-A3B-MTP-GGUF');

    await provider.chat([{ role: 'user', content: 'Retrieve oracle.txt from peer B' }], tools);

    const payload = providerMocks.create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.tools).toEqual(tools);
    expect(payload.tool_choice).toBe('auto');
  });
});

describe('OpenAICompatProvider tool-support probe', () => {
  it('re-probes after a transient failure instead of caching false', async () => {
    providerMocks.getModelInfo.mockReturnValue({ provider: 'unknown' });
    const networkError = new Error('socket hang up');
    Object.assign(networkError, { code: 'ECONNRESET' });
    providerMocks.create
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce({
        choices: [{
          message: {
            tool_calls: [{ id: 'call-1', function: { name: 'get_current_time', arguments: '{}' } }],
          },
        }],
      });
    const provider = createProvider('https://example.test/v1', 'plain-model-a');

    await expect(provider.probeToolSupport()).resolves.toBe(false);
    await expect(provider.probeToolSupport()).resolves.toBe(true);

    expect(providerMocks.create).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached result when the model changes', async () => {
    providerMocks.getModelInfo.mockReturnValue({ provider: 'unknown' });
    providerMocks.create
      .mockResolvedValueOnce({ choices: [{ message: { content: 'no tool call' } }] })
      .mockResolvedValueOnce({
        choices: [{
          message: {
            tool_calls: [{ id: 'call-2', function: { name: 'get_current_time', arguments: '{}' } }],
          },
        }],
      });
    const provider = createProvider('https://example.test/v1', 'plain-model-a');

    await expect(provider.probeToolSupport()).resolves.toBe(false);
    provider.setModel('plain-model-b');
    await expect(provider.probeToolSupport()).resolves.toBe(true);

    expect(providerMocks.create).toHaveBeenCalledTimes(2);
    expect((providerMocks.create.mock.calls[1]?.[0] as Record<string, unknown>).model)
      .toBe('plain-model-b');
  });
});

describe('OpenAICompatProvider local transcript conversion', () => {
  it('normalizes tool messages in non-streaming chat requests', async () => {
    providerMocks.getModelInfo.mockReturnValue({ provider: 'lmstudio' });
    providerMocks.create.mockResolvedValueOnce(successResponse());
    const messages = [
      { role: 'user', content: 'read the file' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call-1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
        }],
      },
      { role: 'tool', tool_call_id: 'call-1', name: 'read_file', content: 'file contents' },
    ];

    await createProvider('http://127.0.0.1:1234/v1', 'plain-local').chat(
      messages as Parameters<OpenAICompatProvider['chat']>[0],
      [],
    );

    const payload = providerMocks.create.mock.calls[0]?.[0] as {
      messages: Array<{ role: string; content: string | null; tool_calls?: unknown[] }>;
    };
    expect(payload.messages.every(message => message.role !== 'tool')).toBe(true);
    expect(payload.messages[1]).toMatchObject({
      role: 'assistant',
      content: '[Tools Used]\nCalled read_file({"path":"a.ts"})',
    });
    expect(payload.messages[1]).not.toHaveProperty('tool_calls');
    expect(payload.messages[2]).toEqual({
      role: 'user',
      content: '[Tool Result]\nfile contents',
    });
  });
});
