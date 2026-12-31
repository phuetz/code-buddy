import { anthropicRejectsSampling } from '../../providers/anthropic-compat.js';
import { modelFetch } from '../../providers/model-egress.js';
import { AnthropicAdvisor, advisorCostParts, advisorHeartbeats } from './anthropic-advisor.js';
import Anthropic from '@anthropic-ai/sdk';
import type { ChatCompletionChunk } from 'openai/resources/chat';
import type { Provider } from './provider-interface.js';
import type { ChatOptions, CodeBuddyMessage, CodeBuddyResponse, CodeBuddyTool } from '../client.js';
import { getExtendedThinking } from '../../agent/extended-thinking.js';
import { getAnthropicCapabilities } from '../../config/model-tools.js';
import { logger } from '../../utils/logger.js';
import { measureAnthropicRequest, type AnthropicCacheDiagnostic, type AnthropicCacheRequest } from './anthropic-cache-diagnostics.js';
import {
  anthropicAssistant, anthropicFinishReason, normalizeAnthropicUsage, toAnthropicMessages, toAnthropicTools,
  type AnthropicContentBlock, type AnthropicUsage,
} from './anthropic-message-codec.js';

export function isDirectAnthropic(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return url.protocol === 'https:' && url.hostname === 'api.anthropic.com' &&
      (!url.port || url.port === '443') && /^\/(?:v1\/?)?$/.test(url.pathname);
  } catch { return false; }
}

export interface AnthropicMessagesProviderOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  defaultMaxTokens: number;
}

export class AnthropicMessagesProvider implements Provider {
  private readonly client: Anthropic;
  private model: string;
  private advisor = new AnthropicAdvisor();
  private hits = 0;
  private misses = 0;
  private readonly diagnostics: AnthropicCacheDiagnostic[] = [];
  private readonly requests = new WeakMap<object, AnthropicCacheRequest>();

  constructor(private readonly options: AnthropicMessagesProviderOptions) {
    this.model = options.model;
    this.client = new Anthropic({
      apiKey: options.apiKey,
      timeout: 600_000,
      // The SDK appends /v1/messages itself.
      baseURL: options.baseURL.replace(/\/v1\/?$/, '').replace(/\/$/, ''),
      fetch: async (url, init) => {
        const measurement = measureAnthropicRequest(String(init?.body));
        this.recordDiagnostic(measurement);
        const response = await modelFetch(url, init as RequestInit);
        this.requests.set(response, measurement);
        return response;
      },
    });
  }

  resetConversation(): void { this.advisor = new AnthropicAdvisor(); }

  /** Output asked when a call names none. */
  setDefaultMaxTokens(value: number): void {
    this.options.defaultMaxTokens = value;
  }

  setModel(model: string): void { this.model = model; }

  getCacheDiagnostics(): AnthropicCacheDiagnostic[] { return structuredClone(this.diagnostics); }

  private recordDiagnostic(event: AnthropicCacheDiagnostic): void {
    this.diagnostics.push(event);
    if (this.diagnostics.length > 40) this.diagnostics.shift();
    if (process.env.CACHE_TRACE === 'true' || process.env.CACHE_TRACE === '1') {
      logger.info('Anthropic prompt cache', { ...event });
    }
  }

  private recordResponse(response: { headers: { get(name: string): string | null } }, id: string, model: string, usage: AnthropicUsage): void {
    const request = this.requests.get(response);
    if (!request) return;
    this.recordDiagnostic({ kind: 'response', bodySha256: request.bodySha256,
      requestId: response.headers.get('request-id'), responseId: id, model, usage: normalizeAnthropicUsage(usage) });
  }

  getPromptCacheStats(): { hits: number; misses: number; hitRatio: number } {
    return { hits: this.hits, misses: this.misses, hitRatio: this.hits / (this.hits + this.misses || 1) };
  }

  private recordUsage(usage: AnthropicUsage): void {
    if ((usage.cache_read_input_tokens ?? 0) > 0) this.hits++;
    else this.misses++;
  }

  private buildRequest(messages: CodeBuddyMessage[], tools: CodeBuddyTool[], opts: ChatOptions, stream: boolean) {
    const model = opts.model ?? this.model;
    const capabilities = getAnthropicCapabilities(model, this.options.baseURL);
    const converted = toAnthropicMessages(messages, capabilities.midConversationSystem);
    if (opts.responseFormat === 'json') converted.system.push({ type: 'text', text: 'Respond with a valid JSON object only.' });
    const manualThinking = getExtendedThinking().getThinkingConfig().thinking;
    const thinking = manualThinking && capabilities.adaptiveThinking ? { type: 'adaptive' } : manualThinking;
    const maxTokens = opts.maxTokens ?? this.options.defaultMaxTokens;
    if (manualThinking && !capabilities.adaptiveThinking && (manualThinking.budget_tokens < 1024 || manualThinking.budget_tokens >= maxTokens)) {
      throw new Error('Anthropic thinking budget must be at least 1024 and smaller than maxTokens');
    }
    const advisor = !opts.skipAdvisor && isDirectAnthropic(this.options.baseURL) ? this.advisor.prepare(messages, tools, opts.model ?? this.model) : undefined;
    const boundThinking = advisor?.historical && (thinking || converted.messages.some(message =>
      message.content.some(block => block.type === 'thinking' || block.type === 'redacted_thinking')))
      ? { ...(thinking ?? { type: 'disabled' }), block_binding: { prefix_mismatch_behavior: advisor.cfg.binding_mismatch_behavior } }
      : undefined;
    const wireTools: unknown[] = toAnthropicTools(advisor?.tools ?? tools);
    if (advisor?.tool) wireTools.push(advisor.tool);
    const body = {
      model,
      max_tokens: maxTokens,
      ...(wireTools.length ? { tools: wireTools, ...(!advisor ? { tool_choice: { type: opts.tool_choice === 'required' ? 'any' : opts.tool_choice ?? 'auto' } } : {}) } : {}),
      ...converted,
      ...(thinking ? { thinking } : opts.temperature !== undefined && !anthropicRejectsSampling(model)
        ? { temperature: opts.temperature } : {}),
      ...(manualThinking && capabilities.adaptiveThinking ? { output_config: { effort:
        manualThinking.budget_tokens <= 2048 ? 'low' : manualThinking.budget_tokens <= 4096 ? 'medium' : 'high' } } : {}),
      ...(boundThinking ? { thinking: boundThinking } : {}),
      stream,
      // One explicit stable boundary plus automatic history caching: two slots.
      cache_control: { type: 'ephemeral' },
    };
    return { body, advisor };
  }

  async chat(messages: CodeBuddyMessage[], tools: CodeBuddyTool[] = [], opts: ChatOptions = {}): Promise<CodeBuddyResponse> {
    const { body, advisor } = this.buildRequest(messages, tools, opts, false);
    const { data: response, response: httpResponse } = await this.client.messages.create(body as unknown as Anthropic.MessageCreateParamsNonStreaming,
      { ...(advisor ? { headers: advisor.headers } : {}), signal: opts.signal, ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}) }).withResponse();
    this.advisor.observe(response.content as unknown as AnthropicContentBlock[]);
    this.recordUsage(response.usage);
    this.recordResponse(httpResponse, response.id, response.model, response.usage);
    return {
      model: response.model,
      truncated: response.stop_reason === 'max_tokens',
      choices: [{ message: { ...anthropicAssistant(response.content as unknown as AnthropicContentBlock[]),
        ...(advisor ? { anthropic_advisor_state: this.advisor.snapshot() } : {}) },
        finish_reason: anthropicFinishReason(response.stop_reason) }],
      usage: { ...normalizeAnthropicUsage(response.usage), ...(advisor ? { costParts: advisorCostParts(response.usage, response.model, advisor.cfg) } : {}) },
    };
  }

  async *chatStream(messages: CodeBuddyMessage[], tools: CodeBuddyTool[] = [], opts: ChatOptions = {}): AsyncGenerator<ChatCompletionChunk> {
    const { body, advisor } = this.buildRequest(messages, tools, opts, true);
    const metrics = opts.turnMetrics;
    const metricTurn = metrics?.recorder.startTurn('anthropic', body.model);
    const { data: stream, response: httpResponse } = await this.client.messages.create(body as unknown as Anthropic.MessageCreateParamsStreaming,
      { ...(advisor ? { headers: advisor.headers } : {}), signal: opts.signal, ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}) }).withResponse();
    const content: AnthropicContentBlock[] = [];
    const json = new Map<number, string>();
    const toolIndices = new Map<number, number>();
    let usage: AnthropicUsage = {};
    let id = '';
    let model = body.model;
    let finishReason = 'stop';
    let stopped = false;
    let first = true;
    const chunk = (delta: Record<string, unknown>, finish: string | null = null): ChatCompletionChunk => ({
      id, model, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
      choices: [{ index: 0, delta, finish_reason: finish as ChatCompletionChunk.Choice['finish_reason'], logprobs: null }],
    });
    try {
      for await (const event of advisorHeartbeats(stream, advisor?.cfg.heartbeat_ms)) {
        if (event === null) { yield chunk({}); continue; }
        if (first) { if (metricTurn) metrics?.recorder.markFirstChunk(metricTurn); first = false; }
        if (event.type === 'message_start') {
          id = event.message.id;
          model = event.message.model;
          usage = { ...event.message.usage };
          yield chunk({ role: 'assistant' });
        } else if (event.type === 'content_block_start') {
          const block = structuredClone(event.content_block) as unknown as AnthropicContentBlock;
          content[event.index] = block;
          if (block.type === 'tool_use') {
            const index = toolIndices.size;
            toolIndices.set(event.index, index);
            yield chunk({ tool_calls: [{ index, id: block.id, type: 'function', function: { name: block.name, arguments: '' } }] });
          } else if (block.type === 'text' && block.text) yield chunk({ content: block.text });
        } else if (event.type === 'content_block_delta') {
          const block = content[event.index];
          if (!block) throw new Error('Anthropic stream delta without a content block');
          const delta = event.delta;
          if (delta.type === 'text_delta') {
            block.text = String(block.text ?? '') + delta.text;
            yield chunk({ content: delta.text });
          } else if (delta.type === 'thinking_delta') {
            block.thinking = String(block.thinking ?? '') + delta.thinking;
            yield chunk({ reasoning_content: delta.thinking });
          } else if (delta.type === 'signature_delta') {
            block.signature = String(block.signature ?? '') + delta.signature;
          } else if (delta.type === 'input_json_delta' && block.type === 'tool_use') {
            json.set(event.index, (json.get(event.index) ?? '') + delta.partial_json);
            yield chunk({ tool_calls: [{ index: toolIndices.get(event.index), function: { arguments: delta.partial_json } }] });
          } else if (delta.type === 'citations_delta') {
            block.citations = [...(Array.isArray(block.citations) ? block.citations : []), delta.citation];
          }
        } else if (event.type === 'content_block_stop') {
          const block = content[event.index];
          if (block?.type === 'tool_use') {
            // A tool without arguments may stream only empty partial_json deltas: fall back to the start block's input.
            const raw = json.get(event.index);
            if (raw !== undefined && raw.trim() !== '') block.input = JSON.parse(raw);
            else {
              block.input = block.input ?? {};
              yield chunk({ tool_calls: [{ index: toolIndices.get(event.index), function: { arguments: JSON.stringify(block.input) } }] });
            }
          }
        } else if (event.type === 'message_delta') {
          // Counts in message_delta are cumulative, not increments.
          usage = { ...usage, ...event.usage };
          finishReason = anthropicFinishReason(event.delta.stop_reason);
        } else if (event.type === 'message_stop') {
          stopped = true;
          if (metricTurn) metrics?.recorder.markFirstMessage(metricTurn);
          this.advisor.observe(content);
          this.recordUsage(usage);
          this.recordResponse(httpResponse, id, model, usage);
          yield { ...chunk({ anthropic_content: content, ...(advisor ? { anthropic_advisor_state: this.advisor.snapshot() } : {}) }, finishReason), usage: { ...normalizeAnthropicUsage(usage), ...(advisor ? { costParts: advisorCostParts(usage, model, advisor.cfg) } : {}) } };
        }
      }
      if (!stopped) throw new Error('Anthropic stream ended before message_stop');
    } finally {
      stream.controller.abort();
      if (metricTurn) metrics?.recorder.endTurn(metricTurn, { inputTokens: normalizeAnthropicUsage(usage).prompt_tokens, outputTokens: usage.output_tokens });
    }
  }
}
