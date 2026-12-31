
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client';
import { MODEL_DEFAULTS } from '../../src/config/model-fallbacks.js';

vi.mock('openai', () => ({
  __esModule: true,
  default: vi.fn().mockImplementation(function() { return {
    chat: { completions: { create: vi.fn() } },
  }; }),
}));

vi.mock('../../src/utils/model-utils', () => ({
  validateModel: vi.fn(),
  getModelInfo: vi.fn().mockReturnValue({
    maxTokens: 8192,
    provider: 'google',
    isSupported: true,
  }),
}));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('CodeBuddyClient Gemini malformed recovery', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('retries once and returns tool call when first response is MALFORMED_FUNCTION_CALL', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }],
          usageMetadata: { totalTokenCount: 10 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [{
                functionCall: {
                  name: 'create_file',
                  args: { path: 'a.txt', content: 'ok' },
                },
              }],
            },
          }],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 5,
            totalTokenCount: 15,
          },
        }),
      });

    global.fetch = fetchMock as unknown as typeof fetch;

    const client = new CodeBuddyClient(
      'test-gemini-key',
      'gemini-2.5-flash',
      'https://generativelanguage.googleapis.com/v1beta',
    );

    const response = await client.chat(
      [{ role: 'user', content: 'create a file' }],
      [{
        type: 'function',
        function: {
          name: 'create_file',
          description: 'create',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
          },
        },
      }],
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(response.choices[0].message.tool_calls?.[0].function.name).toBe('create_file');
  });

  it('keeps an explicit non-Gemini name on the Gemini API', () => {
    const client = new CodeBuddyClient(
      'test-gemini-key',
      'grok-3-latest',
      'https://generativelanguage.googleapis.com/v1beta',
    );
    expect(client.getCurrentModel()).toBe('grok-3-latest');
  });

  it('sends the exact name chosen on the Gemini API', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{
          finishReason: 'STOP',
          content: { parts: [{ text: 'ok' }] },
        }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const client = new CodeBuddyClient(
      'test-gemini-key',
      'grok-code-fast-1',
      'https://generativelanguage.googleapis.com/v1beta',
    );
    await client.chat([{ role: 'user', content: 'ping' }]);

    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(client.getCurrentModel()).toBe('grok-code-fast-1');
    expect(url).toContain('/models/grok-code-fast-1:generateContent');
    expect(url).not.toContain(MODEL_DEFAULTS.google);
  });

  it('returns the model error and waits for an explicit retry', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: async () =>
          '{"error":{"code":404,"message":"models/grok-3-latest is not found for API version v1beta"}}',
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: 'ok' }] },
          }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const client = new CodeBuddyClient(
      'test-gemini-key',
      'gemini-2.5-flash',
      'https://generativelanguage.googleapis.com/v1beta',
    );
    await expect(client.chat([{ role: 'user', content: 'ping' }], [], { model: 'grok-3-latest' }))
      .rejects.toThrow(/404|not found/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getCurrentModel()).toBe('gemini-2.5-flash');
    const response = await client.chat([{ role: 'user', content: 'ping' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(response.choices[0].message.content).toBe('ok');
  });
});

it('retains the explicit model on the Google API', () => {
  expect(new CodeBuddyClient('fake', 'sun-new', 'https://generativelanguage.googleapis.com/v1beta').getCurrentModel()).toBe('sun-new');
});
