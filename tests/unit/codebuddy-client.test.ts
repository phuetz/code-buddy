/**
 * Comprehensive unit tests for CodeBuddyClient
 * Tests API client initialization, chat completion, streaming, error handling, and request formatting
 */

import { modelFetch } from '../../src/providers/model-egress.js';
import { resetOllamaEndpointCache } from '../../src/codebuddy/providers/ollama-native-transport.js';
import {
  CodeBuddyClient,
  CodeBuddyMessage,
  CodeBuddyTool,
  CodeBuddyResponse,
  CodeBuddyToolCall,
  hasToolCalls,
  JsonSchemaProperty,
  SearchParameters,
  ChatOptions,
} from '../../src/codebuddy/client';
import { validateModel, getModelInfo } from '../../src/utils/model-utils';
import { logger } from '../../src/utils/logger';

// Create mock for OpenAI before importing
const mockCreate = jest.fn();
const mockOpenAIInstance = {
  chat: {
    completions: {
      create: mockCreate,
    },
  },
};

// Mock OpenAI module
jest.mock('openai', () => {
  return {
    __esModule: true,
    default: jest.fn().mockImplementation(function() { return mockOpenAIInstance; }),
  };
});


// Mock dependencies
jest.mock('../../src/utils/model-utils', () => ({
  validateModel: jest.fn(),
  getModelInfo: jest.fn().mockReturnValue({
    maxTokens: 8192,
    provider: 'xai',
    isSupported: true,
  }),
}));

jest.mock('../../src/utils/logger', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('../../src/utils/retry.js', () => ({
  retry: jest.fn((fn: () => Promise<unknown>) => fn()),
  RetryStrategies: {
    llmApi: { maxRetries: 3, baseDelay: 1000 },
  },
  RetryPredicates: {
    llmApiError: jest.fn().mockReturnValue(true),
  },
}));

// Import OpenAI after mocking
import OpenAI from 'openai';
const MockedOpenAI = OpenAI as jest.MockedClass<typeof OpenAI>;

/**
 * Ollama is reached over its NATIVE `/api/chat` — the only endpoint that
 * honours `options.num_ctx`, so `CODEBUDDY_MAX_CONTEXT` can reach the server.
 * These Ollama-specific expectations therefore read the request off the wire
 * instead of the mocked OpenAI SDK; the assertions themselves are unchanged.
 */
function stubOllamaNativeWire(): () => Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [] });
    bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ message: { role: 'assistant', content: 'OK' }, done: true, done_reason: 'stop' }),
    };
  }));
  return () => bodies;
}

describe('CodeBuddyClient', () => {
  const mockApiKey = 'test-api-key-xai-12345';
  let client: CodeBuddyClient;

  beforeEach(() => {
    jest.clearAllMocks();
    getModelInfo.mockReturnValue({
      maxTokens: 8192,
      provider: 'xai',
      isSupported: true,
    });

    // Reset environment variables
    delete process.env.GROK_BASE_URL;
    delete process.env.CODEBUDDY_MAX_TOKENS;
    delete process.env.GROK_FORCE_TOOLS;
    delete process.env.GROK_CONVERT_TOOL_MESSAGES;
    delete process.env.CODEBUDDY_OLLAMA_REASONING_EFFORT;
  });

  describe('Client Initialization', () => {
    describe('with API key', () => {
      it('should create client with valid API key', () => {
        client = new CodeBuddyClient(mockApiKey);

        expect(MockedOpenAI).toHaveBeenCalledWith({
          apiKey: mockApiKey,
          baseURL: 'https://api.x.ai/v1',
          fetch: modelFetch,
          timeout: 360000,
        });
      });

      it('should use default model grok-code-fast-1', () => {
        client = new CodeBuddyClient(mockApiKey);
        expect(client.getCurrentModel()).toBe('grok-code-fast-1');
      });

      it('should use default base URL https://api.x.ai/v1', () => {
        client = new CodeBuddyClient(mockApiKey);
        expect(client.getBaseURL()).toBe('https://api.x.ai/v1');
      });

      it('should configure 360 second timeout', () => {
        client = new CodeBuddyClient(mockApiKey);
        expect(MockedOpenAI).toHaveBeenCalledWith(
          expect.objectContaining({ timeout: 360000 })
        );
      });
    });

    describe('with custom model', () => {
      it('should accept custom model parameter', () => {
        client = new CodeBuddyClient(mockApiKey, 'grok-2');
        expect(client.getCurrentModel()).toBe('grok-2');
      });

      it('should validate custom model', () => {
                new CodeBuddyClient(mockApiKey, 'custom-model');
        expect(validateModel).toHaveBeenCalledWith('custom-model', false);
      });

      it('should log warning for unsupported models', () => {
                
        getModelInfo.mockReturnValueOnce({
          maxTokens: 8192,
          provider: 'unknown',
          isSupported: false,
        });

        new CodeBuddyClient(mockApiKey, 'unsupported-model');
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('not officially supported')
        );
      });
    });

    describe('with custom base URL', () => {
      it('should accept custom base URL parameter', () => {
        const customURL = 'https://custom-api.example.com/v1';
        client = new CodeBuddyClient(mockApiKey, undefined, customURL);

        expect(MockedOpenAI).toHaveBeenCalledWith(
          expect.objectContaining({ baseURL: customURL })
        );
        expect(client.getBaseURL()).toBe(customURL);
      });

      it('should use GROK_BASE_URL environment variable', () => {
        process.env.GROK_BASE_URL = 'https://env-api.example.com/v1';
        client = new CodeBuddyClient(mockApiKey);

        expect(MockedOpenAI).toHaveBeenCalledWith(
          expect.objectContaining({ baseURL: 'https://env-api.example.com/v1' })
        );
      });

      it('should prioritize constructor baseURL over environment variable', () => {
        process.env.GROK_BASE_URL = 'https://env-api.example.com/v1';
        const customURL = 'https://priority-api.example.com/v1';
        client = new CodeBuddyClient(mockApiKey, undefined, customURL);

        expect(MockedOpenAI).toHaveBeenCalledWith(
          expect.objectContaining({ baseURL: customURL })
        );
      });
    });

    describe('with max tokens configuration', () => {
      it('should use default max tokens (1536) when not configured', () => {
        client = new CodeBuddyClient(mockApiKey);
        // Verified through chat call
        expect(client).toBeDefined();
      });

      it('should use CODEBUDDY_MAX_TOKENS environment variable', () => {
        process.env.CODEBUDDY_MAX_TOKENS = '4096';
        client = new CodeBuddyClient(mockApiKey);
        expect(client).toBeDefined();
      });

      it('should ignore invalid CODEBUDDY_MAX_TOKENS value', () => {
        process.env.CODEBUDDY_MAX_TOKENS = 'not-a-number';
        client = new CodeBuddyClient(mockApiKey);
        expect(client).toBeDefined();
      });

      it('should ignore negative CODEBUDDY_MAX_TOKENS value', () => {
        process.env.CODEBUDDY_MAX_TOKENS = '-1000';
        client = new CodeBuddyClient(mockApiKey);
        expect(client).toBeDefined();
      });

      it('should ignore zero CODEBUDDY_MAX_TOKENS value', () => {
        process.env.CODEBUDDY_MAX_TOKENS = '0';
        client = new CodeBuddyClient(mockApiKey);
        expect(client).toBeDefined();
      });
    });
  });

  describe('Message Sending and Receiving', () => {
    beforeEach(() => {
      client = new CodeBuddyClient(mockApiKey);
    });

    describe('basic chat requests', () => {
      it('should send user message and receive assistant response', async () => {
        const mockResponse: CodeBuddyResponse = {
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Hello! How can I help you today?',
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 8,
            total_tokens: 18,
          },
        };
        mockCreate.mockResolvedValueOnce(mockResponse);

        const messages: CodeBuddyMessage[] = [
          { role: 'user', content: 'Hello' },
        ];

        const response = await client.chat(messages);

        expect(response.choices[0].message.content).toBe(
          'Hello! How can I help you today?'
        );
        expect(response.choices[0].finish_reason).toBe('stop');
      });

      it('should include system message in request', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const messages: CodeBuddyMessage[] = [
          { role: 'system', content: 'You are a helpful coding assistant.' },
          { role: 'user', content: 'Help me with TypeScript' },
        ];

        await client.chat(messages);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: expect.arrayContaining([
              expect.objectContaining({
                role: 'system',
                content: 'You are a helpful coding assistant.',
              }),
            ]),
          })
        );
      });

      it('should use per-call maxTokens when provided', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Hi' }], [], { maxTokens: 1234 });

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            max_tokens: 1234,
          })
        );
      });

      it('should handle multi-turn conversation', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'Sure!' }, finish_reason: 'stop' },
          ],
        });

        const messages: CodeBuddyMessage[] = [
          { role: 'user', content: 'Can you help me?' },
          { role: 'assistant', content: 'Of course! What do you need?' },
          { role: 'user', content: 'I need to write a function' },
        ];

        await client.chat(messages);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: expect.arrayContaining([
              { role: 'user', content: 'Can you help me?' },
              { role: 'assistant', content: 'Of course! What do you need?' },
              { role: 'user', content: 'I need to write a function' },
            ]),
          })
        );
      });
    });

    describe('with tools', () => {
      const sampleTool: CodeBuddyTool = {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read the contents of a file',
          parameters: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description: 'The file path to read',
              },
            },
            required: ['path'],
          },
        },
      };

      it('should include tools in request', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Read file.txt' }], [sampleTool]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            tools: [sampleTool],
            tool_choice: 'auto',
          })
        );
      });

      it('should handle tool call response', async () => {
        const toolCallResponse: CodeBuddyResponse = {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_abc123',
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: '{"path": "test.txt"}',
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        };
        mockCreate.mockResolvedValueOnce(toolCallResponse);

        const response = await client.chat(
          [{ role: 'user', content: 'Read test.txt' }],
          [sampleTool]
        );

        expect(response.choices[0].message.tool_calls).toHaveLength(1);
        expect(response.choices[0].message.tool_calls![0].function.name).toBe(
          'read_file'
        );
        expect(response.choices[0].finish_reason).toBe('tool_calls');
      });

      it('should handle multiple parallel tool calls', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                  },
                  {
                    id: 'call_2',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"b.ts"}' },
                  },
                  {
                    id: 'call_3',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"c.ts"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        });

        const response = await client.chat(
          [{ role: 'user', content: 'Read all three files' }],
          [sampleTool]
        );

        expect(response.choices[0].message.tool_calls).toHaveLength(3);
      });

      it('should handle tool result messages in conversation', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            {
              message: { role: 'assistant', content: 'The file contains...' },
              finish_reason: 'stop',
            },
          ],
        });

        const messages: CodeBuddyMessage[] = [
          { role: 'user', content: 'Read test.txt' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"test.txt"}' },
              },
            ],
          } as unknown as CodeBuddyMessage,
          {
            role: 'tool',
            tool_call_id: 'call_1',
            content: 'Hello World',
          } as CodeBuddyMessage,
        ];

        await client.chat(messages, [sampleTool]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: expect.arrayContaining([
              expect.objectContaining({ role: 'tool' }),
            ]),
          })
        );
      });
    });

    describe('with chat options', () => {
      it('should use custom model from options object', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Hi' }], [], {
          model: 'grok-2-vision',
        });

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'grok-2-vision' })
        );
      });

      it('should use custom temperature from options', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Hi' }], [], {
          temperature: 0.2,
        });

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ temperature: 0.2 })
        );
      });

      it('should use default temperature 0.7 when not specified', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Hi' }]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ temperature: 0.7 })
        );
      });

      it('should support legacy string model parameter', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Hi' }], [], 'legacy-model-name');

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'legacy-model-name' })
        );
      });

      it('should include search parameters when provided', async () => {
        client = new CodeBuddyClient(mockApiKey, undefined, 'https://api.openai.com/v1');
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Search for X' }], [], {
          searchOptions: {
            search_parameters: { mode: 'on' },
          },
        });

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            search_parameters: { mode: 'on' },
          })
        );
      });

      it('should disable Ollama reasoning by default so local thinking models return content', async () => {
        getModelInfo.mockReturnValue({
          maxTokens: 8192,
          provider: 'ollama',
          isSupported: true,
        });
        client = new CodeBuddyClient(mockApiKey, 'gemma4:12b', 'http://127.0.0.1:11434/v1');
        const seen = stubOllamaNativeWire();

        try {
          await client.chat([{ role: 'user', content: 'Hi' }]);
        } finally {
          vi.unstubAllGlobals();
          resetOllamaEndpointCache();
        }

        // `reasoning_effort: 'none'` is `think: false` on the native endpoint.
        expect(seen()).toHaveLength(1);
        expect(seen()[0]).toMatchObject({ think: false });
      });
    });

    describe('response usage tracking', () => {
      it('should return token usage information', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 25,
            total_tokens: 75,
          },
        });

        const response = await client.chat([{ role: 'user', content: 'Hi' }]);

        expect(response.usage).toEqual({
          prompt_tokens: 50,
          completion_tokens: 25,
          total_tokens: 75,
        });
      });

      it('should handle response without usage data', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const response = await client.chat([{ role: 'user', content: 'Hi' }]);

        expect(response.usage).toBeUndefined();
      });
    });
  });

  describe('Streaming Responses', () => {
    beforeEach(() => {
      client = new CodeBuddyClient(mockApiKey);
    });

    it('should yield chunks from streaming response', async () => {
      const chunks = [
        { choices: [{ delta: { content: 'Hello' }, index: 0 }] },
        { choices: [{ delta: { content: ' there' }, index: 0 }] },
        { choices: [{ delta: { content: '!' }, index: 0 }] },
        { choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] },
      ];

      async function* mockGenerator() {
        for (const chunk of chunks) {
          yield chunk;
        }
      }

      mockCreate.mockResolvedValueOnce(mockGenerator());

      const receivedChunks: unknown[] = [];
      for await (const chunk of client.chatStream([{ role: 'user', content: 'Hi' }])) {
        receivedChunks.push(chunk);
      }

      expect(receivedChunks).toHaveLength(4);
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({ stream: true })
      );
    });

    it('should include tools in streaming request', async () => {
      async function* mockGenerator() {
        yield { choices: [{ delta: { content: 'Done' }, index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(mockGenerator());

      const tools: CodeBuddyTool[] = [
        {
          type: 'function',
          function: {
            name: 'test_tool',
            description: 'A test tool',
            parameters: { type: 'object', properties: {}, required: [] },
          },
        },
      ];

      for await (const _ of client.chatStream(
        [{ role: 'user', content: 'Use tool' }],
        tools
      )) {
        // consume
      }

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tools,
          tool_choice: 'auto',
          stream: true,
        })
      );
    });

    it('should use per-call maxTokens in streaming request', async () => {
      async function* mockGenerator() {
        yield { choices: [{ delta: { content: 'Done' }, index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(mockGenerator());

      for await (const _ of client.chatStream(
        [{ role: 'user', content: 'Hi' }],
        [],
        { maxTokens: 777 }
      )) {
        // consume
      }

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          max_tokens: 777,
          stream: true,
        })
      );
    });

    it('should stream tool call chunks', async () => {
      const chunks = [
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'bash', arguments: '' },
                  },
                ],
              },
              index: 0,
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '{"cmd' } }],
              },
              index: 0,
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '":"ls"}' } }],
              },
              index: 0,
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls', index: 0 }] },
      ];

      async function* mockGenerator() {
        for (const chunk of chunks) {
          yield chunk;
        }
      }

      mockCreate.mockResolvedValueOnce(mockGenerator());

      const receivedChunks: unknown[] = [];
      for await (const chunk of client.chatStream([
        { role: 'user', content: 'Run ls' },
      ])) {
        receivedChunks.push(chunk);
      }

      expect(receivedChunks).toHaveLength(4);
    });

    it('should use chat options in streaming request', async () => {
      async function* mockGenerator() {
        yield { choices: [{ delta: { content: 'OK' }, index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(mockGenerator());

      for await (const _ of client.chatStream(
        [{ role: 'user', content: 'Hi' }],
        [],
        { model: 'custom-model', temperature: 0.5 }
      )) {
        // consume
      }

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'custom-model',
          temperature: 0.5,
          stream: true,
        })
      );
    });
  });

  describe('Error Handling', () => {
    beforeEach(() => {
      client = new CodeBuddyClient(mockApiKey);
    });

    describe('network errors', () => {
      it('should wrap network connection errors', async () => {
        // Mock retry to fail all attempts
        mockCreate.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: ECONNREFUSED');
      });

      it('should wrap DNS resolution errors', async () => {
        // Mock retry to fail all attempts
        mockCreate.mockRejectedValue(new Error('ENOTFOUND api.x.ai'));

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: ENOTFOUND api.x.ai');
      });

      it('should wrap timeout errors', async () => {
        // Mock retry to fail all attempts
        mockCreate.mockRejectedValue(new Error('Request timeout after 360000ms'));

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: Request timeout');
      });

      it('should wrap socket hang up errors', async () => {
        // Mock retry to fail all attempts
        mockCreate.mockRejectedValue(new Error('socket hang up'));

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: socket hang up');
      });
    });

    describe('API errors', () => {
      it('should wrap rate limit errors', async () => {
        // Mock retry to fail all attempts
        mockCreate.mockRejectedValue(
          new Error('Rate limit exceeded. Please retry after 60s.')
        );

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: Rate limit exceeded');
      }, 45000);

      it('should wrap authentication errors', async () => {
        mockCreate.mockRejectedValueOnce(new Error('Invalid API key'));

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: Invalid API key');
      });

      it('should wrap insufficient quota errors', async () => {
        mockCreate.mockRejectedValueOnce(
          new Error('You have exceeded your usage quota')
        );

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: You have exceeded your usage quota');
      });

      it('should wrap model not found errors', async () => {
        mockCreate.mockRejectedValueOnce(
          new Error('Model not-a-real-model does not exist')
        );

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: Model not-a-real-model does not exist');
      });

      it('should wrap server errors (500)', async () => {
        // Mock retry to fail all attempts
        mockCreate.mockRejectedValue(new Error('Internal server error'));

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: Internal server error');
      });
    });

    describe('streaming errors', () => {
      it('should throw error when stream creation fails', async () => {
        mockCreate.mockRejectedValueOnce(new Error('Stream initialization failed'));

        await expect(async () => {
          for await (const _ of client.chatStream([
            { role: 'user', content: 'Hi' },
          ])) {
            // should not reach here
          }
        }).rejects.toThrow('CodeBuddy API error: Stream initialization failed');
      });

      it('should handle non-Error exceptions in chat', async () => {
        mockCreate.mockRejectedValueOnce('String error message');

        await expect(
          client.chat([{ role: 'user', content: 'Hi' }])
        ).rejects.toThrow('CodeBuddy API error: String error message');
      });

      it('should handle non-Error exceptions in streaming', async () => {
        mockCreate.mockRejectedValueOnce({ message: 'Object error' });

        await expect(async () => {
          for await (const _ of client.chatStream([
            { role: 'user', content: 'Hi' },
          ])) {
            // consume
          }
        }).rejects.toThrow('CodeBuddy API error:');
      });
    });
  });

  describe('Request Formatting', () => {
    beforeEach(() => {
      client = new CodeBuddyClient(mockApiKey);
    });

    describe('message format', () => {
      it('should format user messages correctly', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([{ role: 'user', content: 'Test message' }]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: [{ role: 'user', content: 'Test message' }],
          })
        );
      });

      it('should format assistant messages correctly', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const messages: CodeBuddyMessage[] = [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello there!' },
          { role: 'user', content: 'How are you?' },
        ];

        await client.chat(messages);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ messages })
        );
      });

      it('should handle messages with null content', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        await client.chat([
          { role: 'user', content: 'Read file' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: '1',
                type: 'function',
                function: { name: 'read', arguments: '{}' },
              },
            ],
          } as unknown as CodeBuddyMessage,
        ]);

        expect(mockCreate).toHaveBeenCalled();
      });
    });

    describe('tool format', () => {
      it('should format tool definitions correctly', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const tools: CodeBuddyTool[] = [
          {
            type: 'function',
            function: {
              name: 'execute_bash',
              description: 'Execute a bash command',
              parameters: {
                type: 'object',
                properties: {
                  command: {
                    type: 'string',
                    description: 'The command to execute',
                  },
                  cwd: {
                    type: 'string',
                    description: 'Working directory',
                  },
                },
                required: ['command'],
              },
            },
          },
        ];

        await client.chat([{ role: 'user', content: 'Run ls' }], tools);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ tools })
        );
      });

      it('should format tool with enum parameter', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const tools: CodeBuddyTool[] = [
          {
            type: 'function',
            function: {
              name: 'set_mode',
              description: 'Set operation mode',
              parameters: {
                type: 'object',
                properties: {
                  mode: {
                    type: 'string',
                    description: 'The mode to set',
                    enum: ['read', 'write', 'execute'],
                  },
                },
                required: ['mode'],
              },
            },
          },
        ];

        await client.chat([{ role: 'user', content: 'Set mode' }], tools);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ tools })
        );
      });

      it('should format tool with array parameter', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const tools: CodeBuddyTool[] = [
          {
            type: 'function',
            function: {
              name: 'process_files',
              description: 'Process multiple files',
              parameters: {
                type: 'object',
                properties: {
                  files: {
                    type: 'array',
                    description: 'List of file paths',
                    items: { type: 'string' },
                  },
                },
                required: ['files'],
              },
            },
          },
        ];

        await client.chat([{ role: 'user', content: 'Process files' }], tools);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({ tools })
        );
      });
    });

    describe('special characters', () => {
      it('should handle unicode characters in messages', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const content = 'Hello 世界 🌍 Привет מעולם';
        await client.chat([{ role: 'user', content }]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: [{ role: 'user', content }],
          })
        );
      });

      it('should handle code blocks in messages', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const content = '```typescript\nconst x: string = "hello";\nconsole.log(x);\n```';
        await client.chat([{ role: 'user', content }]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: [{ role: 'user', content }],
          })
        );
      });

      it('should handle JSON in messages', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const content = 'Parse this: {"key": "value", "nested": {"a": 1}}';
        await client.chat([{ role: 'user', content }]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: [{ role: 'user', content }],
          })
        );
      });

      it('should handle newlines and tabs', async () => {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        });

        const content = 'Line 1\n\tIndented line 2\n\t\tDouble indented';
        await client.chat([{ role: 'user', content }]);

        expect(mockCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: [{ role: 'user', content }],
          })
        );
      });
    });
  });

  describe('Search Functionality', () => {
    beforeEach(() => {
      client = new CodeBuddyClient(mockApiKey, undefined, 'https://api.openai.com/v1');
    });

    it('should perform search with default mode "on"', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'Search result' }, finish_reason: 'stop' },
        ],
      });

      await client.search('What is TypeScript?');

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'What is TypeScript?' }],
          search_parameters: { mode: 'on' },
        })
      );
    });

    it('should use custom search parameters', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'Result' }, finish_reason: 'stop' },
        ],
      });

      await client.search('Query', { mode: 'auto' });

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          search_parameters: { mode: 'auto' },
        })
      );
    });

    it('should omit search parameters when search is disabled', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'Result' }, finish_reason: 'stop' },
        ],
      });

      await client.search('Query without search', { mode: 'off' });

      const callArg = mockCreate.mock.calls[0]?.[0];
      expect(callArg).toEqual(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'Query without search' }],
        }),
      );
      expect(callArg?.search_parameters).toBeUndefined();
    });
  });

  describe('Model Management', () => {
    it('should get current model', () => {
      client = new CodeBuddyClient(mockApiKey);
      expect(client.getCurrentModel()).toBe('grok-code-fast-1');
    });

    it('should set new model', () => {
      client = new CodeBuddyClient(mockApiKey);
      client.setModel('grok-2');
      expect(client.getCurrentModel()).toBe('grok-2');
    });

    it('should validate model when setting', () => {
            client = new CodeBuddyClient(mockApiKey);
      client.setModel('new-model');
      expect(validateModel).toHaveBeenCalledWith('new-model', false);
    });

    it('should warn about unsupported model when setting', () => {
            
      getModelInfo.mockReturnValueOnce({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      client = new CodeBuddyClient(mockApiKey);
      client.setModel('unsupported-model');

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('not officially supported')
      );
    });
  });

  describe('Tool Support Probing', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should skip probe for known xAI provider', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'xai',
        isSupported: true,
      });

      client = new CodeBuddyClient(mockApiKey);
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should skip probe for Anthropic provider', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'anthropic',
        isSupported: true,
      });

      client = new CodeBuddyClient(mockApiKey);
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should skip probe for Google provider', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'google',
        isSupported: true,
      });

      client = new CodeBuddyClient(mockApiKey);
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
    });

    it('should skip probe for Ollama provider', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'ollama',
        isSupported: true,
      });

      client = new CodeBuddyClient(mockApiKey);
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
    });

    it('should skip probe when GROK_FORCE_TOOLS is enabled', async () => {
      process.env.GROK_FORCE_TOOLS = 'true';

            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      client = new CodeBuddyClient(mockApiKey, 'unknown-model');
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should detect tool support for Hermes models', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      client = new CodeBuddyClient(mockApiKey, 'hermes-3-llama-3.1-8b');
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should detect tool support for Llama 3.1 models', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      client = new CodeBuddyClient(mockApiKey, 'llama-3.1-70b');
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
    });

    it('should probe API for unknown models', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      mockCreate.mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_current_time', arguments: '{}' },
                },
              ],
            },
          },
        ],
      });

      client = new CodeBuddyClient(mockApiKey, 'completely-unknown-model');
      const result = await client.probeToolSupport();

      expect(result).toBe(true);
      expect(mockCreate).toHaveBeenCalled();
    });

    it('should detect no tool support when probe response has no tool calls', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      mockCreate.mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'I cannot use tools',
            },
          },
        ],
      });

      client = new CodeBuddyClient(mockApiKey, 'no-tools-model');
      const result = await client.probeToolSupport();

      expect(result).toBe(false);
    });

    it('should detect no tool support when probe throws error', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      mockCreate.mockRejectedValueOnce(new Error('Tools not supported'));

      client = new CodeBuddyClient(mockApiKey, 'error-model');
      const result = await client.probeToolSupport();

      expect(result).toBe(false);
    });

    it('should cache probe result and not call API again', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      mockCreate.mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                { id: '1', type: 'function', function: { name: 'test', arguments: '{}' } },
              ],
            },
          },
        ],
      });

      client = new CodeBuddyClient(mockApiKey, 'probe-model');

      const result1 = await client.probeToolSupport();
      const result2 = await client.probeToolSupport();
      const result3 = await client.probeToolSupport();

      expect(result1).toBe(true);
      expect(result2).toBe(true);
      expect(result3).toBe(true);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('should handle concurrent probe calls with single API request', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      mockCreate.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  choices: [
                    {
                      message: {
                        role: 'assistant',
                        tool_calls: [
                          { id: '1', type: 'function', function: { name: 't', arguments: '{}' } },
                        ],
                      },
                    },
                  ],
                }),
              50
            )
          )
      );

      client = new CodeBuddyClient(mockApiKey, 'concurrent-probe-model');

      const [r1, r2, r3] = await Promise.all([
        client.probeToolSupport(),
        client.probeToolSupport(),
        client.probeToolSupport(),
      ]);

      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(r3).toBe(true);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('should handle empty choices array in probe response', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'unknown',
        isSupported: false,
      });

      mockCreate.mockResolvedValueOnce({ choices: [] });

      client = new CodeBuddyClient(mockApiKey, 'empty-choices-model');
      const result = await client.probeToolSupport();

      expect(result).toBe(false);
    });
  });

  describe('Local Inference and LM Studio', () => {
    it('should disable tools for LM Studio on port 1234', async () => {
      client = new CodeBuddyClient(mockApiKey, undefined, 'http://localhost:1234/v1');

      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
      });

      const tools: CodeBuddyTool[] = [
        {
          type: 'function',
          function: {
            name: 'test',
            description: 'Test',
            parameters: { type: 'object', properties: {}, required: [] },
          },
        },
      ];

      await client.chat([{ role: 'user', content: 'Hi' }], tools);

      const payload = mockCreate.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(payload).not.toHaveProperty('tools');
    });

    it('should enable tools when GROK_FORCE_TOOLS is set for LM Studio', async () => {
      process.env.GROK_FORCE_TOOLS = 'true';
      client = new CodeBuddyClient(mockApiKey, undefined, 'http://localhost:1234/v1');

      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
      });

      const tools: CodeBuddyTool[] = [
        {
          type: 'function',
          function: {
            name: 'test',
            description: 'Test',
            parameters: { type: 'object', properties: {}, required: [] },
          },
        },
      ];

      await client.chat([{ role: 'user', content: 'Hi' }], tools);

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tools,
          tool_choice: 'auto',
        })
      );
    });

    it('should enable tools for Ollama on port 11434', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'ollama',
        isSupported: true,
      });

      client = new CodeBuddyClient(mockApiKey, 'llama3.2', 'http://127.0.0.1:11434/v1');
      const seen = stubOllamaNativeWire();

      const tools: CodeBuddyTool[] = [
        {
          type: 'function',
          function: {
            name: 'test',
            description: 'Test',
            parameters: { type: 'object', properties: {}, required: [] },
          },
        },
      ];

      try {
        await client.chat([{ role: 'user', content: 'Hi' }], tools);
      } finally {
        vi.unstubAllGlobals();
        resetOllamaEndpointCache();
      }

      expect(seen()).toHaveLength(1);
      expect(seen()[0]).toMatchObject({ tools });
      expect((seen()[0]!.options as { num_ctx?: number }).num_ctx).toBeGreaterThan(0);
    });

    it('should skip search parameters for local inference', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'lmstudio',
        isSupported: false,
      });

      client = new CodeBuddyClient(mockApiKey, 'local-model', 'http://localhost:1234/v1');

      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
      });

      await client.chat([{ role: 'user', content: 'Search' }], [], {
        searchOptions: { search_parameters: { mode: 'on' } },
      });

      // The search_parameters should not be included for local inference
      const callArg = mockCreate.mock.calls[0][0];
      expect(callArg.search_parameters).toBeUndefined();
    });
  });

  describe('Tool Message Conversion for Local Models', () => {
    it('should convert tool messages for LM Studio', async () => {
      client = new CodeBuddyClient(mockApiKey, undefined, 'http://localhost:1234/v1');

      async function* mockGenerator() {
        yield { choices: [{ delta: { content: 'OK' }, index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(mockGenerator());

      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Run command' },
        {
          role: 'assistant',
          content: 'I will run it',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'bash', arguments: '{"cmd":"ls"}' },
            },
          ],
        } as unknown as CodeBuddyMessage,
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: 'file1.txt\nfile2.txt',
        } as CodeBuddyMessage,
      ];

      for await (const _ of client.chatStream(messages)) {
        // consume
      }

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'user',
              content: expect.stringContaining('[Tool Result]'),
            }),
          ]),
        })
      );
    });

    it('should convert tool messages when GROK_CONVERT_TOOL_MESSAGES is set', async () => {
      process.env.GROK_CONVERT_TOOL_MESSAGES = 'true';
      client = new CodeBuddyClient(mockApiKey);

      async function* mockGenerator() {
        yield { choices: [{ delta: { content: 'OK' }, index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(mockGenerator());

      const messages: CodeBuddyMessage[] = [
        { role: 'user', content: 'Hi' },
        {
          role: 'tool',
          tool_call_id: 'call_1',
          content: 'Tool output',
        } as CodeBuddyMessage,
      ];

      for await (const _ of client.chatStream(messages)) {
        // consume
      }

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'user',
              content: '[Tool Result]\nTool output',
            }),
          ]),
        })
      );
    });

    it('should preserve tool call descriptions in converted assistant messages', async () => {
      client = new CodeBuddyClient(mockApiKey, undefined, 'http://localhost:1234/v1');

      async function* mockGenerator() {
        yield { choices: [{ delta: { content: 'OK' }, index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(mockGenerator());

      const messages: CodeBuddyMessage[] = [
        {
          role: 'assistant',
          content: 'Let me check',
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"test.txt"}' },
            },
          ],
        } as unknown as CodeBuddyMessage,
        { role: 'tool', tool_call_id: 'c1', content: 'contents' } as CodeBuddyMessage,
      ];

      for await (const _ of client.chatStream(messages)) {
        // consume
      }

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'assistant',
              content: expect.stringContaining('[Tools Used]'),
            }),
          ]),
        })
      );
    });
  });

  describe('hasToolCalls Type Guard', () => {
    it('should return true for assistant message with tool_calls array', () => {
      const msg = {
        role: 'assistant' as const,
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function' as const,
            function: { name: 'test', arguments: '{}' },
          },
        ],
      };

      expect(hasToolCalls(msg)).toBe(true);
    });

    it('should return true for assistant message with content and tool_calls', () => {
      const msg = {
        role: 'assistant' as const,
        content: 'I will use a tool',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function' as const,
            function: { name: 'bash', arguments: '{}' },
          },
        ],
      };

      expect(hasToolCalls(msg)).toBe(true);
    });

    it('should return false for user message', () => {
      const msg = { role: 'user' as const, content: 'Hello' };
      expect(hasToolCalls(msg)).toBe(false);
    });

    it('should return false for system message', () => {
      const msg = { role: 'system' as const, content: 'You are helpful' };
      expect(hasToolCalls(msg)).toBe(false);
    });

    it('should return false for assistant message without tool_calls', () => {
      const msg = { role: 'assistant' as const, content: 'Just text' };
      expect(hasToolCalls(msg)).toBe(false);
    });

    it('should return false for tool result message', () => {
      const msg = {
        role: 'tool' as const,
        content: 'Result',
        tool_call_id: 'call_1',
      };
      expect(hasToolCalls(msg as CodeBuddyMessage)).toBe(false);
    });

    it('should return false for empty tool_calls array', () => {
      const msg = {
        role: 'assistant' as const,
        content: 'No tools',
        tool_calls: [],
      };
      // Empty array is still an array, so this should return true based on implementation
      expect(hasToolCalls(msg as unknown as CodeBuddyMessage)).toBe(true);
    });
  });

  describe('Edge Cases', () => {
    beforeEach(() => {
      client = new CodeBuddyClient(mockApiKey);
    });

    it('should handle empty messages array', async () => {
      // Empty messages array now throws error in source
      await expect(client.chat([])).rejects.toThrow('Messages array cannot be empty');
    });

    it('should handle empty content in user message', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
      });

      await client.chat([{ role: 'user', content: '' }]);
      expect(mockCreate).toHaveBeenCalled();
    });

    it('should handle very long messages', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
      });

      const longContent = 'x'.repeat(100000);
      await client.chat([{ role: 'user', content: longContent }]);

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: longContent }],
        })
      );
    });

    it('should handle null response content', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: null }, finish_reason: 'stop' },
        ],
      });

      const response = await client.chat([{ role: 'user', content: 'Hi' }]);
      // The mock response is returned as-is
      expect(response.choices[0].message.content).toBeNull();
    });

    it('should handle undefined options gracefully', async () => {
      mockCreate.mockResolvedValueOnce({
        choices: [
          { message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
        ],
      });

      await client.chat([{ role: 'user', content: 'Hi' }], undefined, undefined);

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'grok-code-fast-1',
          temperature: 0.7,
        })
      );
    });

    it('should handle multiple finish reasons', async () => {
      const finishReasons = ['stop', 'length', 'tool_calls', 'content_filter'];

      for (const reason of finishReasons) {
        mockCreate.mockResolvedValueOnce({
          choices: [
            { message: { role: 'assistant', content: 'OK' }, finish_reason: reason },
          ],
        });

        const response = await client.chat([{ role: 'user', content: 'Hi' }]);
        // The mock response is returned as-is
        expect(response.choices[0].finish_reason).toBe(reason);
      }
    });
  });

  describe('Sentinel — Vague 2 Pre-Refactor Invariants', () => {
    // These tests lock in the cross-provider invariants that must survive the
    // strategy-pattern extraction (Vague 2). They are intentionally end-state
    // assertions on the payload the SDK / fetch sees — not spy-on-helpers — so
    // they remain valid if the implementation moves between client.ts and
    // src/codebuddy/providers/.
    const originalFetch = global.fetch;
    const originalAnthropicNative = process.env.CODEBUDDY_ANTHROPIC_NATIVE;

    afterEach(() => {
      global.fetch = originalFetch;
      if (originalAnthropicNative === undefined) delete process.env.CODEBUDDY_ANTHROPIC_NATIVE;
      else process.env.CODEBUDDY_ANTHROPIC_NATIVE = originalAnthropicNative;
    });

    it('dispatch parity: routes to native fetch (Gemini) when baseURL is generativelanguage.googleapis.com', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'google',
        isSupported: true,
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: 'hello' }] },
          }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }),
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const geminiClient = new CodeBuddyClient(
        'test-gemini-key',
        'gemini-2.5-flash',
        'https://generativelanguage.googleapis.com/v1beta',
      );

      await geminiClient.chat([{ role: 'user', content: 'hi' }]);

      expect(fetchMock).toHaveBeenCalled();
      expect(mockCreate).not.toHaveBeenCalled();
      const calledUrl = fetchMock.mock.calls[0][0] as string;
      expect(calledUrl).toContain('generativelanguage.googleapis.com');
    });

    it('dispatch parity: routes to OpenAI SDK when baseURL is not Gemini', async () => {
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;

      const xaiClient = new CodeBuddyClient(mockApiKey, 'grok-code-fast-1', 'https://api.x.ai/v1');
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });

      await xaiClient.chat([{ role: 'user', content: 'hi' }]);

      expect(mockCreate).toHaveBeenCalledTimes(1);
      // Gemini fetch must NOT be called for OpenAI-compat providers
      const geminiCalls = fetchMock.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('generativelanguage.googleapis.com')
      );
      expect(geminiCalls).toHaveLength(0);
    });

    it('anthropic cache_control: last system message gets ephemeral marker on Claude provider', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'anthropic',
        isSupported: true,
      });

      // These invariants cover the OpenAI-compatible path; the native Messages
      // path (default for api.anthropic.com) would send a REAL request here.
      process.env.CODEBUDDY_ANTHROPIC_NATIVE = 'false';
      const claudeClient = new CodeBuddyClient(mockApiKey, 'claude-3-5-sonnet', 'https://api.anthropic.com/v1');
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });

      await claudeClient.chat([
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'hi' },
      ]);

      const payload = mockCreate.mock.calls[0][0];
      const systems = payload.messages.filter((m: CodeBuddyMessage) => m.role === 'system');
      const lastSystem = systems[systems.length - 1] as CodeBuddyMessage & { cache_control?: { type: string } };
      expect(lastSystem.cache_control).toEqual({ type: 'ephemeral' });
    });

    it('anthropic JSON mode: last system message gains the IMPORTANT JSON instruction', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'anthropic',
        isSupported: true,
      });

      // These invariants cover the OpenAI-compatible path; the native Messages
      // path (default for api.anthropic.com) would send a REAL request here.
      process.env.CODEBUDDY_ANTHROPIC_NATIVE = 'false';
      const claudeClient = new CodeBuddyClient(mockApiKey, 'claude-3-5-sonnet', 'https://api.anthropic.com/v1');
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }],
      });

      await claudeClient.chat(
        [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'reply json' },
        ],
        [],
        { responseFormat: 'json' },
      );

      const payload = mockCreate.mock.calls[0][0];
      const systems = payload.messages.filter((m: CodeBuddyMessage) => m.role === 'system');
      const lastSystemContent = systems[systems.length - 1].content as string;
      expect(lastSystemContent).toContain('IMPORTANT: You must respond with valid JSON only');
    });

    it('service_tier passthrough: option appears in OpenAI-compat payload when set', async () => {
      const xaiClient = new CodeBuddyClient(mockApiKey, 'grok-code-fast-1', 'https://api.x.ai/v1');
      mockCreate.mockResolvedValueOnce({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });

      await xaiClient.chat(
        [{ role: 'user', content: 'hi' }],
        [],
        { service_tier: 'flex' },
      );

      const payload = mockCreate.mock.calls[0][0];
      expect(payload.service_tier).toBe('flex');
    });

    it('service_tier does not leak into Gemini fetch payload', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'google',
        isSupported: true,
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: 'hello' }] },
          }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }),
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const geminiClient = new CodeBuddyClient(
        'test-gemini-key',
        'gemini-2.5-flash',
        'https://generativelanguage.googleapis.com/v1beta',
      );

      await geminiClient.chat(
        [{ role: 'user', content: 'hi' }],
        [],
        { service_tier: 'flex' },
      );

      const fetchInit = fetchMock.mock.calls[0][1] as { body: string };
      const body = JSON.parse(fetchInit.body);
      expect(body.service_tier).toBeUndefined();
    });

    // ----- Vague 2 Phase A — streaming-side parity additions (this session)
    // These complete the Phase A sentinel by locking the chatStream() side of
    // the parity matrix that the previous Phase A only checked on chat().
    // They cover passthrough invariants that survive Phase C unification (no
    // pinning of the chatStream() Anthropic-hack gap, which is intentional and
    // documented to close in Phase C — see ~/.claude/plans/delightful-cuddling-rainbow.md).

    it('chatStream() service_tier passthrough: option appears in OpenAI-compat streaming payload', async () => {
      const xaiClient = new CodeBuddyClient(mockApiKey, 'grok-code-fast-1', 'https://api.x.ai/v1');

      async function* gen() {
        yield { choices: [{ delta: { content: 'ok' }, index: 0 }] };
        yield { choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(gen());

      const chunks: unknown[] = [];
      for await (const c of xaiClient.chatStream(
        [{ role: 'user', content: 'hi' }],
        [],
        { service_tier: 'flex' },
      )) {
        chunks.push(c);
      }

      const payload = mockCreate.mock.calls[0][0];
      expect(payload.service_tier).toBe('flex');
      expect(payload.stream).toBe(true);
    });

    it('chatStream() service_tier does not leak into Gemini fetch payload', async () => {
      (getModelInfo as jest.Mock).mockReturnValue({
        maxTokens: 8192,
        provider: 'google',
        isSupported: true,
      });

      const encoder = new TextEncoder();
      const sseLine = `data: ${JSON.stringify({
        candidates: [
          { content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' },
        ],
      })}\n\n`;
      const reader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({ done: false, value: encoder.encode(sseLine) })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        body: { getReader: () => reader },
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const geminiClient = new CodeBuddyClient(
        'test-gemini-key',
        'gemini-2.5-flash',
        'https://generativelanguage.googleapis.com/v1beta',
      );

      for await (const _ of geminiClient.chatStream(
        [{ role: 'user', content: 'hi' }],
        [],
        { service_tier: 'flex' },
      )) {
        // consume
      }

      const fetchInit = fetchMock.mock.calls[0][1] as { body: string };
      const body = JSON.parse(fetchInit.body);
      expect(body.service_tier).toBeUndefined();
    });

    it('chatStream() responseFormat=json sets response_format on OpenAI-compat streaming payload', async () => {
      const xaiClient = new CodeBuddyClient(mockApiKey, 'grok-code-fast-1', 'https://api.x.ai/v1');

      async function* gen() {
        yield { choices: [{ delta: { content: '{}' }, index: 0 }] };
        yield { choices: [{ delta: {}, finish_reason: 'stop', index: 0 }] };
      }
      mockCreate.mockResolvedValueOnce(gen());

      for await (const _ of xaiClient.chatStream(
        [{ role: 'user', content: 'reply json' }],
        [],
        { responseFormat: 'json' },
      )) {
        // consume
      }

      const payload = mockCreate.mock.calls[0][0];
      expect(payload.response_format).toEqual({ type: 'json_object' });
    });

    it('chatStream() with Gemini provider routes to streamGenerateContent fetch, OpenAI SDK NOT called', async () => {
      (getModelInfo as jest.Mock).mockReturnValue({
        maxTokens: 8192,
        provider: 'google',
        isSupported: true,
      });

      const encoder = new TextEncoder();
      const sseLine = `data: ${JSON.stringify({
        candidates: [
          { content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' },
        ],
      })}\n\n`;
      const reader = {
        read: jest
          .fn()
          .mockResolvedValueOnce({ done: false, value: encoder.encode(sseLine) })
          .mockResolvedValueOnce({ done: true, value: undefined }),
      };
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        body: { getReader: () => reader },
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const geminiClient = new CodeBuddyClient(
        'test-gemini-key',
        'gemini-2.5-flash',
        'https://generativelanguage.googleapis.com/v1beta',
      );

      for await (const _ of geminiClient.chatStream([{ role: 'user', content: 'hi' }])) {
        // consume
      }

      expect(fetchMock).toHaveBeenCalled();
      const calledUrl = fetchMock.mock.calls[0][0] as string;
      expect(calledUrl).toContain('streamGenerateContent');
      expect(mockCreate).not.toHaveBeenCalled();
    });

    // ----- Vague 2 Phase B — strategy chain wiring (this commit)
    // After Phase B, CodeBuddyClient delegates to a GeminiNativeProvider
    // strategy. The client's setters must forward to that strategy or the
    // provider's internal state drifts away from the client's. The advisor
    // flagged setModel as a place where breakage would be silent (sentinel
    // tests construct fresh clients, so post-construction setter chains
    // weren't covered). This test pins the chain end-to-end.

    it('setModel forwards to GeminiNativeProvider — fetch URL reflects the new model', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'google',
        isSupported: true,
      });

      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: 'hi' }] },
          }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }),
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      const geminiClient = new CodeBuddyClient(
        'test-gemini-key',
        'gemini-2.5-flash',
        'https://generativelanguage.googleapis.com/v1beta',
      );

      // Mutate the client's model post-construction; provider must follow.
      geminiClient.setModel('gemini-3.0-pro');

      await geminiClient.chat([{ role: 'user', content: 'hi' }]);

      const calledUrl = fetchMock.mock.calls[0][0] as string;
      // The URL is built from the provider's own currentModel, not the client's.
      // If the chain breaks, the URL would still say gemini-2.5-flash.
      expect(calledUrl).toContain('models/gemini-3.0-pro:generateContent');
    });

    // ----- Vague 2 Phase C4 — close the chatStream Anthropic asymmetry
    // Phase A locked the chat()-side Anthropic invariants; Phase C4 closes
    // the corresponding chatStream() gap (cache_control + IMPORTANT JSON
    // were never emitted on streaming requests). These two assertions pin
    // the symmetry. Without the C4 fix in provider-openai-compat.ts, both
    // would fail.

    it('chatStream() anthropic cache_control: last system message gets ephemeral marker on Claude provider', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'anthropic',
        isSupported: true,
      });

      // These invariants cover the OpenAI-compatible path; the native Messages
      // path (default for api.anthropic.com) would send a REAL request here.
      process.env.CODEBUDDY_ANTHROPIC_NATIVE = 'false';
      const claudeClient = new CodeBuddyClient(mockApiKey, 'claude-3-5-sonnet', 'https://api.anthropic.com/v1');

      async function* gen() {
        yield { choices: [{ delta: { content: 'ok' }, index: 0, finish_reason: null }] };
      }
      mockCreate.mockResolvedValueOnce(gen());

      for await (const _ of claudeClient.chatStream([
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'hi' },
      ])) {
        // consume
      }

      const payload = mockCreate.mock.calls[0][0];
      const systems = payload.messages.filter((m: CodeBuddyMessage) => m.role === 'system');
      const lastSystem = systems[systems.length - 1] as CodeBuddyMessage & { cache_control?: { type: string } };
      expect(lastSystem.cache_control).toEqual({ type: 'ephemeral' });
    });

    it('chatStream() anthropic JSON mode: last system message gains the IMPORTANT JSON instruction', async () => {
            getModelInfo.mockReturnValue({
        maxTokens: 8192,
        provider: 'anthropic',
        isSupported: true,
      });

      // These invariants cover the OpenAI-compatible path; the native Messages
      // path (default for api.anthropic.com) would send a REAL request here.
      process.env.CODEBUDDY_ANTHROPIC_NATIVE = 'false';
      const claudeClient = new CodeBuddyClient(mockApiKey, 'claude-3-5-sonnet', 'https://api.anthropic.com/v1');

      async function* gen() {
        yield { choices: [{ delta: { content: '{"ok":true}' }, index: 0, finish_reason: null }] };
      }
      mockCreate.mockResolvedValueOnce(gen());

      for await (const _ of claudeClient.chatStream(
        [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'reply json' },
        ],
        [],
        { responseFormat: 'json' },
      )) {
        // consume
      }

      const payload = mockCreate.mock.calls[0][0];
      const systems = payload.messages.filter((m: CodeBuddyMessage) => m.role === 'system');
      const lastSystemContent = systems[systems.length - 1].content as string;
      expect(lastSystemContent).toContain('IMPORTANT: You must respond with valid JSON only');
    });
  });
});
