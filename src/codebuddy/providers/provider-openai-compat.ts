import { modelFetch } from '../../providers/model-egress.js';
/**
 * OpenAI-compatible provider — Vague 2 Phase C2.
 *
 * Strategy class for every backend reachable through the OpenAI Chat
 * Completions API: GPT, Grok, Anthropic (via OpenRouter / proxy), OpenRouter,
 * Together, Fireworks, Groq, Ollama, vLLM, LM Studio. Bedrock and Azure are
 * served from `src/plugins/bundled/` and remain out of scope here.
 *
 * Migrated verbatim from `client.ts` (rev eb922f3). Behavior changes are
 * limited to:
 *   - logger sources renamed `'CodeBuddyClient'` → `'OpenAICompatProvider'`
 *   - Anthropic message hooks now imported from
 *     `provider-openai-compat-hooks.ts` (Phase C1) instead of inlined
 *   - `circuitBreakerConfig` is read via a getter at call-time so updates
 *     made by `client.setCircuitBreakerConfig()` after construction
 *     propagate (advisor catch — guards against snapshot staleness)
 *
 * Known gap preserved (will close in Phase C4 if the owner opts in):
 *   - chatStream() does NOT call the Anthropic hooks. The chat() side
 *     does. Same asymmetry as before extraction. Documented in commit
 *     7f6853b's body.
 */

import OpenAI from 'openai';
import { fallbackData } from '../../config/model-fallbacks.js';
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat';
import type {
  CodeBuddyMessage,
  CodeBuddyTool,
  CodeBuddyToolCall,
  CodeBuddyResponse,
  ChatOptions,
  SearchOptions,
  SearchParameters,
} from '../client.js';
import { hasToolCalls } from '../message-guards.js';
import { logger } from '../../utils/logger.js';
import { retry, RetryStrategies, RetryPredicates } from '../../utils/retry.js';
import { getCircuitBreaker, CircuitOpenError } from '../../providers/circuit-breaker.js';
import type { CircuitBreakerConfig } from '../../providers/circuit-breaker.js';
import { parseRateLimitHeaders, storeRateLimitInfo } from '../../utils/rate-limit-display.js';
import { mapProviderError } from '../../errors/index.js';
import { classifyProviderError, preserveProviderErrorMetadata } from '../provider-error-classifier.js';
import { getModelInfo } from '../../utils/model-utils.js';
import { getModelToolConfig, isOfficialOpenAIEndpoint, requiresOpenAIResponsesForTools } from '../../config/model-tools.js';
import {
  injectAnthropicCacheBreakpoints,
  injectJsonSystemPromptForAnthropic,
} from './provider-openai-compat-hooks.js';
import {
  fromOllamaNativeResponse,
  isOllamaEndpoint,
  isOllamaNativeChatEnabled,
  ollamaNativeChatUrl,
  resolveOllamaEndpoint,
  resolveOllamaNumCtx,
  streamOllamaNative,
  toOllamaNativeRequest,
  type OpenAiChatPayload,
} from './ollama-native-transport.js';
import {
  adaptPayloadForAnthropic,
  emptyAnthropicResponseError,
  EmptyProviderResponseError,
  isAnthropicEndpoint,
  isEmptyChoice,
  payloadWithoutRefusals,
} from '../../providers/anthropic-compat.js';
import type { Provider } from './provider-interface.js';
import type { ActiveTurnMetrics, TurnMetricsRecorder } from '../../observability/turn-metrics.js';
import {
  buildRequestBody as buildResponsesRequestBody,
  convertMessages as convertMessagesToResponses,
  parseSseStream as parseResponsesSseStream,
} from './provider-chatgpt-responses.js';

/** Chat completion request payload — OpenAI-shaped with a few provider-specific fields. */
interface ChatRequestPayload extends Omit<ChatCompletionCreateParamsNonStreaming, 'tools' | 'tool_choice'> {
  tools?: CodeBuddyTool[];
  tool_choice?: 'auto' | 'none' | 'required';
  search_parameters?: SearchParameters;
  thinking?: { type: 'enabled'; budget_tokens: number };
  service_tier?: 'auto' | 'default' | 'flex';
  chat_template_kwargs?: { enable_thinking: boolean };
}

interface ChatRequestPayloadStreaming extends Omit<ChatCompletionCreateParamsStreaming, 'tools' | 'tool_choice'> {
  tools?: CodeBuddyTool[];
  tool_choice?: 'auto' | 'none' | 'required';
  search_parameters?: SearchParameters;
  thinking?: { type: 'enabled'; budget_tokens: number };
  service_tier?: 'auto' | 'default' | 'flex';
  chat_template_kwargs?: { enable_thinking: boolean };
}

type SearchAwareChatCompletionChunk = ChatCompletionChunk & {
  searchHonored?: boolean;
};

type ReasoningCompatiblePayload = {
  model: string;
  temperature?: number | null;
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
};

const EMPTY_PROVIDER_RESPONSE_ERROR = 'Empty provider response: no text or tool calls. Check the model and provider logs, then retry.';

/** `CODEBUDDY_STREAM_USAGE=false` (or `0`/`off`) opts out of `stream_options`. */
function streamUsageRequested(): boolean {
  const raw = process.env.CODEBUDDY_STREAM_USAGE?.trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

function adaptPayloadForOpenAIReasoningModel<T extends ReasoningCompatiblePayload>(
  payload: T,
  baseURL: string,
): T {
  if (!isOfficialOpenAIEndpoint(baseURL) || !/^(?:o\d|gpt-(?:[5-9]|\d{2,}))/i.test(payload.model)) {
    return payload;
  }

  if (payload.max_tokens !== undefined) {
    payload.max_completion_tokens = payload.max_tokens;
    delete payload.max_tokens;
  }
  delete payload.temperature;
  return payload;
}

function chunkContainsGeneratedToken(chunk: ChatCompletionChunk): boolean {
  return chunk.choices.some((choice) => {
    const delta = choice.delta as unknown as Record<string, unknown>;
    return [delta.content, delta.reasoning, delta.reasoning_content]
      .some((value) => typeof value === 'string' && value.length > 0)
      || (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)
      || (typeof delta.function_call === 'object' && delta.function_call !== null);
  });
}

export interface OpenAICompatProviderOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  defaultMaxTokens: number;
  maxRetries?: number;
  /**
   * Read at call-time (not snapshot at construction) so changes via
   * `client.setCircuitBreakerConfig()` after construction propagate.
   */
  getCircuitBreakerConfig: () => Partial<CircuitBreakerConfig> | undefined;
}

// Transport-managed headers that extra-header config may never override —
// clobbering these breaks the HTTP layer itself, not just a provider quirk.
const FORBIDDEN_EXTRA_HEADERS = new Set(['host', 'content-length', 'content-type', 'connection', 'transfer-encoding']);

/**
 * Extra HTTP headers applied to every OpenAI-compat LLM API call, for
 * API gateways and observability proxies (Helicone, Portkey, LiteLLM, corp
 * proxies with header-based auth).
 *
 * Source: `CODEBUDDY_LLM_EXTRA_HEADERS` — a JSON object of string values,
 * e.g. `{"Helicone-Auth": "Bearer sk-...", "X-Proxy-Tag": "codebuddy"}`.
 * Transport-managed headers are dropped (warned once); invalid JSON or a
 * non-object disables the feature with a warning rather than failing chat.
 */
export function resolveLlmExtraHeaders(
  raw: string | undefined = process.env.CODEBUDDY_LLM_EXTRA_HEADERS,
): Record<string, string> | undefined {
  if (!raw || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn('CODEBUDDY_LLM_EXTRA_HEADERS is not valid JSON; ignoring');
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.warn('CODEBUDDY_LLM_EXTRA_HEADERS must be a JSON object of string values; ignoring');
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string' || !key.trim()) continue;
    if (FORBIDDEN_EXTRA_HEADERS.has(key.trim().toLowerCase())) {
      logger.warn(`CODEBUDDY_LLM_EXTRA_HEADERS: dropping transport-managed header "${key}"`);
      continue;
    }
    out[key.trim()] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Flatten a chat message's `content` to plain text (string, or joined text parts). */
function messageContentToText(content: CodeBuddyMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Normalize a message list so it carries **exactly one `system` message, in
 * position 0** — required by strict chat templates (e.g. Qwen3's Jinja template
 * raises `System message must be at the beginning` on any later/second system
 * message; Ollama then returns HTTP 400 "Unable to generate parser").
 *
 * Code Buddy legitimately emits several `system` messages per turn: the base
 * system prompt (front) plus per-turn context injections appended AFTER the
 * conversation (`<lessons_context>`, `<todo_context>`, mention/middleware/
 * companion context blocks — see agent-executor). Public cloud providers accept
 * that ordering; strict local templates do not.
 *
 * The transform merges every `system` content, in original order, into a single
 * leading system message and keeps all non-system messages in their original
 * relative order. It is a no-op (returns the same array reference) when the list
 * already has at most one system message and it is already at index 0, so
 * runtimes that tolerate the current ordering are byte-identical.
 *
 * Pulling a later system message into message 0 changes the cached prefix.
 * Ollama, LM Studio and vLLM therefore stay outside the append-only cache
 * contract; OpenRouter and the other cloud paths keep each message in place.
 *
 * Exported for unit testing.
 */
export function mergeSystemMessagesToFront(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
  const systemIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'system') systemIndexes.push(i);
  }
  // Already compliant: 0 or 1 system message, and if present it leads the list.
  if (systemIndexes.length === 0) return messages;
  if (systemIndexes.length === 1 && systemIndexes[0] === 0) return messages;

  const systemTexts: string[] = [];
  const rest: CodeBuddyMessage[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = messageContentToText(msg.content);
      if (text) systemTexts.push(text);
    } else {
      rest.push(msg);
    }
  }
  const merged: CodeBuddyMessage = { role: 'system', content: systemTexts.join('\n\n') };
  return [merged, ...rest];
}

type ResponsesOptions = ChatOptions & { reasoningEffort?: 'low' };

export class OpenAICompatProvider implements Provider {
  private client: OpenAI;
  private apiKey: string;
  private baseURL: string;
  private currentModel: string;
  private defaultMaxTokens: number;
  private getCircuitBreakerConfig: () => Partial<CircuitBreakerConfig> | undefined;

  // Tool-support probe state (managed by `probeToolSupport()` — single-flight via `probePromise`)
  private toolSupportProbed: boolean = false;
  private toolSupportDetected: boolean | null = null;
  private probePromise: Promise<boolean> | null = null;
  private probeGeneration = 0;

  // Prompt cache stats (OpenAI/xAI surface `cached_tokens`; provider-specific)
  private _promptCacheHits: number = 0;
  private _promptCacheMisses: number = 0;

  /**
   * Models known to support function calling / tool use.
   */
  private static readonly FUNCTION_CALLING_MODELS: readonly string[] = fallbackData.functionCallingModels;

  constructor(opts: OpenAICompatProviderOptions) {
    this.apiKey = opts.apiKey;
    this.baseURL = opts.baseURL;
    this.currentModel = opts.model;
    this.defaultMaxTokens = opts.defaultMaxTokens;
    this.getCircuitBreakerConfig = opts.getCircuitBreakerConfig;
    const extraHeaders = resolveLlmExtraHeaders();
    this.client = new OpenAI({
      fetch: modelFetch,
      apiKey: this.apiKey,
      baseURL: this.baseURL,
      timeout: 360000,
      ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
      ...(extraHeaders ? { defaultHeaders: extraHeaders } : {}),
    });
  }

  /** Output asked when a call names none. */
  setDefaultMaxTokens(value: number): void {
    this.defaultMaxTokens = value;
  }

  setModel(model: string): void {
    if (model === this.currentModel) return;
    this.currentModel = model;
    this.toolSupportProbed = false;
    this.toolSupportDetected = null;
    this.probePromise = null;
    this.probeGeneration++;
  }

  /**
   * Derive a human-readable provider name from the base URL.
   */
  getProviderName(): string {
    const url = this.baseURL.toLowerCase();
    if (url.includes('api.x.ai') || url.includes('xai')) return 'xAI';
    if (url.includes('openai.com')) return 'OpenAI';
    if (url.includes('anthropic.com')) return 'Anthropic';
    if (url.includes('generativelanguage.googleapis.com')) return 'Gemini';
    if (url.includes('openrouter.ai')) return 'OpenRouter';
    if (url.includes('groq.com')) return 'Groq';
    if (url.includes('together.xyz')) return 'Together';
    if (url.includes('fireworks.ai')) return 'Fireworks';
    if (url.includes('localhost') || url.includes('127.0.0.1')) return 'Local';
    return 'API';
  }

  private getOpenRouterProviderRouting(): Record<string, unknown> | undefined {
    if (!this.baseURL.toLowerCase().includes('openrouter.ai')) return undefined;

    const provider: Record<string, unknown> = {};
    this.setListProviderOption(provider, 'only', 'OPENROUTER_PROVIDER_ONLY', 'CODEBUDDY_OPENROUTER_PROVIDER_ONLY');
    this.setListProviderOption(provider, 'ignore', 'OPENROUTER_PROVIDER_IGNORE', 'CODEBUDDY_OPENROUTER_PROVIDER_IGNORE');
    this.setListProviderOption(provider, 'order', 'OPENROUTER_PROVIDER_ORDER', 'CODEBUDDY_OPENROUTER_PROVIDER_ORDER');

    const sort = this.readEnv('OPENROUTER_PROVIDER_SORT', 'CODEBUDDY_OPENROUTER_PROVIDER_SORT')?.toLowerCase();
    if (sort && ['price', 'throughput', 'latency'].includes(sort)) {
      provider.sort = sort;
    }

    const dataCollection = this.readEnv(
      'OPENROUTER_PROVIDER_DATA_COLLECTION',
      'CODEBUDDY_OPENROUTER_PROVIDER_DATA_COLLECTION',
    )?.toLowerCase();
    if (dataCollection && ['allow', 'deny'].includes(dataCollection)) {
      provider.data_collection = dataCollection;
    }

    const requireParameters = this.readBooleanEnv(
      'OPENROUTER_PROVIDER_REQUIRE_PARAMETERS',
      'CODEBUDDY_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS',
    );
    if (requireParameters !== undefined) {
      provider.require_parameters = requireParameters;
    }

    const allowFallbacks = this.readBooleanEnv(
      'OPENROUTER_PROVIDER_ALLOW_FALLBACKS',
      'CODEBUDDY_OPENROUTER_PROVIDER_ALLOW_FALLBACKS',
    );
    if (allowFallbacks !== undefined) {
      provider.allow_fallbacks = allowFallbacks;
    }

    return Object.keys(provider).length > 0 ? provider : undefined;
  }

  private setListProviderOption(provider: Record<string, unknown>, field: string, ...keys: string[]): void {
    const value = this.readEnv(...keys);
    if (!value) return;
    const items = value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (items.length > 0) {
      provider[field] = items;
    }
  }

  private readBooleanEnv(...keys: string[]): boolean | undefined {
    const value = this.readEnv(...keys)?.toLowerCase();
    if (!value) return undefined;
    if (['1', 'true', 'yes', 'on'].includes(value)) return true;
    if (['0', 'false', 'no', 'off'].includes(value)) return false;
    return undefined;
  }

  private readEnv(...keys: string[]): string | undefined {
    for (const key of keys) {
      const value = process.env[key]?.trim();
      if (value) return value;
    }
    return undefined;
  }

  /**
   * Qwen reasoning models served by Lemonade enable hidden thinking by
   * default. That is useful for deep work but disastrous for a conversational
   * fast path: a short answer can spend tens of seconds in reasoning before
   * emitting visible text. Disable it by default on Lemonade; an operator can
   * opt back in for deliberate jobs with CODEBUDDY_LEMONADE_THINKING=1.
   */
  private getLemonadeChatTemplateKwargs(): { enable_thinking: boolean } | undefined {
    const url = this.baseURL.toLowerCase().replace(/\/+$/, '');
    const configured = process.env.LEMONADE_HOST?.trim().toLowerCase().replace(/\/+$/, '');
    const isLemonade = /:13305(?:\/|$)/.test(url) || Boolean(configured && url.startsWith(configured));
    if (!isLemonade) return undefined;
    return {
      enable_thinking: this.readBooleanEnv('CODEBUDDY_LEMONADE_THINKING') ?? false,
    };
  }

  /**
   * Get prompt cache statistics
   */
  getPromptCacheStats(): { hits: number; misses: number; hitRatio: number } {
    const total = this._promptCacheHits + this._promptCacheMisses;
    return {
      hits: this._promptCacheHits,
      misses: this._promptCacheMisses,
      hitRatio: total > 0 ? this._promptCacheHits / total : 0,
    };
  }

  // ===========================================================================
  // Circuit breaker
  // ===========================================================================

  private getCircuitBreakerKey(): string {
    return `provider:${this.baseURL}`;
  }

  private async withCircuitBreaker<T>(
    enabled: boolean | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!enabled) {
      return fn();
    }
    const key = this.getCircuitBreakerKey();
    const cb = getCircuitBreaker(key, this.getCircuitBreakerConfig());
    return cb.execute(fn);
  }

  // ===========================================================================
  // Tool support probing
  // ===========================================================================

  /**
   * Probe the model to check if it supports function calling.
   * Promise-based locking prevents concurrent probes (single API request).
   */
  async probeToolSupport(): Promise<boolean> {
    if (this.toolSupportProbed && this.toolSupportDetected !== null) {
      return this.toolSupportDetected;
    }

    if (this.probePromise) {
      return this.probePromise;
    }

    const modelInfo = getModelInfo(this.currentModel);
    if (['xai', 'anthropic', 'google', 'ollama'].includes(modelInfo.provider)) {
      this.toolSupportProbed = true;
      this.toolSupportDetected = true;
      return true;
    }

    if (process.env.GROK_FORCE_TOOLS === 'true') {
      this.toolSupportProbed = true;
      this.toolSupportDetected = true;
      return true;
    }

    if (this.modelSupportsFunctionCalling()) {
      this.toolSupportProbed = true;
      this.toolSupportDetected = true;
      return true;
    }

    // Synchronous assignment of probePromise BEFORE any await closes the race
    // window — concurrent callers see the same in-flight promise.
    const model = this.currentModel;
    const generation = this.probeGeneration;
    const probe = this.performToolProbe(model, generation).finally(() => {
      if (this.probePromise === probe) {
        this.probePromise = null;
      }
    });
    this.probePromise = probe;
    return probe;
  }

  private cacheToolSupport(result: boolean, model: string, generation: number): void {
    if (generation !== this.probeGeneration || model !== this.currentModel) return;
    this.toolSupportProbed = true;
    this.toolSupportDetected = result;
  }

  private async performToolProbe(model: string, generation: number): Promise<boolean> {
    try {
      const testTool: CodeBuddyTool = {
        type: 'function',
        function: {
          name: 'get_current_time',
          description: 'Get the current time',
          parameters: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
      };

      const probePayload: ChatCompletionCreateParamsNonStreaming = {
        model,
        messages: [{ role: 'user', content: 'What time is it? Use the get_current_time tool.' }],
        tools: [testTool as unknown as OpenAI.ChatCompletionTool],
        tool_choice: 'auto',
        max_tokens: 50,
      };
      adaptPayloadForOpenAIReasoningModel(probePayload, this.baseURL);
      const response = requiresOpenAIResponsesForTools(this.baseURL, model, true)
        ? await this.chatViaOpenAIResponses(probePayload.messages, [testTool], {
          // The output budget includes reasoning before the first function call.
          maxTokens: 1024, tool_choice: 'required', reasoningEffort: 'low',
        }, model)
        : await this.client.chat.completions.create(probePayload);

      if (!response.choices || response.choices.length === 0) {
        logger.warn('Tool support probe returned empty choices array');
        this.cacheToolSupport(false, model, generation);
        return false;
      }

      const message = response.choices[0]?.message;
      const hasToolCall = !!(message?.tool_calls && message.tool_calls.length > 0);

      // An exhausted output budget says nothing about support. Let a later probe try again.
      if (!hasToolCall && response.choices[0]?.finish_reason === 'length') return false;
      this.cacheToolSupport(hasToolCall, model, generation);

      if (hasToolCall) {
        logger.debug('Tool support detected: model supports function calling');
      }

      return hasToolCall;
    } catch (error) {
      const classification = classifyProviderError(error);
      if (classification.status === 400 || classification.status === 422) {
        this.cacheToolSupport(false, model, generation);
      }
      return false;
    }
  }

  private modelSupportsFunctionCalling(): boolean {
    const modelLower = this.currentModel.toLowerCase();
    return OpenAICompatProvider.FUNCTION_CALLING_MODELS.some(pattern =>
      modelLower.includes(pattern),
    );
  }

  // ===========================================================================
  // Local-inference / xAI gating
  // ===========================================================================

  /**
   * Check if using LM Studio or other local inference server.
   * Can be overridden with GROK_FORCE_TOOLS=true for models that support function calling.
   * Auto-enables tools for models known to support function calling.
   */
  /**
   * Trace whether `tools` / `tool_choice` actually leave the process. Local
   * runtimes that trip `isLocalInference()` omit both fields — that is the
   * second suspect when a model that emits tool calls in a raw bench falls
   * back to `bash` inside the agent loop.
   */
  private logToolPayload(
    useTools: boolean,
    tools: CodeBuddyTool[] | undefined,
    toolChoice: ChatOptions['tool_choice'],
  ): void {
    const names = (tools ?? []).map((tool) => tool.function.name);
    const payload = {
      source: 'OpenAICompatProvider',
      model: this.currentModel,
      baseURL: this.baseURL,
      localInference: this.isLocalInference(),
      toolsPresent: useTools,
      toolCount: useTools ? names.length : 0,
      toolChoice: useTools ? (toolChoice ?? 'auto') : 'omitted',
      toolNames: useTools ? names : [],
    };
    if (process.env.CODEBUDDY_LOG_LLM_TOOLS === 'true') {
      logger.info('[openai-compat] chat tools payload', payload);
    } else {
      logger.debug('[openai-compat] chat tools payload', payload);
    }
  }

  private isLocalInference(): boolean {
    if (process.env.GROK_FORCE_TOOLS === 'true') {
      return false;
    }

    if (this.toolSupportProbed && this.toolSupportDetected === true) {
      return false;
    }

    if (this.modelSupportsFunctionCalling()) {
      return false;
    }

    const modelInfo = getModelInfo(this.currentModel);
    if (modelInfo.provider === 'ollama') return false;
    if (isOllamaEndpoint(this.baseURL)) return false;
    if (modelInfo.provider === 'lmstudio') return true;
    if (this.baseURL.includes('localhost:1234')) return true;
    if (this.baseURL.includes('127.0.0.1:1234')) return true;
    if (this.baseURL.match(/10\.\d+\.\d+\.\d+:1234/)) return true;
    if (this.baseURL.match(/172\.\d+\.\d+\.\d+:1234/)) return true;
    if (this.baseURL.match(/192\.168\.\d+\.\d+:1234/)) return true;
    return false;
  }

  /** xAI no longer accepts legacy search_parameters payloads. */
  private isXaiProvider(): boolean {
    return this.baseURL.includes('api.x.ai');
  }

  /**
   * Whether the target is a **local inference runtime** whose chat template may
   * be strict about system-message placement (Ollama, LM Studio, vLLM). These
   * embed the model's own Jinja template, so a second/late `system` message
   * hard-fails (Qwen3: "System message must be at the beginning" → HTTP 400).
   *
   * Detection is by endpoint: loopback / private-LAN hosts and the well-known
   * local ports, plus the `ollama`/`lmstudio`/`vllm` model providers. Public
   * cloud hosts (api.x.ai, api.openai.com, api.anthropic.com, openrouter.ai, …)
   * never match, so Grok/GPT/Claude payloads are left untouched.
   */
  private isStrictTemplateLocalRuntime(): boolean {
    const url = this.baseURL.toLowerCase();
    const provider = getModelInfo(this.currentModel).provider;
    if (provider === 'ollama' || provider === 'lmstudio') return true;
    // vLLM is served over an OpenAI-compat endpoint but is not a distinct
    // ModelProvider value — detect it (and any self-hosted runtime) by env/URL.
    if (process.env.VLLM_BASE_URL && url === process.env.VLLM_BASE_URL.toLowerCase()) return true;
    if (url.includes('localhost') || url.includes('127.0.0.1') || url.includes('0.0.0.0')) return true;
    if (url.includes('lmstudio') || url.includes('ollama') || url.includes('vllm')) return true;
    // Private-LAN address ranges (self-hosted runtimes on the local network).
    if (/(?:^|\/\/)(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)/.test(url)) {
      return true;
    }
    return false;
  }

  /**
   * Apply `mergeSystemMessagesToFront` when talking to a strict-template local
   * runtime. No-op for cloud providers (preserves the exact current ordering,
   * so Grok/GPT/Claude are byte-identical).
   */
  private normalizeMessagesForRuntime(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
    if (!this.isStrictTemplateLocalRuntime()) return messages;
    return mergeSystemMessagesToFront(messages);
  }

  /** Gate legacy search_parameters by provider compatibility. */
  private shouldIncludeSearchParameters(searchParams?: SearchParameters): boolean {
    if (!searchParams) {
      return false;
    }

    if (this.isLocalInference()) {
      return false;
    }

    // `search_parameters` is an xAI/Grok-specific field. Sending it to other
    // OpenAI-compatible providers (Mistral, Groq, Together, Fireworks, …)
    // is rejected with HTTP 422. When search is off (the default) there is
    // nothing to send anyway, so omit the field — a plain request must never
    // carry a disabled-search config that breaks the upstream.
    if (!searchParams.mode || searchParams.mode === 'off') {
      return false;
    }

    if (this.isXaiProvider()) {
      logger.warn(
        'xAI search_parameters is unsupported; returning response without search (sans recherche)',
        {
          source: 'OpenAICompatProvider',
          searchHonored: false,
        },
      );
      return false;
    }

    return true;
  }

  private isSearchOmittedForXai(searchParams?: SearchParameters): boolean {
    return this.isXaiProvider() && Boolean(searchParams?.mode && searchParams.mode !== 'off');
  }

  /**
   * The ONE SDK seam. Ollama drops `options.num_ctx` on `/v1/chat/completions`
   * and then loads the model at its full declared window (262 144 tokens for
   * qwen3), so `CODEBUDDY_MAX_CONTEXT` never reached the server. For Ollama the
   * already-built payload is sent to the native `/api/chat` instead, carrying
   * the resolved context window; every other provider keeps the SDK call, byte
   * for byte. The caller sees the same OpenAI shapes either way.
   */
  private async createChatCompletion(
    payload: ChatCompletionCreateParamsNonStreaming | ChatCompletionCreateParamsStreaming,
    ollama: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const openAiPayload = payload as unknown as OpenAiChatPayload;
    const hasParts = (openAiPayload.messages as Array<{ content?: unknown }>)?.some((m) => Array.isArray(m?.content));
    if (!hasParts && ollama && isOllamaNativeChatEnabled()) {
      return this.createOllamaNativeCompletion(openAiPayload, signal);
    }
    const send = async (body: ChatCompletionCreateParamsNonStreaming | ChatCompletionCreateParamsStreaming) =>
      signal
        ? await this.client.chat.completions.create(body as ChatCompletionCreateParamsNonStreaming, { signal })
        : await this.client.chat.completions.create(body as ChatCompletionCreateParamsNonStreaming);
    if (!isAnthropicEndpoint(this.baseURL)) return send(payload);
    try {
      return await send(payload);
    } catch (error: unknown) {
      // A parameter this model refuses (400 « … is deprecated for this model »,
      // « "thinking.type.disabled" is not supported ») is dropped once and
      // remembered per model; any other 400 reaches the caller untouched.
      const status = (error as { status?: number } | null)?.status;
      const retryPayload = status === 400
        ? payloadWithoutRefusals(payload as unknown as Record<string, unknown>, this.baseURL, error instanceof Error ? error.message : String(error))
        : null;
      if (!retryPayload) throw error;
      return send(retryPayload as unknown as ChatCompletionCreateParamsNonStreaming | ChatCompletionCreateParamsStreaming);
    }
  }

  private async createOllamaNativeCompletion(
    payload: OpenAiChatPayload,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const numCtx = resolveOllamaNumCtx(payload.model, this.baseURL);
    const body = toOllamaNativeRequest(payload, numCtx);
    logger.debug('Ollama native chat', {
      source: 'OpenAICompatProvider',
      model: payload.model,
      num_ctx: numCtx,
      stream: payload.stream === true,
    });

    const response = await modelFetch(ollamaNativeChatUrl(this.baseURL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const error = new Error(
        `Ollama API error: ${response.status} ${response.statusText}${detail ? ` — ${detail.slice(0, 200)}` : ''}`,
      );
      (error as Error & { status: number }).status = response.status;
      throw error;
    }

    if (payload.stream === true) return streamOllamaNative(response.body, payload.model);
    return fromOllamaNativeResponse(
      await response.json() as Parameters<typeof fromOllamaNativeResponse>[0],
      payload.model,
    );
  }

  private isAsyncIterableStream(value: unknown): value is AsyncIterable<ChatCompletionChunk> {
    return !!value
      && typeof value === 'object'
      && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function';
  }

  private isNonStreamingChatResponse(value: unknown): value is CodeBuddyResponse {
    if (!value || typeof value !== 'object') {
      return false;
    }
    const choices = (value as { choices?: unknown }).choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      return false;
    }
    return choices.every(choice =>
      !!choice
      && typeof choice === 'object'
      && 'message' in choice
      && typeof (choice as { message?: unknown }).message === 'object'
    );
  }

  private isEmptyProviderResponse(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const choices = (value as { choices?: unknown }).choices;
    return Array.isArray(choices) && choices.length === 0;
  }

  private *nonStreamingResponseToChunks(
    response: CodeBuddyResponse,
    searchOmitted = false,
  ): Generator<ChatCompletionChunk, void, unknown> {
    if (!Array.isArray(response?.choices) || response.choices.length === 0) {
      throw new Error(EMPTY_PROVIDER_RESPONSE_ERROR);
    }
    const created = Math.floor(Date.now() / 1000);

    for (const [index, choice] of response.choices.entries()) {
      const message = choice.message;
      const delta: Record<string, unknown> = {
        role: message.role || 'assistant',
      };

      if (message.content !== null && message.content !== undefined) {
        delta.content = message.content;
      }
      if (message.tool_calls && message.tool_calls.length > 0) {
        delta.tool_calls = message.tool_calls.map((toolCall, toolIndex) => ({
          index: toolIndex,
          ...toolCall,
        }));
      }

      yield {
        id: `chatcmpl-fallback-${created}-${index}`,
        object: 'chat.completion.chunk',
        created,
        model: this.currentModel,
        choices: [{
          index,
          delta,
          finish_reason: choice.finish_reason as ChatCompletionChunk.Choice['finish_reason'],
        }],
        ...(response.usage ? { usage: response.usage } : {}),
        ...(searchOmitted ? { searchHonored: false } : {}),
      } as SearchAwareChatCompletionChunk;
    }
  }

  // ===========================================================================
  // Prompt cache tracking
  // ===========================================================================

  private trackPromptCache(usage?: { prompt_tokens?: number; cached_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }): void {
    if (!usage) return;
    let cachedTokens = usage.cached_tokens ?? 0;
    if (cachedTokens === 0 && usage.prompt_tokens_details) {
      cachedTokens = usage.prompt_tokens_details.cached_tokens ?? 0;
    }

    const promptTokens = usage.prompt_tokens ?? 0;
    if (cachedTokens > 0) {
      this._promptCacheHits += cachedTokens;
      this._promptCacheMisses += Math.max(0, promptTokens - cachedTokens);
      logger.debug(`Prompt cache: ${cachedTokens} cached / ${promptTokens} total tokens`, {
        source: 'OpenAICompatProvider',
        hitRatio: promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) + '%' : '0%',
      });
    } else if (promptTokens > 0) {
      this._promptCacheMisses += promptTokens;
    }
  }

  // ===========================================================================
  // Local-model tool message conversion
  // ===========================================================================

  /**
   * Convert tool messages to user messages for models that don't support the tool role.
   * LM Studio and some local models require this transformation.
   */
  private convertToolMessagesForLocalModels(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
    const hasToolMessages = messages.some((m: CodeBuddyMessage) => m.role === 'tool');
    if (!hasToolMessages) return messages;

    const needsConversion = this.baseURL.includes(':1234') ||
                            this.baseURL.includes('lmstudio') ||
                            process.env.GROK_CONVERT_TOOL_MESSAGES === 'true';
    if (!needsConversion) return messages;

    return messages.map((msg: CodeBuddyMessage) => {
      if (msg.role === 'tool') {
        return {
          role: 'user' as const,
          content: `[Tool Result]\n${msg.content}`,
        };
      }
      if (hasToolCalls(msg)) {
        const toolCallsDesc = msg.tool_calls.map((tc: CodeBuddyToolCall) =>
          `Called ${tc.function.name}(${tc.function.arguments})`,
        ).join('\n');
        return {
          role: 'assistant' as const,
          content: msg.content ? `${msg.content}\n\n[Tools Used]\n${toolCallsDesc}` : `[Tools Used]\n${toolCallsDesc}`,
        };
      }
      return msg;
    });
  }

  /**
   * Derive a short provider label from the current model for error messages.
   * E.g. "grok-code-fast-1" → "grok", "claude-sonnet-4-6" → "anthropic".
   */
  private detectProviderLabel(): string {
    const m = this.currentModel.toLowerCase();
    if (m.startsWith('grok')) return 'grok';
    if (m.startsWith('claude')) return 'anthropic';
    if (m.startsWith('gemini')) return 'gemini';
    if (fallbackData.openaiModelPrefixes.some((prefix) => m.startsWith(prefix))) return 'openai';
    if (m.startsWith('ollama') || m.includes(':ollama')) return 'ollama';
    if (m.startsWith('deepseek')) return 'deepseek';
    if (m.startsWith('qwen')) return 'qwen';
    if (m.startsWith('mistral')) return 'mistral';
    return 'provider';
  }

  /** Canonical provider id shared with fleet candidate identities. */
  private getMetricsProviderId(): string {
    const url = this.baseURL.toLowerCase();
    if (url.includes('api.x.ai') || url.includes('xai')) return 'grok';
    if (url.includes('openai.com')) return 'openai';
    if (url.includes('anthropic.com')) return 'anthropic';
    if (url.includes('openrouter.ai')) return 'openrouter';
    if (url.includes('groq.com')) return 'groq';
    if (url.includes('together.xyz')) return 'together';
    if (url.includes('fireworks.ai')) return 'fireworks';
    if (isOllamaEndpoint(this.baseURL) || url.includes('ollama')) return 'ollama';
    if (url.includes(':1234') || url.includes('lmstudio')) return 'lmstudio';
    if (url.includes('vllm')) return 'vllm';
    return this.detectProviderLabel();
  }

  // ===========================================================================
  // chat() / chatStream()
  // ===========================================================================

  async chat(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    opts: ChatOptions = {},
    searchOptions?: SearchOptions,
  ): Promise<CodeBuddyResponse> {
    try {
      const useTools = !this.isLocalInference() && (tools?.length ?? 0) > 0;
      this.logToolPayload(useTools, tools, opts.tool_choice);

      // Strict-template local runtimes (Ollama/LM Studio/vLLM) require a single
      // leading system message — merge any late/duplicate system injections
      // before the tool-role conversion below.
      let finalMessages = this.convertToolMessagesForLocalModels(
        this.normalizeMessagesForRuntime(messages),
      );
      const modelInfo = getModelInfo(this.currentModel);
      if (modelInfo.provider === 'anthropic') {
        finalMessages = injectAnthropicCacheBreakpoints(finalMessages) as CodeBuddyMessage[];
      }

      const activeModel = opts.model || this.currentModel;
      if (requiresOpenAIResponsesForTools(this.baseURL, activeModel, useTools)) {
        const perform = (input: CodeBuddyMessage[]) =>
          this.chatViaOpenAIResponses(input, tools ?? [], opts, activeModel);
        let response = await perform(finalMessages);
        // Only repair final text answers. Preserve intermediate tool calls and truncation metadata.
        const hasAnswer = () => !response.truncated && !response.choices[0]?.message.tool_calls?.length;
        if (opts.responseFormat !== 'json' || !hasAnswer()) return response;

        const { generateJsonWithRetry } = await import('../../utils/llm-retry.js');
        const parsed = await generateJsonWithRetry<unknown>(async prompt => {
          if (prompt !== 'initial') {
            response = await perform([...finalMessages, { role: 'user', content: prompt }]);
            if (!hasAnswer()) return 'null';
          }
          return response.choices[0]?.message.content ?? '';
        }, 'initial', 2, { retryGenerationErrors: false });
        if (hasAnswer()) response.choices[0]!.message.content = JSON.stringify(parsed);
        return response;
      }

      const requestPayload: ChatRequestPayload = {
        model: activeModel,
        messages: finalMessages,
        ...(useTools ? { tools, tool_choice: 'auto' as const } : {}),
        ...(getModelToolConfig(activeModel).acceptsTemperature === false
          ? {} : { temperature: opts.temperature ?? 0.7 }),
        max_tokens: opts.maxTokens ?? this.defaultMaxTokens,
      };
      adaptPayloadForOpenAIReasoningModel(requestPayload, this.baseURL);
      requestPayload.chat_template_kwargs = this.getLemonadeChatTemplateKwargs();
      const openRouterProviderRouting = this.getOpenRouterProviderRouting();
      if (openRouterProviderRouting) {
        (requestPayload as unknown as Record<string, unknown>).provider = openRouterProviderRouting;
      }
      const ollama = await resolveOllamaEndpoint(this.baseURL);
      if (ollama) {
        (requestPayload as unknown as Record<string, unknown>).reasoning_effort =
          process.env.CODEBUDDY_OLLAMA_REASONING_EFFORT?.trim() || 'none';
      }

      const searchOpts = opts.searchOptions || searchOptions;
      const searchParameters = searchOpts?.search_parameters;
      const searchOmitted = this.isSearchOmittedForXai(searchParameters);
      if (this.shouldIncludeSearchParameters(searchParameters)) {
        requestPayload.search_parameters = searchParameters;
      }

      const { getExtendedThinking, THINKING_LEVEL_BUDGETS } = await import('../../agent/extended-thinking.js');
      const thinkingManager = getExtendedThinking();
      const thinkingConfig = thinkingManager.getThinkingConfig();
      if (this.isXaiProvider() && opts.autoThinkingLevel && !thinkingManager.isExplicitlyConfigured()) {
        thinkingConfig.thinking = { type: 'enabled', budget_tokens: THINKING_LEVEL_BUDGETS[opts.autoThinkingLevel]! };
      }
      if (thinkingConfig.thinking && !isOfficialOpenAIEndpoint(this.baseURL)) {
        requestPayload.thinking = thinkingConfig.thinking;
      }
      adaptPayloadForAnthropic(requestPayload as unknown as Parameters<typeof adaptPayloadForAnthropic>[0], this.baseURL, {
        temperature: opts.temperature,
        explicitMaxTokens: opts.maxTokens,
        thinking: thinkingConfig.thinking,
      });

      if (opts.service_tier) {
        requestPayload.service_tier = opts.service_tier;
      }

      // JSON mode for OpenAI-compat providers; Anthropic also gets a system-prompt instruction.
      if (opts.responseFormat === 'json') {
        (requestPayload as unknown as Record<string, unknown>).response_format = { type: 'json_object' };
        if (modelInfo.provider === 'anthropic') {
          finalMessages = injectJsonSystemPromptForAnthropic(finalMessages);
        }
      }
      // Re-sync — injectJsonSystemPromptForAnthropic returns a new array and
      // requestPayload.messages would otherwise keep the pre-hook reference.
      requestPayload.messages = finalMessages;

      if (opts.tool_choice && useTools) {
        requestPayload.tool_choice = opts.tool_choice;
      }

      const performCall = async (messagesPayload: CodeBuddyMessage[]) => {
        requestPayload.messages = messagesPayload;
        const response = await this.withCircuitBreaker(opts.circuitBreaker, () =>
          retry(
            async () => {
              const payload = requestPayload as unknown as ChatCompletionCreateParamsNonStreaming;
              // Preserve the one-argument SDK call when there is no signal. Apart
              // from keeping existing adapters compatible, this avoids presenting
              // `undefined` as an intentional transport-options override.
              return await this.createChatCompletion(payload, ollama, opts.signal);
            },
            {
              ...RetryStrategies.llmApi,
              isRetryable: RetryPredicates.llmApiError,
              onRetry: (error, attempt, delay) => {
                logger.warn(`API call failed, retrying (attempt ${attempt}) in ${delay}ms...`, {
                  source: 'OpenAICompatProvider',
                  error: error instanceof Error ? error.message : String(error),
                });
              },
            },
          ),
        );

        // Track rate limit headers (best-effort).
        try {
          const rawResponse = (response as unknown as { _response?: { headers?: Record<string, string> } })._response;
          if (rawResponse?.headers) {
            const providerName = this.getProviderName();
            const rateLimitInfo = parseRateLimitHeaders(rawResponse.headers, providerName);
            if (rateLimitInfo.remainingRequests !== undefined || rateLimitInfo.remainingTokens !== undefined) {
              storeRateLimitInfo(rateLimitInfo);
            }
          }
        } catch {
          // Non-critical
        }

        const choices = (response as unknown as { choices?: unknown } | null)?.choices;
        if (!Array.isArray(choices) || choices.length === 0) {
          throw new Error(EMPTY_PROVIDER_RESPONSE_ERROR);
        }
        if (isAnthropicEndpoint(this.baseURL)) {
          const first = choices[0] as { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: string | null };
          if (isEmptyChoice(first.message)) {
            throw emptyAnthropicResponseError({
              model: requestPayload.model,
              finishReason: first.finish_reason,
              maxTokens: requestPayload.max_tokens,
            });
          }
        }
        const codeBuddyResponse = response as unknown as CodeBuddyResponse;
        const rawUsage = (response as unknown as Record<string, unknown>).usage as Record<string, unknown> | undefined;
        if (rawUsage) {
          this.trackPromptCache(rawUsage as { prompt_tokens?: number; cached_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } });

          if (codeBuddyResponse.usage) {
            const cachedTokens = (rawUsage.cached_tokens as number | undefined)
              ?? ((rawUsage.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens);
            if (cachedTokens !== undefined) {
              codeBuddyResponse.usage.cached_tokens = cachedTokens;
            }
          }
        }
        return codeBuddyResponse;
      };

      if (opts.responseFormat === 'json') {
        const { generateJsonWithRetry } = await import('../../utils/llm-retry.js');
        const generateFn = async (promptUpdate: string): Promise<string> => {
          const callMessages = [...finalMessages];
          if (promptUpdate !== 'initial') {
            callMessages.push({ role: 'user', content: promptUpdate });
          }
          const response = await performCall(callMessages);
          return response.choices[0]?.message?.content || '';
        };

        const parsed = await generateJsonWithRetry<unknown>(generateFn, 'initial');
        const finalString = JSON.stringify(parsed);
        return {
          choices: [{
            message: {
              role: 'assistant',
              content: finalString,
            },
            finish_reason: 'stop',
          }],
          ...(searchOmitted ? { searchHonored: false } : {}),
        };
      }

      const response = await performCall(finalMessages);
      return searchOmitted ? { ...response, searchHonored: false } : response;
    } catch (error: unknown) {
      if (error instanceof CircuitOpenError || error instanceof EmptyProviderResponseError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      // Re-wrap for an actionable message, but PRESERVE the retry-relevant
      // metadata (HTTP status, error code/type, parsed Retry-After) from the
      // raw SDK error — otherwise the downstream `withStreamRetry` classifier
      // sees only a string and can't tell a fatal quota 429 from a transient
      // one, nor honour Retry-After.
      throw preserveProviderErrorMetadata(
        new Error(mapProviderError(message, this.detectProviderLabel())),
        error,
      );
    }
  }

  async *chatStream(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    opts: ChatOptions = {},
    searchOptions?: SearchOptions,
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    let metricsRecorder: TurnMetricsRecorder | undefined;
    let measuredTurn: ActiveTurnMetrics | undefined;
    let streamCompleted = false;
    let usageInputTokens: number | undefined;
    let usageOutputTokens: number | undefined;
    const observeChunk = (chunk: ChatCompletionChunk): void => {
      if (metricsRecorder && measuredTurn && chunkContainsGeneratedToken(chunk)) {
        metricsRecorder.markFirstChunk(measuredTurn);
      }
      const usage = chunk.usage;
      if (usage) {
        usageInputTokens = usage.prompt_tokens;
        usageOutputTokens = usage.completion_tokens;
        // Streaming (the only path of headless `-p`) used to drop the provider's
        // cached-token count: only the non-streaming chat() fed the cache stats.
        this.trackPromptCache(usage as { prompt_tokens?: number; cached_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } });
      }
    };
    const markMessageComplete = (): void => {
      streamCompleted = true;
      if (metricsRecorder && measuredTurn) {
        metricsRecorder.markFirstMessage(measuredTurn);
      }
    };
    try {
      const useTools = !this.isLocalInference() && (tools?.length ?? 0) > 0;
      this.logToolPayload(useTools, tools, opts.tool_choice);

      // Strict-template local runtimes (Ollama/LM Studio/vLLM) require a single
      // leading system message — merge any late/duplicate system injections
      // before the tool-role conversion below.
      let finalMessages = this.convertToolMessagesForLocalModels(
        this.normalizeMessagesForRuntime(messages),
      );

      // Anthropic message hooks — symmetry with chat() (Phase C4).
      // The pre-C4 chatStream() never called these, so Claude streams missed
      // both the cache_control breakpoint and the IMPORTANT JSON instruction.
      const modelInfo = getModelInfo(this.currentModel);
      if (modelInfo.provider === 'anthropic') {
        finalMessages = injectAnthropicCacheBreakpoints(finalMessages) as CodeBuddyMessage[];
        if (opts.responseFormat === 'json') {
          finalMessages = injectJsonSystemPromptForAnthropic(finalMessages);
        }
      }

      const activeModel = opts.model || this.currentModel;
      if (requiresOpenAIResponsesForTools(this.baseURL, activeModel, useTools)) {
        for await (const chunk of this.streamViaOpenAIResponses(finalMessages, tools ?? [], opts, activeModel)) {
          observeChunk(chunk);
          yield chunk;
        }
        markMessageComplete();
        return;
      }

      const requestPayload = {
        model: activeModel,
        messages: finalMessages,
        ...(useTools ? { tools, tool_choice: opts.tool_choice ?? 'auto' } : {}),
        ...(getModelToolConfig(activeModel).acceptsTemperature === false
          ? {} : { temperature: opts.temperature ?? 0.7 }),
        max_tokens: opts.maxTokens ?? this.defaultMaxTokens,
      };
      adaptPayloadForOpenAIReasoningModel(requestPayload, this.baseURL);
      const lemonadeChatTemplateKwargs = this.getLemonadeChatTemplateKwargs();
      if (lemonadeChatTemplateKwargs) {
        (requestPayload as unknown as Record<string, unknown>).chat_template_kwargs =
          lemonadeChatTemplateKwargs;
      }
      const openRouterProviderRouting = this.getOpenRouterProviderRouting();
      if (openRouterProviderRouting) {
        (requestPayload as unknown as Record<string, unknown>).provider = openRouterProviderRouting;
      }
      const ollama = await resolveOllamaEndpoint(this.baseURL);
      if (ollama) {
        (requestPayload as unknown as Record<string, unknown>).reasoning_effort =
          process.env.CODEBUDDY_OLLAMA_REASONING_EFFORT?.trim() || 'none';
      }

      const searchOpts = opts.searchOptions || searchOptions;
      const searchParameters = searchOpts?.search_parameters;
      const searchOmitted = this.isSearchOmittedForXai(searchParameters);
      const searchParams = this.shouldIncludeSearchParameters(searchParameters)
        ? { search_parameters: searchParameters }
        : {};

      const { getExtendedThinking, THINKING_LEVEL_BUDGETS } = await import('../../agent/extended-thinking.js');
      const thinkingManager = getExtendedThinking();
      const thinkingConfig = thinkingManager.getThinkingConfig();
      if (this.isXaiProvider() && opts.autoThinkingLevel && !thinkingManager.isExplicitlyConfigured()) {
        thinkingConfig.thinking = { type: 'enabled', budget_tokens: THINKING_LEVEL_BUDGETS[opts.autoThinkingLevel]! };
      }

      const streamingPayload: ChatRequestPayloadStreaming = {
        ...requestPayload,
        ...searchParams,
        stream: true,
        // OpenAI's own opt-in for real counters on a stream. Without it every
        // usage number downstream (turn metrics, the OpenAI-compatible HTTP
        // route) can only be a `length / 4` guess. Ollama, vLLM, LM Studio and
        // the hosted OpenAI-compatible gateways all honour it; a server that
        // does not simply ignores the field. `CODEBUDDY_STREAM_USAGE=false` is
        // the escape hatch for a gateway that rejects unknown parameters.
        ...(streamUsageRequested() ? { stream_options: { include_usage: true } } : {}),
        ...(thinkingConfig.thinking && !isOfficialOpenAIEndpoint(this.baseURL) ? { thinking: thinkingConfig.thinking } : {}),
        ...(opts.service_tier ? { service_tier: opts.service_tier } : {}),
        ...(opts.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
      };
      adaptPayloadForAnthropic(streamingPayload as unknown as Parameters<typeof adaptPayloadForAnthropic>[0], this.baseURL, {
        temperature: opts.temperature,
        explicitMaxTokens: opts.maxTokens,
        thinking: thinkingConfig.thinking,
      });

      metricsRecorder = opts.turnMetrics?.recorder;
      const ensureMeasuredTurn = (): void => {
        if (!metricsRecorder || measuredTurn) return;
        measuredTurn = metricsRecorder.startTurn(
          this.getMetricsProviderId(),
          streamingPayload.model,
        );
      };

      const stream = await this.withCircuitBreaker(opts.circuitBreaker, () =>
        retry(
          async () => {
            const payload = streamingPayload as unknown as ChatCompletionCreateParamsStreaming;
            ensureMeasuredTurn();
            return await this.createChatCompletion(payload, ollama, opts.signal);
          },
          {
            ...RetryStrategies.llmApi,
            isRetryable: RetryPredicates.llmApiError,
            onRetry: (error, attempt, delay) => {
              logger.warn(`Stream initialization failed, retrying (attempt ${attempt}) in ${delay}ms...`, {
                source: 'OpenAICompatProvider',
                error: error instanceof Error ? error.message : String(error),
              });
            },
          },
        ),
      );

      if (!this.isAsyncIterableStream(stream)) {
        if (this.isNonStreamingChatResponse(stream)) {
          logger.debug('Streaming request returned a non-streaming chat response; adapting it to chunks', {
            source: 'OpenAICompatProvider',
          });
          for (const chunk of this.nonStreamingResponseToChunks(stream, searchOmitted)) {
            observeChunk(chunk);
            yield chunk;
          }
          markMessageComplete();
          return;
        }

        if (this.isEmptyProviderResponse(stream)) {
          throw new Error(EMPTY_PROVIDER_RESPONSE_ERROR);
        }

        logger.warn('Streaming request returned no async iterator; retrying as non-streaming chat', {
          source: 'OpenAICompatProvider',
        });
        const response = await this.chat(messages, tools, opts, searchOptions);
        for (const chunk of this.nonStreamingResponseToChunks(response)) {
          observeChunk(chunk);
          yield chunk;
        }
        markMessageComplete();
        return;
      }

      let yieldedChunks = 0;
      let producedOutput = false;
      let lastFinishReason: string | null | undefined;
      for await (const chunk of stream) {
        yieldedChunks++;
        observeChunk(chunk);
        const choice = chunk.choices?.[0];
        const delta = choice?.delta as { content?: unknown; tool_calls?: unknown[]; reasoning_content?: unknown } | undefined;
        if (choice?.finish_reason) lastFinishReason = choice.finish_reason;
        if (
          (typeof delta?.content === 'string' && delta.content.length > 0)
          || (Array.isArray(delta?.content) && delta.content.length > 0)
          || (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0)
          || (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0)
        ) {
          producedOutput = true;
        }
        yield searchOmitted ? { ...chunk, searchHonored: false } as SearchAwareChatCompletionChunk : chunk;
      }

      // Anthropic answers HTTP 200 with a role delta and `finish_reason: length`
      // when adaptive thinking spent the whole budget: that is an error, not an
      // empty success the agent would take for a finished turn.
      if (yieldedChunks > 0 && !producedOutput && isAnthropicEndpoint(this.baseURL)) {
        throw emptyAnthropicResponseError({
          model: streamingPayload.model,
          finishReason: lastFinishReason,
          maxTokens: streamingPayload.max_tokens,
        });
      }

      if (yieldedChunks === 0) {
        logger.warn('Streaming request yielded zero chunks; retrying as non-streaming chat', {
          source: 'OpenAICompatProvider',
        });
        const response = await this.chat(messages, tools, opts, searchOptions);
        for (const chunk of this.nonStreamingResponseToChunks(response, searchOmitted)) {
          observeChunk(chunk);
          yield chunk;
        }
      }
      markMessageComplete();
    } catch (error: unknown) {
      if (error instanceof CircuitOpenError || error instanceof EmptyProviderResponseError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      // Re-wrap for an actionable message, but PRESERVE the retry-relevant
      // metadata (HTTP status, error code/type, parsed Retry-After) from the
      // raw SDK error — otherwise the downstream `withStreamRetry` classifier
      // sees only a string and can't tell a fatal quota 429 from a transient
      // one, nor honour Retry-After.
      throw preserveProviderErrorMetadata(
        new Error(mapProviderError(message, this.detectProviderLabel())),
        error,
      );
    } finally {
      if (streamCompleted && metricsRecorder && measuredTurn) {
        let outputTokens = usageOutputTokens;
        try {
          outputTokens = opts.turnMetrics?.getOutputTokens?.() ?? outputTokens;
        } catch {
          // Token accounting is optional; latency recording must still finish.
        }
        metricsRecorder.endTurn(measuredTurn, {
          inputTokens: opts.turnMetrics?.inputTokens ?? usageInputTokens,
          outputTokens,
        });
      }
    }
  }

  private async chatViaOpenAIResponses(
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[],
    opts: ResponsesOptions,
    model: string,
  ): Promise<CodeBuddyResponse> {
    let content = '';
    const toolCalls: CodeBuddyToolCall[] = [];
    let finishReason: string | undefined;
    let truncated = false;
    let actualModel: string | undefined;
    let responseId: string | undefined;
    let usage: CodeBuddyResponse['usage'] | undefined;

    for await (const chunk of this.streamViaOpenAIResponses(messages, tools, opts, model)) {
      if (chunk.model) actualModel = chunk.model;
      if (chunk.id) responseId = chunk.id;
      const delta = chunk.choices[0]?.delta;
      if (delta?.content) content += delta.content;
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          if (tc.id && tc.function?.name) {
            toolCalls.push({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.function.name,
                arguments: tc.function.arguments ?? '',
              },
            });
          }
        }
      }
      if (chunk.choices[0]?.finish_reason) {
        finishReason = chunk.choices[0].finish_reason;
      }
      if ((chunk as ChatCompletionChunk & { truncated?: boolean }).truncated) {
        truncated = true;
      }
      if (chunk.usage) {
        const chunkUsage = chunk.usage as typeof chunk.usage & { cached_tokens?: number };
        this.trackPromptCache(chunkUsage);
        usage = {
          prompt_tokens: chunkUsage.prompt_tokens,
          completion_tokens: chunkUsage.completion_tokens,
          total_tokens: chunkUsage.total_tokens,
          ...(chunkUsage.cached_tokens !== undefined ? { cached_tokens: chunkUsage.cached_tokens } : {}),
        };
      }
    }

    const finalFinishReason =
      toolCalls.length > 0 && (!finishReason || finishReason === 'stop')
        ? 'tool_calls'
        : (finishReason ?? 'stop');

    return {
      id: responseId,
      model: actualModel ?? model,
      choices: [{
        message: {
          role: 'assistant',
          content: content || null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finalFinishReason,
      }],
      ...(truncated ? { truncated: true } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private async *streamViaOpenAIResponses(
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[],
    opts: ResponsesOptions,
    model: string,
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const { instructions, input } = convertMessagesToResponses(messages);
    const baseBody = buildResponsesRequestBody({
      model,
      instructions,
      input,
      tools,
      reasoningEffort: opts.reasoningEffort,
    });
    const responsesBody: Record<string, unknown> = {
      ...baseBody,
      ...(opts.responseFormat === 'json' ? { text: { format: { type: 'json_object' } } } : {}),
      tool_choice: opts.tool_choice ?? 'auto',
      max_output_tokens: opts.maxTokens ?? this.defaultMaxTokens,
      ...(opts.service_tier ? { service_tier: opts.service_tier } : {}),
    };

    const url = `${this.baseURL.replace(/\/+$/, '')}/responses`;
    const extraHeaders = resolveLlmExtraHeaders();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      ...(extraHeaders ?? {}),
    };

    // Retry only before handing any SSE bytes to the caller. Replaying a partly
    // consumed stream could duplicate text or tool calls.
    const response = await this.withCircuitBreaker(opts.circuitBreaker, () => retry(async () => {
      const result = await modelFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(responsesBody),
        signal: opts.signal,
      });
      if (!result.ok) {
        const errorText = await result.text().catch(() => '');
        throw Object.assign(new Error(
          `OpenAI Responses API error (${result.status}): ${errorText || result.statusText}`,
        ), { status: result.status, headers: result.headers });
      }
      if (!result.body) throw new Error('OpenAI Responses API returned an empty response body');
      return { body: result.body, headers: result.headers };
    }, {
      ...RetryStrategies.llmApi,
      maxRetries: this.client.maxRetries,
      signal: opts.signal,
      isRetryable: error => classifyProviderError(error).retryable,
    }));

    const rateLimits = parseRateLimitHeaders(Object.fromEntries(response.headers.entries()));
    if (rateLimits) {
      storeRateLimitInfo(rateLimits);
    }

    for await (const chunk of parseResponsesSseStream(response.body, model)) {
      yield chunk;
    }
  }
}
