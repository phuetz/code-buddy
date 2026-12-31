import { modelFetch } from './model-egress.js';
import { fallbackData } from '../config/model-fallbacks.js';
import { getPricingPer1M } from '../config/model-pricing.js';
import { getModelToolConfig, requiresOpenAIResponsesForTools } from '../config/model-tools.js';

/**
 * OpenAI Provider (GPT)
 *
 * LLM provider implementation for OpenAI API.
 * Provides access to GPT-6, GPT-5, GPT-4, and O-series models.
 */

import type { CodeBuddyMessage, CodeBuddyTool } from '../codebuddy/client.js';
import { BaseProvider } from './base-provider.js';
import { getChatGptAuth } from './codex-oauth.js';
import { logger } from '../utils/logger.js';
import type {
  ProviderType,
  ProviderConfig,
  CompletionOptions,
  LLMResponse,
  StreamChunk,
  ToolCall,
  ToolDefinition,
  ProviderFeature,
} from './types.js';

/**
 * Implementation of the OpenAI provider.
 * Uses the official OpenAI SDK.
 */
export class OpenAIProvider extends BaseProvider {
  readonly type: ProviderType = 'openai';
  readonly name = 'GPT (OpenAI)';
  readonly defaultModel = fallbackData.defaults.openai;

  private client: unknown = null;

  /**
   * Initializes the OpenAI provider.
   * Dynamically imports the OpenAI SDK.
   */
  async initialize(config: ProviderConfig): Promise<void> {
    await super.initialize(config);

    let apiKey = config.apiKey;
    if (apiKey === 'oauth' || !apiKey) {
      // ChatGPT subscription auth fallback. NOTE: this points the OAuth
      // token at api.openai.com/v1/chat/completions, which the Codex
      // bearer token does NOT grant access to. For real ChatGPT-quota
      // chat usage, route via baseURL `chatgpt.com/backend-api/codex`
      // (the CodeBuddyClient picks ChatGptResponsesProvider when it sees
      // that baseURL or the `oauth-chatgpt` apiKey sentinel).
      //
      // This branch is kept for back-compat with consumers that still
      // expect a string token in the OpenAI SDK shape (e.g. the legacy
      // BaseProvider chain pre Phase d.23).
      const auth = await getChatGptAuth();
      if (auth?.access_token) {
        apiKey = auth.access_token;
      } else {
        logger.warn(
          'OpenAIProvider: apiKey="oauth" requested but no ChatGPT credentials found. ' +
            'Run `/login chatgpt` (or use ChatGptResponsesProvider directly via baseURL=chatgpt.com/backend-api/codex).',
        );
      }
    }

    const { default: OpenAI } = await import('openai');
    this.client = new OpenAI({
      fetch: modelFetch,
      apiKey: apiKey,
      baseURL: config.baseUrl,
      timeout: config.timeout || 120000,
      maxRetries: config.maxRetries ?? 3,
    });
  }

  /**
   * Sends a completion request to the OpenAI API.
   * Standardizes tool calls and finish reasons.
   */
  async complete(options: CompletionOptions): Promise<LLMResponse> {
    if (!this.client || !this.config) {
      throw new Error('OpenAI provider not initialized. Call initialize() with a valid API key before making requests.');
    }

    const openai = this.client as import('openai').default;
    const messages = this.formatMessages(options);
    const model = this.config.model || this.defaultModel;
    const requestPayload = this.buildRequestPayload(model, messages, options);

    const route = await this.responsesRoute(openai, requestPayload, options);
    if (route) {
      const result = await route.provider.chat(route.messages, route.tools, route.opts);
      const first = result.choices[0];
      if (!first || !result.id) throw new Error('Empty OpenAI Responses result');
      return {
        id: result.id,
        content: first.message.content,
        toolCalls: first.message.tool_calls ?? [],
        finishReason: first.finish_reason as LLMResponse['finishReason'],
        usage: {
          promptTokens: result.usage?.prompt_tokens ?? 0,
          completionTokens: result.usage?.completion_tokens ?? 0,
          totalTokens: result.usage?.total_tokens ?? 0,
        },
        model: result.model ?? model,
        provider: this.type,
      };
    }
    const response = await openai.chat.completions.create(requestPayload);

    const choice = response.choices?.[0];
    if (!choice?.message) {
      throw new Error('OpenAI API returned empty choices');
    }
    return {
      id: response.id,
      content: choice.message.content,
      toolCalls: (choice.message.tool_calls || []).map(tc => {
        // Handle both standard and custom tool call formats
        const func = 'function' in tc ? tc.function : { name: '', arguments: '' };
        return {
          id: tc.id,
          type: 'function' as const,
          function: {
            name: func.name,
            arguments: func.arguments,
          },
        };
      }),
      finishReason: choice.finish_reason as LLMResponse['finishReason'],
      usage: {
        promptTokens: response.usage?.prompt_tokens || 0,
        completionTokens: response.usage?.completion_tokens || 0,
        totalTokens: response.usage?.total_tokens || 0,
      },
      model: response.model,
      provider: this.type,
    };
  }

  /**
   * Streams the response from the OpenAI API.
   * Handles accumulating tool calls (which are streamed in parts).
   * Wrapped with latency tracking for first-token and total streaming time.
   */
  async *stream(options: CompletionOptions): AsyncIterable<StreamChunk> {
    yield* this.trackStreamLatency(this.streamInternal(options));
  }

  /**
   * Internal streaming implementation.
   */
  private async *streamInternal(options: CompletionOptions): AsyncIterable<StreamChunk> {
    if (!this.client || !this.config) {
      throw new Error('OpenAI provider not initialized. Call initialize() with a valid API key before making requests.');
    }

    const openai = this.client as import('openai').default;
    const messages = this.formatMessages(options);
    const model = this.config.model || this.defaultModel;
    const requestPayload = this.buildRequestPayload(model, messages, options);

    const route = await this.responsesRoute(openai, requestPayload, options);
    const stream = route
      ? route.provider.chatStream(route.messages, route.tools, route.opts)
      : await openai.chat.completions.create({ ...requestPayload, stream: true });

    const toolCalls: Map<number, ToolCall> = new Map();

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta;

      if (delta?.content) {
        yield { type: 'content', content: delta.content };
      }

      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const existing = toolCalls.get(tc.index) || {
            id: tc.id || '',
            type: 'function' as const,
            function: { name: '', arguments: '' },
          };

          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.function.name += tc.function.name;
          if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;

          toolCalls.set(tc.index, existing);
          yield { type: 'tool_call', toolCall: existing };
        }
      }

      if (chunk.choices[0]?.finish_reason) {
        yield { type: 'done' };
      }
    }
  }

  /** Share the agent's wire format and SSE parser, including multi-turn tool results. */
  private async responsesRoute(
    client: import('openai').default,
    payload: import('openai').OpenAI.ChatCompletionCreateParamsNonStreaming,
    options: CompletionOptions,
  ) {
    if (!requiresOpenAIResponsesForTools(client.baseURL, payload.model, Boolean(payload.tools?.length))) return;
    const { OpenAICompatProvider } = await import('../codebuddy/providers/provider-openai-compat.js');
    const provider = new OpenAICompatProvider({
      apiKey: client.apiKey,
      baseURL: client.baseURL,
      model: payload.model,
      defaultMaxTokens: payload.max_completion_tokens ?? 4096,
      maxRetries: client.maxRetries,
      getCircuitBreakerConfig: () => undefined,
    });
    return {
      provider,
      messages: payload.messages as CodeBuddyMessage[],
      tools: payload.tools as CodeBuddyTool[],
      opts: {
        signal: AbortSignal.timeout(client.timeout),
        ...(options.forceToolUse ? { tool_choice: 'required' as const } : {}),
      },
    };
  }

  async getModels(): Promise<string[]> {
    return [...fallbackData.offlineProviderModels.openai];
  }

  getPricing(): { input: number; output: number } {
    return getPricingPer1M(this.config?.model ?? this.defaultModel);
  }

  supports(feature: ProviderFeature): boolean {
    switch (feature) {
      case 'vision':
        return true; // Modern GPT models support vision
      case 'json_mode':
        return true;
      default:
        return super.supports(feature);
    }
  }

  private buildRequestPayload(
    model: string,
    messages: ReturnType<OpenAIProvider['formatMessages']>,
    options: CompletionOptions,
  ): import('openai').OpenAI.ChatCompletionCreateParamsNonStreaming {
    const usesReasoningParams = /^(?:o\d|gpt-(?:[5-9]|\d{2,}))/i.test(model);
    const acceptsTemperature = !usesReasoningParams && getModelToolConfig(model).acceptsTemperature !== false;
    const maxTokens = options.maxTokens ?? this.config?.maxTokens ?? 4096;

    return {
      model,
      messages: messages as import('openai').OpenAI.ChatCompletionMessageParam[],
      tools: options.tools ? this.formatTools(options.tools) : undefined,
      ...(acceptsTemperature
        ? { temperature: options.temperature ?? this.config?.temperature ?? 0.7 }
        : {}),
      ...(usesReasoningParams
        ? { max_completion_tokens: maxTokens }
        : { max_tokens: maxTokens }),
    };
  }

  /**
   * Formats internal messages to OpenAI's ChatCompletionMessageParam.
   */
  private formatMessages(options: CompletionOptions): Array<{
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string | null;
    name?: string;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  }> {
    const messages: Array<{
      role: 'system' | 'user' | 'assistant' | 'tool';
      content: string | null;
      name?: string;
      tool_call_id?: string;
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
    }> = [];

    if (options.systemPrompt) {
      messages.push({ role: 'system', content: options.systemPrompt });
    }

    for (const msg of options.messages) {
      messages.push({
        role: msg.role,
        content: msg.content,
        name: msg.name,
        tool_call_id: msg.tool_call_id,
        tool_calls: msg.tool_calls,
      });
    }

    return messages;
  }

  /**
   * Formats tool definitions for OpenAI.
   */
  private formatTools(tools: ToolDefinition[]): Array<{
    type: 'function';
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }> {
    return tools.map(tool => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
  }
}
