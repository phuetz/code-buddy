import { CLIENT_RUNTIME as clientRuntime } from '../config/client-runtime.js';
import type {
  ChatCompletionMessageParam,
  ChatCompletionChunk,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat";
import { validateModel, getModelInfo } from "../utils/model-utils.js";
import { BeforeSendError } from '../providers/model-egress.js';
import { assertAddressAllowed } from '../providers/address-key.js';
import { explainModelToolConfig } from "../config/model-tools.js";
import { logger } from "../utils/logger.js";
import { recordEffectiveCall } from '../runtime/runtime-status.js';
import { isXaiSubscriptionCredential } from "../providers/xai-oauth.js";
import { normalizeBaseURL, DEFAULT_BASE_URL } from "../utils/base-url.js";
import { addressOfKey } from '../providers/key-destination.js';
import type { CircuitBreakerConfig } from "../providers/circuit-breaker.js";
import type { AnthropicContentBlock } from './providers/anthropic-message-codec.js';
import type { AnthropicCacheDiagnostic } from './providers/anthropic-cache-diagnostics.js';
import { AnthropicMessagesProvider, isDirectAnthropic } from './providers/provider-anthropic-messages.js';
import { GeminiNativeProvider } from './providers/provider-gemini-native.js';
import { OpenAICompatProvider } from "./providers/provider-openai-compat.js";
import { ChatGptResponsesProvider } from "./providers/provider-chatgpt-responses.js";
import { GeminiCliProvider } from "./providers/provider-gemini-cli.js";
import { AgyCliProvider } from './providers/provider-agy-cli.js';
import { ClaudeCliProvider, CLAUDE_CLI_DEFAULT_MODEL } from './providers/provider-claude-cli.js';
import { withStreamRetry } from "./stream-retry.js";
import { createAbortError } from './abort-signal.js';
import type { TurnMetricsRecorder } from '../observability/turn-metrics.js';
import {
  inferRuntimeProviderIdFromBaseURL,
  recordRuntimeFallbackFailure,
  recordRuntimeFallbackSuccess,
  resolveRuntimeCredentialPoolProviders,
  resolveRuntimeFallbackProviders,
  type RuntimeFallbackProvider,
} from "../providers/provider-fallback.js";
import { isLocalRequestUrl, isLocalLlmProvider, isPrivateIPv4Host } from "../config/headless-local-prompt.js";
import {
  classifyFailoverKind,
  extractResetsInSeconds,
} from "./provider-failover-kind.js";
import {
  formatSkippedFailoverTargetLog,
  formatContextTokensK,
  isFailoverTargetTooSmall,
  prepareFailoverHandoff,
  type FailoverHandoffResult,
} from "./provider-handoff.js";
import {
  describeFailoverAttempt,
  ProviderFailoverExhaustedError,
  type FailoverAttemptDetail,
} from "./provider-failover-error.js";
import {
  filterHealthyFallbacks,
  isDeclaredProviderFallbackEnabled,
  isFailoverLocalOnly,
  isLocalFailoverCandidate,
  resolveDeclaredFallbackProviders,
  resolveDefaultFailoverProviders,
} from "../providers/provider-failover-policy.js";
import {
  getProviderHealthEntry,
  isProviderUnavailable,
  recordProviderFailure,
  recordProviderSuccess,
} from "../providers/provider-health.js";
import {
  notifyAuthFailure,
  notifyProviderFallback,
  notifyProviderReturn,
} from "../providers/provider-failover-notify.js";
export { hasToolCalls } from './message-guards.js';
export type { CodeBuddyMessageWithToolCalls } from './message-guards.js';

/** Infer a local runtime only for standard ports on private IPv4 networks. */
function isPrivateLocalRuntimeUrl(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    if (url.protocol !== clientRuntime.endpoints.localProtocol || !clientRuntime.endpoints.localPorts.includes(url.port)) return false;
    return isPrivateIPv4Host(url.hostname);
  } catch {
    return false;
  }
}

/** Sentinel apiKey for the ChatGPT OAuth path — auto-detect chain in
 *  `src/index.ts` passes this when `~/.codebuddy/codex-auth.json` exists. */
export const CHATGPT_OAUTH_SENTINEL = 'oauth-chatgpt';
/** Canonical baseURL for the ChatGPT Codex Responses backend. */
export const CHATGPT_RESPONSES_BASE_URL = clientRuntime.endpoints.chatgpt;
/** Sentinel apiKey selecting the local `gemini` CLI subprocess strategy.
 *  Set by the fleet peer-chat factory when env declares
 *  `CODEBUDDY_PEER_PROVIDER=gemini-cli`. */
export const GEMINI_CLI_SENTINEL = 'gemini-cli';
/** Synthetic baseURL marker for the Gemini CLI subprocess strategy. */
export const GEMINI_CLI_BASE_URL = clientRuntime.endpoints.geminiCli;
/** Sentinel apiKey selecting the local Antigravity CLI subprocess strategy. */
export const AGY_CLI_SENTINEL = 'agy-cli';
/** Synthetic baseURL marker for the Antigravity CLI subprocess strategy. */
export const AGY_CLI_BASE_URL = clientRuntime.endpoints.agyCli;
export const CLAUDE_CLI_SENTINEL = 'claude-cli';
export const CLAUDE_CLI_BASE_URL = clientRuntime.endpoints.claudeCli;

/** Official Gemini API host. A substring of the whole URL is not enough. */
export const GEMINI_API_HOST = clientRuntime.endpoints.geminiHost;
/** Official Gemini API paths (`/` , `/v1`, `/v1beta`). */
export const GEMINI_API_PATH = new RegExp(clientRuntime.endpoints.geminiPath);
/** Official ChatGPT Codex host. */
export const CHATGPT_CODEX_HOST = clientRuntime.endpoints.chatgptHost;
/** Official ChatGPT Codex path. */
export const CHATGPT_CODEX_PATH = new RegExp(clientRuntime.endpoints.chatgptPath);

/**
 * True only when scheme, host, port and path are the Gemini API.
 * Mirrors {@link isDirectAnthropic}: a vendor name in another host or path does not match.
 */
export function isDirectGeminiBaseURL(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return url.protocol === clientRuntime.endpoints.secureProtocol
      && url.hostname === GEMINI_API_HOST
      && (!url.port || url.port === clientRuntime.endpoints.securePort)
      && GEMINI_API_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

/** Compatibility names from the first-launch branch retain the strict URL policy. */
export const GEMINI_NATIVE_API_HOSTNAME = GEMINI_API_HOST;
export const isGeminiNativeBaseUrl = isDirectGeminiBaseURL;

/**
 * True only when scheme, host, port and path are the ChatGPT Codex backend.
 */
export function isDirectChatGptBaseURL(baseURL: string): boolean {
  try {
    const url = new URL(baseURL);
    return url.protocol === clientRuntime.endpoints.secureProtocol
      && url.hostname === CHATGPT_CODEX_HOST
      && (!url.port || url.port === clientRuntime.endpoints.securePort)
      && CHATGPT_CODEX_PATH.test(url.pathname);
  } catch {
    return false;
  }
}

export type CodeBuddyMessage = ChatCompletionMessageParam & {
  anthropic_content?: AnthropicContentBlock[];
  anthropic_advisor_state?: import('./providers/anthropic-advisor.js').AdvisorConversationState;
  /** The canonical system prefix has been separated from context (also OpenAI-compatible). */
  anthropic_stable?: boolean;
  /** Session catalogue snapshot; persists with the canonical system message. */
  anthropic_tools?: CodeBuddyTool[];
  anthropic_tools_model?: string;
};

function withoutAnthropicMetadata(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
  return messages.map(message => {
    if (!message.anthropic_advisor_state && !message.anthropic_content && !message.anthropic_stable && !message.anthropic_tools) return message;
    const { anthropic_advisor_state: _advisorState, anthropic_content: _content, anthropic_stable: _stable, anthropic_tools: _tools,
      anthropic_tools_model: _model, ...plain } = message;
    return plain;
  });
}

/** JSON Schema property definition */
export interface JsonSchemaProperty {
  type: string;
  description?: string;
  enum?: string[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  default?: unknown;
  additionalProperties?: boolean | JsonSchemaProperty;
  anyOf?: JsonSchemaProperty[];
  allOf?: JsonSchemaProperty[];
  minLength?: number;
  maxLength?: number;
}

export interface CodeBuddyTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, JsonSchemaProperty>;
      required: string[];
      additionalProperties?: boolean | JsonSchemaProperty;
      anyOf?: JsonSchemaProperty[];
      allOf?: JsonSchemaProperty[];
    };
  };
}

/** Chat completion request payload - extends OpenAI types with Grok-specific fields */
export interface ChatRequestPayload extends Omit<ChatCompletionCreateParamsNonStreaming, 'tools' | 'tool_choice'> {
  tools?: CodeBuddyTool[];
  tool_choice?: "auto" | "none" | "required";
  search_parameters?: SearchParameters;
  thinking?: { type: 'enabled'; budget_tokens: number };
  /** Anthropic/OpenAI service tier for latency vs quality trade-off */
  service_tier?: 'auto' | 'default' | 'flex';
}

/** Streaming chat completion request payload */
export interface ChatRequestPayloadStreaming extends Omit<ChatCompletionCreateParamsStreaming, 'tools' | 'tool_choice'> {
  tools?: CodeBuddyTool[];
  tool_choice?: "auto" | "none" | "required";
  search_parameters?: SearchParameters;
  thinking?: { type: 'enabled'; budget_tokens: number };
  /** Anthropic/OpenAI service tier for latency vs quality trade-off */
  service_tier?: 'auto' | 'default' | 'flex';
}

export interface CodeBuddyToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
  /** Gemini 3.x: opaque `thoughtSignature` returned with a functionCall part; it must be echoed
   *  back with the same call in later turns or the API answers 400. Other providers ignore it. */
  thoughtSignature?: string;
}

export interface SearchParameters {
  mode?: "auto" | "on" | "off";
  // sources removed - let API use default sources to avoid format issues
}

export interface SearchOptions {
  search_parameters?: SearchParameters;
}

export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface ChatOptions {
  model?: string;
  temperature?: number;
  /** Optional per-call output-token cap. Providers fall back to their model default when omitted. */
  maxTokens?: number;
  searchOptions?: SearchOptions;
  /** Optional request timeout override (ms) for Gemini native API calls */
  timeoutMs?: number;
  /** Internal per-turn hint; explicit operator thinking settings take precedence. */
  autoThinkingLevel?: 'high' | 'xhigh';
  /** Gemini 3.x thinkingLevel — controls reasoning depth. Never mix with budget_tokens. */
  thinkingLevel?: GeminiThinkingLevel;
  /** ChatGPT Codex reasoning effort. Sol additionally supports max/ultra. */
  codexReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  /** Internal: retry counter for Gemini malformed function-call recovery */
  geminiMalformedRetryCount?: number;
  /** Service tier for latency/quality trade-off (Anthropic/OpenAI fast mode) */
  service_tier?: 'auto' | 'default' | 'flex';
  /** Enable circuit breaker for this call (opt-in). Wraps the API call with provider-level circuit breaker. */
  circuitBreaker?: boolean;
  /** Response format: 'text' (default) or 'json' for structured JSON output */
  responseFormat?: 'text' | 'json';
  /** tool_choice override for this request */
  tool_choice?: 'auto' | 'none' | 'required';
  /** Internal reviewer calls must not recursively consult another advisor. */
  skipAdvisor?: boolean;
  /** Disable Hermes-style cross-provider fallback for this one request. */
  disableProviderFallback?: boolean;
  /**
   * Abort this request mid-flight (barge-in / cancellation). Threaded to the
   * active transport: OpenAI-compatible fetch, native Gemini fetch, ChatGPT
   * Responses SSE, or the Gemini CLI child process. Additive: when omitted,
   * the call is unchanged.
   */
  signal?: AbortSignal;
  /**
   * Enable Gemini's native server-side Google Search grounding for this
   * request. Only affects the GeminiNativeProvider — ignored by the
   * OpenAI-compat path. When on, the response includes citation metadata
   * which we surface as a "Sources:" footer in the assistant content.
   *
   * Defaults to the provider-level default (set via
   * `setDefaultGoogleSearch` or env var `GEMINI_GOOGLE_SEARCH=1`).
   * Pass `false` here to force off even when the default is on.
   */
  googleSearch?: boolean;
  /**
   * Mid-stream retry on network errors (ECONNRESET, "socket hang up",
   * undici stream terminated, etc.). Wraps `chatStream()` with the
   * `withStreamRetry` helper.
   *
   * - `true` → use defaults (4 attempts, 1s initial delay, 8s cap)
   * - object → granular override of any field
   * - `undefined` → no retry (default, backward-compat)
   *
   * Can also be enabled globally via env var `CODEBUDDY_STREAM_RETRY=1`.
   * Per-call option takes precedence over the env var when explicitly set
   * (including `false`, which forces no retry even if the env var is on).
   *
   * Trade-off: a retried stream restarts from the beginning, so callers
   * may see duplicated chunks across the retry boundary. See
   * `src/codebuddy/stream-retry.ts` for the full helper documentation.
   */
  streamRetry?: boolean | {
    maxAttempts?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
  };
  /**
   * Internal streamed-turn observer. `runTurnLoop` supplies this once; the
   * provider owns the request-send/first-chunk/message-complete lifecycle.
   */
  turnMetrics?: {
    recorder: TurnMetricsRecorder;
    inputTokens?: number;
    getOutputTokens?: () => number;
  };
}

export interface CodeBuddyClientOptions {
  /** Enable env-configured fallback providers. Default: true. */
  enableFallbacks?: boolean;
  /** Enable same-provider auth profile rotation before cross-provider fallback. Default: true. */
  enableCredentialPool?: boolean;
  /** Explicit same-provider credential pool candidates, mainly for tests and controlled embedding. */
  credentialPoolProviders?: RuntimeFallbackProvider[];
  /** Explicit fallback providers, mainly for tests and controlled embedding. */
  fallbackProviders?: RuntimeFallbackProvider[];
  /** True when the model passed to the constructor was requested explicitly (e.g. CLI `-m`). */
  explicitModel?: boolean;
}

export interface CodeBuddyResponse {
  /** Response identifier, when available. */
  id?: string;
  /** Model that actually produced the response, when the provider exposes it. */
  model?: string;
  /** True when the provider stopped at an output-token ceiling. */
  truncated?: boolean;
  /** False when the caller requested search but the provider could not honor it. */
  searchHonored?: boolean;
  choices: Array<{
    message: {
      role: string;
      content: string | null;
      tool_calls?: CodeBuddyToolCall[];
      anthropic_content?: AnthropicContentBlock[];
      anthropic_advisor_state?: import('./providers/anthropic-advisor.js').AdvisorConversationState;
    };
    finish_reason: string;
  }>;
  usage?: {
    cost?: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** Cached prompt tokens (including Gemini implicit caching). */
    cached_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
    input_tokens?: number;
    cache_read_input_tokens?: number;
    costParts?: import('./providers/anthropic-advisor.js').AdvisorCostPart[];
    iterations?: import('./providers/anthropic-message-codec.js').AnthropicUsage['iterations'];
    cache_creation_input_tokens?: number;
    cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number };
  };
}

export class CodeBuddyClient {
  private currentModel: string = clientRuntime.models.default;
  /** Track the last model that was explicitly requested by the user */
  private lastRequestedModel: string | undefined;
  /** Track the last effective model that actually responded */
  private lastEffectiveModel: string | undefined;
  private defaultMaxTokens: number;
  private baseURL: string;
  private apiKey: string;
  private isGeminiProvider: boolean = false;
  private geminiRequestTimeoutMs: number;
  private circuitBreakerConfig: Partial<CircuitBreakerConfig> | undefined;
  private defaultThinkingLevel: GeminiThinkingLevel | undefined;
  private defaultGoogleSearch: boolean | undefined;
  /** Strategy for native Gemini API calls — non-null only when isGeminiProvider. */
  private anthropicProvider: AnthropicMessagesProvider | null = null;
  private geminiProvider: GeminiNativeProvider | null = null;
  /** Strategy for OpenAI-compat backends — non-null only when NOT isGeminiProvider. */
  private openaiCompatProvider: OpenAICompatProvider | null = null;
  /** Strategy for ChatGPT Codex Responses backend (OAuth, configured account). */
  private chatgptProvider: ChatGptResponsesProvider | null = null;
  /** True when routed through ChatGPT Responses (apiKey sentinel or matching baseURL). */
  private isChatGptProvider: boolean = false;
  /** Strategy that wraps the local `gemini` CLI binary as a subprocess. */
  private geminiCliProvider: GeminiCliProvider | null = null;
  /** True when routed through the Gemini CLI subprocess. */
  private isGeminiCliProvider: boolean = false;
  /** Strategy that wraps the local Antigravity (`agy`) CLI. */
  private agyCliProvider: AgyCliProvider | null = null;
  /** True when routed through the Antigravity CLI subprocess. */
  private isAgyCliProvider: boolean = false;
  private claudeCliProvider: ClaudeCliProvider | null = null;
  private isClaudeCliProvider: boolean = false;
  /** Same-provider auth profile candidates, tried before cross-provider fallback. */
  private credentialPoolProviders: RuntimeFallbackProvider[] = [];
  /** Hermes-style cross-provider fallback candidates, tried per failed chat turn. */
  private readonly enableFallbacks: boolean;
  private fallbackProviders: RuntimeFallbackProvider[] = [];
  /** True after a declared failover until the original provider is healthy again. */
  private didDeclaredFailover = false;
  private activeFallback?: RuntimeFallbackProvider;
  /** Lazy default chain (authenticated registry) for CODEBUDDY_PROVIDER_FALLBACK. */
  private defaultDeclaredChain?: Promise<RuntimeFallbackProvider[]>;

  /**
   * Configure the circuit breaker for this client.
   * Once configured, calls with `circuitBreaker: true` in ChatOptions
   * will be wrapped with the circuit breaker for the provider.
   */
  /**
   * Set default thinking level for Gemini 3.x models (from settings).
   */
  setDefaultThinkingLevel(level: GeminiThinkingLevel): void {
    this.defaultThinkingLevel = level;
    this.geminiProvider?.setDefaultThinkingLevel(level);
    this.chatgptProvider?.setDefaultReasoningEffort(level);
    logger.debug('Default Gemini thinkingLevel set from settings', { level });
  }

  /**
   * Enable Gemini's native server-side Google Search grounding by default
   * for every request through this client. Per-call `ChatOptions.googleSearch`
   * still takes precedence (including `false` to force off).
   */
  setDefaultGoogleSearch(enabled: boolean): void {
    this.defaultGoogleSearch = enabled;
    this.geminiProvider?.setDefaultGoogleSearch(enabled);
    logger.debug('Default Gemini googleSearch grounding set', { enabled });
  }

  setCircuitBreakerConfig(config: Partial<CircuitBreakerConfig>): void {
    this.circuitBreakerConfig = config;
    // Provider reads via getter at call-time, so no propagation needed.
  }

  /**
   * Override the cross-provider fallback list after construction. Used by the
   * active-LLM registry to auto-populate failover from the user's live logins.
   * `chatWithProviderFallback` reads this per-call, so it takes effect immediately.
   */
  setRuntimeFallbackProviders(providers: RuntimeFallbackProvider[]): void {
    this.fallbackProviders = providers;
  }

  constructor(apiKey: string, model?: string, baseURL?: string, options: CodeBuddyClientOptions = {}) {
    // Validate API key
    if (!apiKey || typeof apiKey !== 'string') {
      throw new Error('API key is required and must be a non-empty string');
    }
    if (apiKey.trim().length === 0) {
      throw new Error('API key cannot be empty or whitespace only');
    }

    const selectedBaseURL = baseURL ?? (apiKey === CLAUDE_CLI_SENTINEL
      ? CLAUDE_CLI_BASE_URL : addressOfKey(apiKey) ?? process.env[clientRuntime.env.baseUrl] ?? DEFAULT_BASE_URL);
    // Subprocess providers use synthetic baseURL strings that
    // don't pass URL validation. Skip normalization in that case — the
    // baseURL is informational only, the actual transport is the local
    // child process.
    const isSubprocessProvider =
      apiKey === GEMINI_CLI_SENTINEL ||
      selectedBaseURL.startsWith(clientRuntime.endpoints.geminiCliPrefix) ||
      apiKey === AGY_CLI_SENTINEL ||
      selectedBaseURL.startsWith(clientRuntime.endpoints.agyCliPrefix) ||
      apiKey === CLAUDE_CLI_SENTINEL ||
      selectedBaseURL.startsWith(clientRuntime.endpoints.claudeCliPrefix);
    this.baseURL = isSubprocessProvider
      ? selectedBaseURL.replace(/\/$/, '')
      : normalizeBaseURL(selectedBaseURL);
    this.apiKey = apiKey;

    // Detect Gemini provider by scheme + host + path, not by a substring of the URL.
    this.isGeminiProvider = isDirectGeminiBaseURL(this.baseURL);
    // Detect ChatGPT Codex (OAuth subscription auth). Either the sentinel
    // apiKey set by the auto-detect chain, or an explicit baseURL pointing
    // at the Codex Responses backend. The sentinel never overrides an address
    // the caller chose.
    this.isChatGptProvider =
      (apiKey === CHATGPT_OAUTH_SENTINEL && baseURL === undefined) ||
      isDirectChatGptBaseURL(this.baseURL);
    // Detect Gemini CLI subprocess provider. Sentinel apiKey or the
    // synthetic `gemini-cli://` baseURL prefix select this strategy.
    this.isGeminiCliProvider =
      apiKey === GEMINI_CLI_SENTINEL ||
      this.baseURL.startsWith(clientRuntime.endpoints.geminiCliPrefix);
    this.isAgyCliProvider =
      apiKey === AGY_CLI_SENTINEL ||
      this.baseURL.startsWith(clientRuntime.endpoints.agyCliPrefix);
    this.isClaudeCliProvider =
      apiKey === CLAUDE_CLI_SENTINEL || this.baseURL.startsWith(clientRuntime.endpoints.claudeCliPrefix);
    if (this.isClaudeCliProvider) {
      this.isGeminiProvider = false;
      this.isChatGptProvider = false;
      this.isGeminiCliProvider = false;
      this.isAgyCliProvider = false;
      model = model || process.env[clientRuntime.env.claudeModel] || CLAUDE_CLI_DEFAULT_MODEL;
      this.currentModel = model;
    }
    const envGeminiTimeout = Number(
      process.env[clientRuntime.env.geminiTimeout] || process.env[clientRuntime.env.requestTimeout]
    );
    this.geminiRequestTimeoutMs =
      Number.isFinite(envGeminiTimeout) && envGeminiTimeout >= clientRuntime.defaults.minimumGeminiTimeoutMs
        ? envGeminiTimeout
        : clientRuntime.defaults.geminiTimeoutMs;

    // Env var opt-in for default Google Search grounding (only meaningful
    // for Gemini-native; OpenAI-compat path ignores it).
    if (process.env[clientRuntime.env.googleSearch] === '1') {
      this.defaultGoogleSearch = true;
    }

    this.defaultMaxTokens = this.outputLimitOf(model || this.currentModel);

    // Instantiate the active strategy. Exactly one of geminiProvider /
    // openaiCompatProvider / chatgptProvider is non-null. defaultMaxTokens
    // is resolved first so the provider gets the same value the legacy
    // methods used.
    if (this.isClaudeCliProvider) {
      const timeout = Number(process.env[clientRuntime.env.claudeTimeout]);
      this.claudeCliProvider = new ClaudeCliProvider({
        binaryPath: process.env[clientRuntime.env.claudePath] || clientRuntime.defaults.claudeBinary,
        model,
        requestTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
      });
    } else if (isDirectAnthropic(this.baseURL) && process.env[clientRuntime.env.anthropicNative] !== 'false') {
      this.anthropicProvider = new AnthropicMessagesProvider({
        apiKey: this.apiKey, baseURL: this.baseURL, model: model || this.currentModel,
        defaultMaxTokens: this.defaultMaxTokens,
      });
    } else if (this.isGeminiProvider) {
      this.geminiProvider = new GeminiNativeProvider({
        apiKey: this.apiKey,
        baseURL: this.baseURL,
        model: model || this.currentModel,
        defaultMaxTokens: this.defaultMaxTokens,
        geminiRequestTimeoutMs: this.geminiRequestTimeoutMs,
        defaultThinkingLevel: this.defaultThinkingLevel,
        defaultGoogleSearch: this.defaultGoogleSearch,
      });
    } else if (this.isChatGptProvider) {
      // Lazy-imported via dynamic require to avoid circular init in tests.
      // The auth provider closure runs on every request → opportunistic
      // refresh stays automatic.
      this.chatgptProvider = new ChatGptResponsesProvider({
        authProvider: async () => {
          const { getChatGptAuth } = await import('../providers/codex-oauth.js');
          return getChatGptAuth();
        },
        refreshAuth: async () => {
          // A 401 is authoritative even when last_refresh is recent: force
          // token rotation instead of retrying the same rejected bearer.
          const { refreshChatGptAuth } = await import('../providers/codex-oauth.js');
          return refreshChatGptAuth();
        },
        modelCatalogProvider: async (auth) => {
          const { discoverChatGptModels } = await import('../providers/chatgpt-models.js');
          return discoverChatGptModels(auth);
        },
        model: model || this.currentModel,
        ...(options.explicitModel ? { explicitModel: true } : {}),
        defaultMaxTokens: this.defaultMaxTokens,
        defaultReasoningEffort: process.env[clientRuntime.env.codexReasoningEffort],
        projectDir: process.cwd(),
      });
    } else if (this.isGeminiCliProvider) {
      // Wrap the local `gemini` binary as a subprocess. The path comes
      // from `GEMINI_CLI_PATH` (env), with `gemini` in PATH as fallback —
      // when the binary is missing the constructor throws so the failure
      // surfaces immediately at fleet boot rather than at first dispatch.
      const binaryPath = process.env[clientRuntime.env.geminiPath] || clientRuntime.defaults.geminiBinary;
      this.geminiCliProvider = new GeminiCliProvider({
        binaryPath,
        model: model || this.currentModel,
        defaultMaxTokens: this.defaultMaxTokens,
      });
    } else if (this.isAgyCliProvider) {
      const binaryPath = process.env[clientRuntime.env.agyPath] || clientRuntime.defaults.agyBinary;
      const configuredTimeout = Number(process.env[clientRuntime.env.agyTimeout]);
      this.agyCliProvider = new AgyCliProvider({
        binaryPath,
        model: model || this.currentModel,
        defaultMaxTokens: this.defaultMaxTokens,
        requestTimeoutMs:
          Number.isFinite(configuredTimeout) && configuredTimeout >= clientRuntime.defaults.minimumGeminiTimeoutMs
            ? configuredTimeout
            : undefined,
      });
    } else {
      this.openaiCompatProvider = new OpenAICompatProvider({
        apiKey: this.apiKey,
        baseURL: this.baseURL,
        model: model || this.currentModel,
        defaultMaxTokens: this.defaultMaxTokens,
        // Read at call-time so changes from setCircuitBreakerConfig() propagate.
        getCircuitBreakerConfig: () => this.circuitBreakerConfig,
      });
    }
    if (model) {
      // Validate model type
      if (typeof model !== 'string') {
        throw new Error('Model name must be a string');
      }
      // Validate model (non-strict to allow custom models)
      validateModel(model, false);

      this.currentModel = model;

      // Log warning if model is not officially supported
      const modelInfo = getModelInfo(model);
      if (!modelInfo.isSupported) {
        logger.warn(
          `Model '${model}' is not officially supported. Using default token limits.`
        );
      }
    }

    this.enableFallbacks = options.enableFallbacks !== false;
    if (this.enableFallbacks) {
      if (options.enableCredentialPool !== false) {
        this.credentialPoolProviders = options.credentialPoolProviders ?? resolveRuntimeCredentialPoolProviders({
          active: {
            apiKey: this.apiKey,
            baseURL: this.baseURL,
            model: this.currentModel,
          },
        });
      }
      this.fallbackProviders = options.fallbackProviders ?? resolveRuntimeFallbackProviders({
        active: {
          apiKey: this.apiKey,
          baseURL: this.baseURL,
          model: this.currentModel,
        },
      });
      if (isDeclaredProviderFallbackEnabled() && !options.fallbackProviders) {
        const declared = resolveDeclaredFallbackProviders({
          active: {
            provider: this.getRuntimeProviderId(),
            apiKey: this.apiKey,
            baseURL: this.baseURL,
            model: this.currentModel,
          },
        });
        if (declared.length > 0) this.fallbackProviders = declared;
      }
    }
  }

  /**
   * Observability only: a failure to name or record the effective call must
   * never turn a completed LLM response into an error (and thus a failover).
   */
  private noteEffectiveCall(model: string | null): void {
    try {
      recordEffectiveCall({ provider: this.getRuntimeProviderId(), model });
    } catch {
      /* ignored on purpose */
    }
  }

  private getRuntimeProviderId(): string {
    if (this.isChatGptProvider) return 'chatgpt';
    if (this.isGeminiProvider) return 'gemini';
    if (this.isGeminiCliProvider) return 'gemini-cli';
    if (this.isAgyCliProvider) return 'agy-cli';
    if (this.isClaudeCliProvider) return 'claude-cli';
    const inferred = inferRuntimeProviderIdFromBaseURL(this.baseURL);
    // Host-only catalogue inference must not revive a Gemini or ChatGPT
    // identity that the scheme/host/path check already refused.
    if (inferred === 'chatgpt' || inferred === 'gemini') return 'custom';
    return inferred ?? 'custom';
  }

  private usesDeclaredFailover(opts?: ChatOptions): boolean {
    return this.enableFallbacks && isDeclaredProviderFallbackEnabled() && !opts?.disableProviderFallback;
  }

  private unavailablePrimaryError(): Error {
    const id = this.getRuntimeProviderId();
    const entry = getProviderHealthEntry(id);
    return new Error(
      entry?.message || `Provider ${id} is unavailable (${entry?.kind ?? 'outage'})`,
    );
  }

  private maybeReturnToOriginal(opts: ChatOptions): void {
    if (!this.usesDeclaredFailover(opts) || !this.didDeclaredFailover) return;
    const id = this.getRuntimeProviderId();
    if (isProviderUnavailable(id)) return;
    notifyProviderReturn(id);
    this.activeFallback = undefined;
    this.didDeclaredFailover = false;
    recordProviderSuccess(id);
  }

  /**
   * Probe the model to check if it supports function calling
   * Makes a quick test request with a simple tool
   * Uses promise-based locking to prevent concurrent probes
   */
  /**
   * Probe the model to check if it supports function calling.
   * Delegates to the OpenAI-compat strategy. Gemini doesn't probe — it
   * returns true unconditionally because the native API supports tools.
   */
  async probeToolSupport(): Promise<boolean> {
    if (this.openaiCompatProvider) {
      return this.openaiCompatProvider.probeToolSupport();
    }
    return true;
  }

  /** `CODEBUDDY_MAX_TOKENS`, else the output limit known for the model. */
  private outputLimitOf(model: string): number {
    const envMax = Number(process.env[clientRuntime.env.maxTokens]);
    if (Number.isFinite(envMax) && envMax > 0) return envMax;
    return explainModelToolConfig(model, this.baseURL).config.maxOutputTokens ?? clientRuntime.defaults.defaultMaxTokens;
  }

  /** Follow the limits of the current model once its provider has announced them. */
  refreshModelLimits(): void {
    const next = this.outputLimitOf(this.currentModel);
    if (next === this.defaultMaxTokens) return;
    this.defaultMaxTokens = next;
    this.anthropicProvider?.setDefaultMaxTokens(this.defaultMaxTokens);
    this.geminiProvider?.setDefaultMaxTokens(this.defaultMaxTokens);
    this.openaiCompatProvider?.setDefaultMaxTokens(this.defaultMaxTokens);
  }

  setModel(model: string, explicit = true): void {
    // Validate model input
    if (!model || typeof model !== 'string') {
      throw new Error('Model name is required and must be a non-empty string');
    }
    if (model.trim().length === 0) {
      throw new Error('Model name cannot be empty or whitespace only');
    }
    // Validate model (non-strict to allow custom models)
    validateModel(model, false);

    const modelInfo = getModelInfo(model);
    if (!modelInfo.isSupported) {
      logger.warn(
        `Model '${model}' is not officially supported. Using default token limits.`
      );
    }

    this.currentModel = model;
    this.anthropicProvider?.setModel(model);
    this.geminiProvider?.setModel(model);
    this.openaiCompatProvider?.setModel(model);
    this.chatgptProvider?.setModel(model, explicit);
    this.geminiCliProvider?.setModel(model);
    this.agyCliProvider?.setModel(model);
    this.claudeCliProvider?.setModel(model);
    this.refreshModelLimits();
  }

  getCurrentModel(): string {
    return this.currentModel;
  }

  /** Model answering now: the failover target while one is active. */
  getServingModel(): string {
    return this.activeFallback?.model ?? this.currentModel;
  }

  /**
   * Get the last model that was explicitly requested by the user
   */
  getLastRequestedModel(): string | undefined {
    return this.lastRequestedModel;
  }

  /**
   * Get the last effective model that actually responded
   */
  getLastEffectiveModel(): string | undefined {
    // A provider that remaps the requested model (ChatGPT/Codex) knows better
    // than the response echo; prefer its record when it has served a request.
    const providerEffective =
      this.chatgptProvider && typeof this.chatgptProvider.getEffectiveModel === 'function'
        ? this.chatgptProvider.getEffectiveModel()
        : undefined;
    return providerEffective ?? this.lastEffectiveModel;
  }

  /**
   * True when the active strategy is a flat-fee plan, not a per-token API.
   * ChatGPT Codex, Gemini CLI, Antigravity CLI and Claude CLI are strategies.
   * xAI shares one host between SuperGrok OAuth and API keys, so the match is
   * the configured host plus the stored access token. A failover target is
   * judged on its own URL and key. Cost displays report a marginal $0 here.
   */
  isSubscriptionAuth(): boolean {
    if (this.isChatGptProvider || this.isGeminiCliProvider || this.isAgyCliProvider || this.isClaudeCliProvider) {
      return true;
    }
    const baseURL = this.activeFallback?.baseURL ?? this.baseURL;
    const apiKey = this.activeFallback?.apiKey ?? this.apiKey;
    return isXaiSubscriptionCredential(baseURL, apiKey);
  }

  getBaseURL(): string {
    return this.baseURL;
  }

  getApiKey(): string {
    return this.apiKey;
  }

  /**
   * Derive a human-readable provider name from the base URL.
   */
  getProviderName(): string {
    if (this.isChatGptProvider) return 'ChatGPT (OAuth)';
    if (this.isGeminiCliProvider) return 'Gemini CLI (Ultra)';
    if (this.isAgyCliProvider) return 'Antigravity CLI (Ultra)';
    if (this.isClaudeCliProvider) return 'Claude Code CLI (subscription)';
    const url = this.baseURL.toLowerCase();
    if (isDirectChatGptBaseURL(this.baseURL)) return 'ChatGPT (OAuth)';
    if (isDirectGeminiBaseURL(this.baseURL)) return 'Gemini';
    for (const provider of clientRuntime.providerNames) {
      if (provider.patterns.some(pattern => url.includes(pattern))) return provider.name;
    }
    // An Ollama or LM Studio server on another machine of the network is
    // still a local runtime ($0), not a hosted API.
    if (new RegExp(clientRuntime.endpoints.localPortPattern).test(url) || this.isEffectiveTargetLocal()) return 'Local';
    return 'API';
  }

  getCurrentProvider(): string {
    return this.activeFallback?.provider ?? this.getRuntimeProviderId();
  }

  getCurrentBaseUrl(): string {
    return this.activeFallback?.baseURL ?? this.baseURL;
  }

  isEffectiveTargetLocal(): boolean {
    // Cost accounting: a self-hosted runtime is unmetered even on another machine.
    // Permission to contact it is checked separately by isLocalFailoverCandidate.
    const unmetered = (target: RuntimeFallbackProvider) => target.authMode === 'local' && target.provider !== 'omniroute';
    if (this.activeFallback) return unmetered(this.activeFallback);
    if (this.usesDeclaredFailover() && isProviderUnavailable(this.getRuntimeProviderId())) {
      const first = this.fallbackProviders[0] ?? this.credentialPoolProviders[0];
      if (first) return unmetered(first);
    }
    if (process.env[clientRuntime.env.provider]?.trim() && !isLocalLlmProvider()) return false;
    const activeUrl = this.getCurrentBaseUrl();
    return isLocalRequestUrl(activeUrl) || isPrivateLocalRuntimeUrl(activeUrl);
  }

  /**
   * Get prompt cache statistics. Delegates to the OpenAI-compat strategy.
   * Gemini usage is reported per response; this legacy aggregate is compat-only.
   */
  isAnthropicNative(): boolean { return this.anthropicProvider !== null; }

  isOpenAICompatible(): boolean { return this.openaiCompatProvider !== null; }

  getAnthropicCacheDiagnostics(): AnthropicCacheDiagnostic[] {
    return this.anthropicProvider?.getCacheDiagnostics() ?? [];
  }

  getPromptCacheStats(): { hits: number; misses: number; hitRatio: number } {
    if (this.anthropicProvider) return this.anthropicProvider.getPromptCacheStats();
    if (this.openaiCompatProvider) {
      return this.openaiCompatProvider.getPromptCacheStats();
    }
    return { hits: 0, misses: 0, hitRatio: 0 };
  }

  /**
   * Check if using Gemini provider
   */
  isGemini(): boolean {
    return this.isGeminiProvider;
  }

  resetAdvisorConversation(): void { this.anthropicProvider?.resetConversation(); }

  async chat(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    options?: string | ChatOptions,
    searchOptions?: SearchOptions
  ): Promise<CodeBuddyResponse> {
    // Validate messages
    if (!messages || !Array.isArray(messages)) {
      throw new Error('Messages must be a non-empty array');
    }
    if (messages.length === 0) {
      throw new Error('Messages array cannot be empty');
    }
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') {
        throw new Error(`Message at index ${i} must be an object`);
      }
      if (!msg.role || typeof msg.role !== 'string') {
        throw new Error(`Message at index ${i} must have a valid 'role' field`);
      }
      if (!['system', 'user', 'assistant', 'tool'].includes(msg.role)) {
        throw new Error(`Message at index ${i} has invalid role '${msg.role}'. Must be one of: system, user, assistant, tool`);
      }
    }

    // Support both old signature (model as string) and new signature (options object)
    const opts: ChatOptions = typeof options === "string"
      ? { model: options, searchOptions }
      : options || {};

    // Track the requested model
    const requestedModel = opts.model ?? this.currentModel;

    const finish = (response: CodeBuddyResponse): CodeBuddyResponse => {
      this.lastRequestedModel = requestedModel;
      this.lastEffectiveModel = response.model ?? requestedModel;
      return response;
    };

    if (this.usesDeclaredFailover(opts) && isProviderUnavailable(this.getRuntimeProviderId())) {
      return finish(await this.chatWithDeclaredFailover(
        this.unavailablePrimaryError(),
        messages,
        tools,
        opts,
        searchOptions,
        { skippedPrimary: true },
      ));
    }
    this.maybeReturnToOriginal(opts);

    // Dispatch to the active strategy.
    try {
      const response = await this.dispatchChat(messages, tools, opts, searchOptions);
      recordProviderSuccess(this.getRuntimeProviderId());
      this.noteEffectiveCall(this.chatgptProvider?.getEffectiveModel() ?? response.model ?? null);
      return finish(response);
    } catch (error) {
      if (opts.signal?.aborted) {
        throw createAbortError('Chat request aborted by caller');
      }
      if (this.usesDeclaredFailover(opts)) {
        return finish(await this.chatWithDeclaredFailover(error, messages, tools, opts, searchOptions));
      }
      return finish(await this.chatWithProviderFallback(error, messages, tools, opts, searchOptions));
    }
  }

  private async dispatchChat(
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[] | undefined,
    opts: ChatOptions,
    searchOptions?: SearchOptions,
  ): Promise<CodeBuddyResponse> {
    assertAddressAllowed(undefined, this.inferenceAddress(), 'chat');
    this.refreshModelLimits();
    if (this.anthropicProvider) return this.anthropicProvider.chat(messages, tools, opts);
    messages = withoutAnthropicMetadata(messages);
    if (this.geminiProvider) return this.geminiProvider.chat(messages, tools, opts);
    if (this.chatgptProvider) {
      return this.chatgptProvider.chat(messages, tools, opts);
    }
    if (this.claudeCliProvider) return this.claudeCliProvider.chat(messages, tools, opts);
    if (this.geminiCliProvider) {
      return this.geminiCliProvider.chat(messages, tools, opts);
    }
    if (this.agyCliProvider) {
      return this.agyCliProvider.chat(messages, tools, opts);
    }
    return this.openaiCompatProvider!.chat(messages, tools, opts, searchOptions);
  }

  /** Where the prompt really goes. These transports ignore `baseURL`, which may then name a local server. */
  private inferenceAddress(): string {
    if (this.chatgptProvider) return CHATGPT_RESPONSES_BASE_URL;
    if (this.claudeCliProvider) return CLAUDE_CLI_BASE_URL;
    if (this.geminiCliProvider) return GEMINI_CLI_BASE_URL;
    if (this.agyCliProvider) return AGY_CLI_BASE_URL;
    return this.baseURL;
  }

  /** Local-only variables also bind the fallback list of the default path. */
  private undeclaredFallbackCandidates(): RuntimeFallbackProvider[] {
    if (!this.enableFallbacks) return [];
    const localOnly = isFailoverLocalOnly();
    return [
      ...this.credentialPoolProviders,
      ...this.fallbackProviders,
    ].filter((item) => !localOnly || isLocalFailoverCandidate(item));
  }

  private async chatWithProviderFallback(
    primaryError: unknown,
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[] | undefined,
    opts: ChatOptions,
    searchOptions?: SearchOptions,
  ): Promise<CodeBuddyResponse> {
    const fallbackCandidates = this.undeclaredFallbackCandidates();

    if (opts.disableProviderFallback || fallbackCandidates.length === 0) {
      throw primaryError;
    }

    const fallbackOptsBase: ChatOptions = {
      ...opts,
      disableProviderFallback: true,
    };

    let dispatchedFailure: Error | undefined;
    for (const fallback of fallbackCandidates) {
      try {
        logger.warn('Primary provider failed; trying fallback provider', {
          source: 'CodeBuddyClient',
          primaryProvider: this.getProviderName(),
          fallbackProvider: fallback.provider,
          fallbackModel: fallback.model,
          fallbackSource: fallback.fallbackSource,
          profileId: fallback.profileId,
          error: primaryError instanceof Error ? primaryError.message : String(primaryError),
        });

        const fallbackClient = new CodeBuddyClient(
          fallback.apiKey,
          fallback.model,
          fallback.baseURL,
          { enableFallbacks: false },
        );
        if (this.circuitBreakerConfig) {
          fallbackClient.setCircuitBreakerConfig(this.circuitBreakerConfig);
        }

        const response = await fallbackClient.chat(messages, tools, {
          ...fallbackOptsBase,
          model: fallback.model,
        }, searchOptions);
        recordRuntimeFallbackSuccess(fallback);
        return response;
      } catch (fallbackError) {
        if (primaryError instanceof BeforeSendError && !(fallbackError instanceof BeforeSendError)) {
          const detail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          dispatchedFailure = new Error(`${primaryError.message} Fallback ${fallback.provider} failed: ${detail}`, { cause: fallbackError });
        }
        if (opts.signal?.aborted) {
          throw createAbortError('Chat request aborted by caller');
        }
        recordRuntimeFallbackFailure(fallback, fallbackError);
        logger.warn('Fallback provider failed', {
          source: 'CodeBuddyClient',
          fallbackProvider: fallback.provider,
          fallbackModel: fallback.model,
          fallbackSource: fallback.fallbackSource,
          profileId: fallback.profileId,
          error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        });
      }
    }

    throw dispatchedFailure ?? primaryError;
  }

  private skipDeclaredTargetIfTooSmall(
    fallback: RuntimeFallbackProvider,
    handed: FailoverHandoffResult,
  ): FailoverAttemptDetail | undefined {
    if (!isFailoverTargetTooSmall(handed.estimatedTokens, handed.contextWindow)) return undefined;
    const target = `${fallback.provider}:${fallback.model}`;
    const message = `contexte ${formatContextTokensK(handed.contextWindow)} < ${formatContextTokensK(handed.estimatedTokens)}`;
    logger.warn(
      formatSkippedFailoverTargetLog(target, handed.contextWindow, handed.estimatedTokens),
      {
        source: 'CodeBuddyClient',
        toProvider: fallback.provider,
        toModel: fallback.model,
        estimatedTokens: handed.estimatedTokens,
        contextWindow: handed.contextWindow,
      },
    );
    return { target, status: 'skipped', message };
  }

  private async listDeclaredFailoverCandidates(): Promise<RuntimeFallbackProvider[]> {
    const localOnly = isFailoverLocalOnly();
    const listed = filterHealthyFallbacks([
      ...this.credentialPoolProviders,
      ...this.fallbackProviders,
    ]).filter((item) => {
      if (!item.apiKey) return false;
      if (localOnly && !isLocalFailoverCandidate(item)) {
        return false;
      }
      return true;
    });
    if (listed.length > 0) return listed;
    this.defaultDeclaredChain ??= resolveDefaultFailoverProviders({
      active: {
        provider: this.getRuntimeProviderId(),
        apiKey: this.apiKey,
        baseURL: this.baseURL,
        model: this.currentModel,
      },
      localOnly,
    });
    const extra = await this.defaultDeclaredChain;
    return filterHealthyFallbacks(extra).filter((item) => item.apiKey && (!localOnly || isLocalFailoverCandidate(item)));
  }

  private async chatWithDeclaredFailover(
    primaryError: unknown,
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[] | undefined,
    opts: ChatOptions,
    searchOptions: SearchOptions | undefined,
    flags: { skippedPrimary?: boolean } = {},
  ): Promise<CodeBuddyResponse> {
    const primaryId = this.getRuntimeProviderId();
    const errorMessage = primaryError instanceof Error ? primaryError.message : String(primaryError);
    const prior = flags.skippedPrimary ? getProviderHealthEntry(primaryId) : undefined;
    const classification = flags.skippedPrimary
      ? {
          kind: prior?.kind ?? 'quota_exhausted' as const,
          shouldFailover: prior?.kind !== 'auth' && prior?.kind !== 'other',
          resetsAt: prior?.resetsAt,
          reason: prior?.kind ?? 'quota_exhausted',
        }
      : classifyFailoverKind(primaryError);

    if (!classification.shouldFailover) {
      if (classification.kind === 'auth') {
        notifyAuthFailure(primaryId, errorMessage);
        recordProviderFailure(primaryId, 'auth', {
          message: errorMessage,
          lastModel: this.currentModel,
        });
      }
      throw primaryError;
    }

    if (!flags.skippedPrimary) {
      recordProviderFailure(primaryId, classification.kind, {
        message: errorMessage,
        resetsAt: classification.resetsAt,
        lastModel: this.currentModel,
        resetsInSeconds: extractResetsInSeconds(primaryError),
      });
    }

    const candidates = await this.listDeclaredFailoverCandidates();
    if (candidates.length === 0) throw primaryError;

    const fallbackOptsBase: ChatOptions = {
      ...opts,
      disableProviderFallback: true,
    };
    const attempts: FailoverAttemptDetail[] = [];

    for (const fallback of candidates) {
      try {
        const handed = await prepareFailoverHandoff(messages, tools, {
          fromProvider: primaryId,
          fromModel: this.currentModel,
          toProvider: fallback.provider,
          toModel: fallback.model,
          kind: classification.kind,
        });
        const skipped = this.skipDeclaredTargetIfTooSmall(fallback, handed);
        if (skipped) {
          attempts.push(skipped);
          continue;
        }
        this.activeFallback = fallback;
        const fallbackClient = new CodeBuddyClient(
          fallback.apiKey,
          fallback.model,
          fallback.baseURL,
          { enableFallbacks: false },
        );
        if (this.circuitBreakerConfig) {
          fallbackClient.setCircuitBreakerConfig(this.circuitBreakerConfig);
        }
        const response = await fallbackClient.chat(handed.messages, handed.tools, {
          ...fallbackOptsBase,
          model: fallback.model,
        }, searchOptions);
        notifyProviderFallback({
          fromProvider: primaryId,
          fromModel: this.currentModel,
          toProvider: fallback.provider,
          toModel: fallback.model,
          kind: classification.kind,
          resetsAt: classification.resetsAt,
        });
        recordRuntimeFallbackSuccess(fallback);
        recordProviderSuccess(fallback.provider);
        this.didDeclaredFailover = true;
        return response;
      } catch (fallbackError) {
        if (opts.signal?.aborted) {
          throw createAbortError('Chat request aborted by caller');
        }
        recordRuntimeFallbackFailure(fallback, fallbackError);
        attempts.push(describeFailoverAttempt(`${fallback.provider}:${fallback.model}`, fallbackError));
        const fbKind = classifyFailoverKind(fallbackError);
        if (fbKind.shouldFailover) {
          recordProviderFailure(fallback.provider, fbKind.kind, {
            message: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            resetsAt: fbKind.resetsAt,
            lastModel: fallback.model,
            resetsInSeconds: extractResetsInSeconds(fallbackError),
          });
        }
        logger.warn('Declared fallback provider failed', {
          source: 'CodeBuddyClient',
          fallbackProvider: fallback.provider,
          fallbackModel: fallback.model,
          error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        });
      }
    }

    this.activeFallback = undefined;
    throw new ProviderFailoverExhaustedError(primaryError, attempts);
  }

  async *chatStream(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    options?: string | ChatOptions,
    searchOptions?: SearchOptions
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    // Support both old signature (model as string) and new signature (options object)
    const opts: ChatOptions = typeof options === "string"
      ? { model: options, searchOptions }
      : options || {};

    // Resolve retry opt-in. Per-call `streamRetry` wins over env var when
    // explicitly set (including `false`, which forces no retry).
    const envOptIn = process.env[clientRuntime.env.streamRetry] === '1';
    const callOptIn = opts.streamRetry;
    const retryEnabled = callOptIn !== undefined ? !!callOptIn : envOptIn;
    const retryOpts = typeof callOptIn === 'object' && callOptIn !== null ? callOptIn : {};
    // Streaming is the headless path: record the requested model here too (MODELLABEL1).
    this.lastRequestedModel = opts.model ?? this.currentModel;

    if (this.usesDeclaredFailover(opts) && isProviderUnavailable(this.getRuntimeProviderId())) {
      yield* this.chatStreamWithDeclaredFailover(
        this.unavailablePrimaryError(),
        messages,
        tools,
        opts,
        searchOptions,
        { skippedPrimary: true },
      );
      return;
    }
    this.maybeReturnToOriginal(opts);

    const primaryFactory = (): AsyncGenerator<ChatCompletionChunk, void, unknown> =>
      this.dispatchChatStream(messages, tools, opts, searchOptions);

    let yieldedAnyChunk = false;
    let observedModel: string | null = null;
    try {
      // Inside the `try`: a refusal before any request reaches the fallback as well.
      const primaryStream = retryEnabled
        ? withStreamRetry(primaryFactory, { ...retryOpts, signal: opts.signal })
        : primaryFactory();
      for await (const chunk of primaryStream) {
        const effectiveModel = this.chatgptProvider?.getEffectiveModel() ?? chunk.model ?? null;
        if (!yieldedAnyChunk || (effectiveModel && effectiveModel !== observedModel)) {
          this.noteEffectiveCall(effectiveModel);
          observedModel = effectiveModel;
        }
        yieldedAnyChunk = true;
        yield chunk;
      }
      if (yieldedAnyChunk) recordProviderSuccess(this.getRuntimeProviderId());
    } catch (error) {
      if (opts.signal?.aborted) {
        throw createAbortError('Chat stream aborted by caller');
      }
      if (yieldedAnyChunk) {
        throw error;
      }
      if (this.usesDeclaredFailover(opts)) {
        yield* this.chatStreamWithDeclaredFailover(error, messages, tools, opts, searchOptions);
        return;
      }
      yield* this.chatStreamWithProviderFallback(error, messages, tools, opts, searchOptions);
    }
  }

  private dispatchChatStream(
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[] | undefined,
    opts: ChatOptions,
    searchOptions?: SearchOptions,
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    assertAddressAllowed(undefined, this.inferenceAddress(), 'chat');
    this.refreshModelLimits();
    if (this.anthropicProvider) return this.anthropicProvider.chatStream(messages, tools, opts);
    messages = withoutAnthropicMetadata(messages);
    if (this.geminiProvider) {
      return this.geminiProvider.chatStream(messages, tools, opts);
    }
    if (this.chatgptProvider) {
      return this.chatgptProvider.chatStream(messages, tools, opts);
    }
    if (this.claudeCliProvider) return this.claudeCliProvider.chatStream(messages, tools, opts);
    if (this.geminiCliProvider) {
      return this.geminiCliProvider.chatStream(messages, tools, opts);
    }
    if (this.agyCliProvider) {
      return this.agyCliProvider.chatStream(messages, tools, opts);
    }
    return this.openaiCompatProvider!.chatStream(messages, tools, opts, searchOptions);
  }

  private async *chatStreamWithProviderFallback(
    primaryError: unknown,
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[] | undefined,
    opts: ChatOptions,
    searchOptions?: SearchOptions,
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const fallbackCandidates = this.undeclaredFallbackCandidates();

    if (opts.disableProviderFallback || fallbackCandidates.length === 0) {
      throw primaryError;
    }

    const fallbackOptsBase: ChatOptions = {
      ...opts,
      disableProviderFallback: true,
    };

    let dispatchedFailure: Error | undefined;
    for (const fallback of fallbackCandidates) {
      // Audit 2026-09-02 (D5) : visible du catch — déclaré hors du try.
      let yieldedFromThisFallback = false;
      try {
        logger.warn('Primary provider stream failed before first chunk; trying fallback provider', {
          source: 'CodeBuddyClient',
          primaryProvider: this.getProviderName(),
          fallbackProvider: fallback.provider,
          fallbackModel: fallback.model,
          fallbackSource: fallback.fallbackSource,
          profileId: fallback.profileId,
          error: primaryError instanceof Error ? primaryError.message : String(primaryError),
        });

        // Who answers decides how the answer is read (text calls) and priced.
        this.activeFallback = fallback;
        const fallbackClient = new CodeBuddyClient(
          fallback.apiKey,
          fallback.model,
          fallback.baseURL,
          { enableFallbacks: false },
        );
        if (this.circuitBreakerConfig) {
          fallbackClient.setCircuitBreakerConfig(this.circuitBreakerConfig);
        }

        // Audit 2026-09-02 (D5) : si CE secours échoue après avoir émis des
        // chunks, passer au secours suivant rejouerait toute la réponse à la
        // suite du préfixe déjà livré — réponse HYBRIDE de deux modèles sans
        // erreur. Après émission, l'échec doit se propager.
        for await (const chunk of fallbackClient.chatStream(messages, tools, {
          ...fallbackOptsBase,
          model: fallback.model,
        }, searchOptions)) {
          yieldedFromThisFallback = true;
          yield chunk;
        }
        recordRuntimeFallbackSuccess(fallback);
        return;
      } catch (fallbackError) {
        if (primaryError instanceof BeforeSendError && !(fallbackError instanceof BeforeSendError)) {
          const detail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          dispatchedFailure = new Error(`${primaryError.message} Fallback ${fallback.provider} failed: ${detail}`, { cause: fallbackError });
        }
        if (opts.signal?.aborted) {
          throw createAbortError('Chat stream aborted by caller');
        }
        if (yieldedFromThisFallback) {
          recordRuntimeFallbackFailure(fallback, fallbackError);
          logger.warn('Fallback provider stream failed AFTER emitting chunks — propagating (a further fallback would duplicate content)', {
            source: 'CodeBuddyClient',
            fallbackProvider: fallback.provider,
            fallbackModel: fallback.model,
            error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
          });
          throw fallbackError;
        }
        recordRuntimeFallbackFailure(fallback, fallbackError);
        logger.warn('Fallback provider stream failed', {
          source: 'CodeBuddyClient',
          fallbackProvider: fallback.provider,
          fallbackModel: fallback.model,
          fallbackSource: fallback.fallbackSource,
          profileId: fallback.profileId,
          error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        });
      } finally {
        // Also when the reader stops early: the next request goes to the primary.
        this.activeFallback = undefined;
      }
    }

    throw dispatchedFailure ?? primaryError;
  }

  private async *chatStreamWithDeclaredFailover(
    primaryError: unknown,
    messages: CodeBuddyMessage[],
    tools: CodeBuddyTool[] | undefined,
    opts: ChatOptions,
    searchOptions: SearchOptions | undefined,
    flags: { skippedPrimary?: boolean } = {},
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const primaryId = this.getRuntimeProviderId();
    const errorMessage = primaryError instanceof Error ? primaryError.message : String(primaryError);
    const prior = flags.skippedPrimary ? getProviderHealthEntry(primaryId) : undefined;
    const classification = flags.skippedPrimary
      ? {
          kind: prior?.kind ?? 'quota_exhausted' as const,
          shouldFailover: prior?.kind !== 'auth' && prior?.kind !== 'other',
          resetsAt: prior?.resetsAt,
          reason: prior?.kind ?? 'quota_exhausted',
        }
      : classifyFailoverKind(primaryError);

    if (!classification.shouldFailover) {
      if (classification.kind === 'auth') {
        notifyAuthFailure(primaryId, errorMessage);
        recordProviderFailure(primaryId, 'auth', {
          message: errorMessage,
          lastModel: this.currentModel,
        });
      }
      throw primaryError;
    }

    if (!flags.skippedPrimary) {
      recordProviderFailure(primaryId, classification.kind, {
        message: errorMessage,
        resetsAt: classification.resetsAt,
        lastModel: this.currentModel,
        resetsInSeconds: extractResetsInSeconds(primaryError),
      });
    }

    const candidates = await this.listDeclaredFailoverCandidates();
    if (candidates.length === 0) throw primaryError;

    const fallbackOptsBase: ChatOptions = {
      ...opts,
      disableProviderFallback: true,
    };
    const attempts: FailoverAttemptDetail[] = [];

    for (const fallback of candidates) {
      let yieldedFromThisFallback = false;
      try {
        const handed = await prepareFailoverHandoff(messages, tools, {
          fromProvider: primaryId,
          fromModel: this.currentModel,
          toProvider: fallback.provider,
          toModel: fallback.model,
          kind: classification.kind,
        });
        const skipped = this.skipDeclaredTargetIfTooSmall(fallback, handed);
        if (skipped) {
          attempts.push(skipped);
          continue;
        }
        this.activeFallback = fallback;
        const fallbackClient = new CodeBuddyClient(
          fallback.apiKey,
          fallback.model,
          fallback.baseURL,
          { enableFallbacks: false },
        );
        if (this.circuitBreakerConfig) {
          fallbackClient.setCircuitBreakerConfig(this.circuitBreakerConfig);
        }
        for await (const chunk of fallbackClient.chatStream(handed.messages, handed.tools, {
          ...fallbackOptsBase,
          model: fallback.model,
        }, searchOptions)) {
          if (!yieldedFromThisFallback) {
            notifyProviderFallback({
              fromProvider: primaryId,
              fromModel: this.currentModel,
              toProvider: fallback.provider,
              toModel: fallback.model,
              kind: classification.kind,
              resetsAt: classification.resetsAt,
            });
            recordRuntimeFallbackSuccess(fallback);
            recordProviderSuccess(fallback.provider);
            this.didDeclaredFailover = true;
          }
          yieldedFromThisFallback = true;
          yield chunk;
        }
        if (!yieldedFromThisFallback) {
          notifyProviderFallback({
            fromProvider: primaryId,
            fromModel: this.currentModel,
            toProvider: fallback.provider,
            toModel: fallback.model,
            kind: classification.kind,
            resetsAt: classification.resetsAt,
          });
          recordRuntimeFallbackSuccess(fallback);
          recordProviderSuccess(fallback.provider);
          this.didDeclaredFailover = true;
        }
        return;
      } catch (fallbackError) {
        if (opts.signal?.aborted) {
          throw createAbortError('Chat stream aborted by caller');
        }
        if (yieldedFromThisFallback) {
          recordRuntimeFallbackFailure(fallback, fallbackError);
          throw fallbackError;
        }
        recordRuntimeFallbackFailure(fallback, fallbackError);
        attempts.push(describeFailoverAttempt(`${fallback.provider}:${fallback.model}`, fallbackError));
        const fbKind = classifyFailoverKind(fallbackError);
        if (fbKind.shouldFailover) {
          recordProviderFailure(fallback.provider, fbKind.kind, {
            message: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            resetsAt: fbKind.resetsAt,
            lastModel: fallback.model,
          });
        }
      }
    }

    this.activeFallback = undefined;
    throw new ProviderFailoverExhaustedError(primaryError, attempts);
  }

  async search(
    query: string,
    searchParameters?: SearchParameters
  ): Promise<CodeBuddyResponse> {
    const searchMessage: CodeBuddyMessage = {
      role: "user",
      content: query,
    };

    const searchOptions: SearchOptions = {
      search_parameters: searchParameters || { mode: "on" },
    };

    return this.chat([searchMessage], [], undefined, searchOptions);
  }
}
