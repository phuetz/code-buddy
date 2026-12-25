import { modelFetch } from '../../providers/model-egress.js';
import { isInterleavedContext } from '../../prompts/system-message.js';
import { CLIENT_RUNTIME as clientRuntime } from '../../config/client-runtime.js';
/**
 * Gemini native provider — Vague 2 Phase B.
 *
 * Migrated verbatim from `client.ts` (rev 17b148d). The only behavioral
 * differences vs the inlined version:
 *  - logger sources renamed `'CodeBuddyClient'` → `'GeminiNativeProvider'`
 *  - public methods renamed `geminiChat`/`geminiChatStream` → `chat`/`chatStream`
 *
 * Parity with OpenAI-compat (2026-05-29):
 *  - `chat`/`chatStream` fetch calls are now wrapped in the shared circuit
 *    breaker when the caller opts in via `ChatOptions.circuitBreaker`
 *    (default off → common path unchanged).
 *  - Response rate-limit headers are parsed via `parseRateLimitHeaders` and
 *    surfaced through `/quota`.
 * Gemini usageMetadata is normalized to OpenAI token usage on both paths.
 */

import type { ChatCompletionChunk } from 'openai/resources/chat';
import { logger } from '../../utils/logger.js';
import { retry, RetryStrategies, RetryPredicates } from '../../utils/retry.js';
import { getCircuitBreaker } from '../../providers/circuit-breaker.js';
import { parseRateLimitHeaders, storeRateLimitInfo } from '../../utils/rate-limit-display.js';
import type {
  CodeBuddyMessage,
  CodeBuddyTool,
  CodeBuddyResponse,
  CodeBuddyToolCall,
  ChatOptions,
  GeminiThinkingLevel,
} from '../client.js';
import type { Provider } from './provider-interface.js';

/** Used when Gemini answers that the requested model does not exist. */
export const GEMINI_NATIVE_FALLBACK_MODEL = clientRuntime.models.geminiFallback;

export function isGeminiModelNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('404') && message.includes('models/') && message.includes('is not found');
}

export interface GeminiNativeProviderOptions {
  apiKey: string;
  baseURL: string;
  model: string;
  defaultMaxTokens: number;
  geminiRequestTimeoutMs: number;
  defaultThinkingLevel?: GeminiThinkingLevel;
  /**
   * Enable Gemini's native server-side Google Search grounding by
   * default. Each request can override via `ChatOptions.googleSearch`.
   * When active, we inject `{ googleSearch: {} }` into the request's
   * `tools` array (alongside any `functionDeclarations`) and surface
   * the citation metadata as a "Sources:" footer in the assistant's
   * content.
   */
  defaultGoogleSearch?: boolean;
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

/** Gemini candidate counts exclude thinking; OpenAI completion counts include it. */
function normalizeGeminiUsage(usage: GeminiUsageMetadata) {
  const promptTokens = usage.promptTokenCount ?? 0;
  const reasoningTokens = usage.thoughtsTokenCount ?? 0;
  const completionTokens = (usage.candidatesTokenCount ?? 0) + reasoningTokens;
  const cachedTokens = usage.cachedContentTokenCount ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: usage.totalTokenCount ?? promptTokens + completionTokens,
    cached_tokens: cachedTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens },
    completion_tokens_details: { reasoning_tokens: reasoningTokens },
  };
}

interface LinkedRequestAbortControl {
  signal: AbortSignal;
  clearTimeout(): void;
  dispose(abortActive?: boolean): void;
}

/**
 * Link a caller cancellation to one Gemini fetch while retaining the provider's
 * existing per-request timeout. The parent listener deliberately remains live
 * until the response body is consumed; `modelFetch()` resolving only means headers
 * arrived, not that `response.json()` or an SSE stream has finished.
 */
function createLinkedRequestAbortControl(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): LinkedRequestAbortControl {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const onParentAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(parent?.reason);
  };

  if (parent?.aborted) onParentAbort();
  else parent?.addEventListener('abort', onParentAbort, { once: true });

  if (!controller.signal.aborted) {
    timeout = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new DOMException('Gemini request timed out', 'TimeoutError'));
      }
    }, timeoutMs);
    timeout.unref?.();
  }

  const clearRequestTimeout = (): void => {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
  };

  return {
    signal: controller.signal,
    clearTimeout: clearRequestTimeout,
    dispose: (abortActive = false): void => {
      if (disposed) return;
      disposed = true;
      clearRequestTimeout();
      parent?.removeEventListener('abort', onParentAbort);
      if (abortActive && !controller.signal.aborted) controller.abort();
    },
  };
}

function abortErrorForSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('Gemini request aborted');
  error.name = 'AbortError';
  return error;
}

export class GeminiNativeProvider implements Provider {
  private apiKey: string;
  private baseURL: string;
  private currentModel: string;
  private defaultMaxTokens: number;
  private geminiRequestTimeoutMs: number;
  private defaultThinkingLevel: GeminiThinkingLevel | undefined;
  private defaultGoogleSearch: boolean | undefined;

  /**
   * Format a Gemini `groundingMetadata` payload as a Markdown "Sources"
   * footer. Returns an empty string when the metadata is absent or
   * contains no usable URLs — callers can then append unconditionally.
   *
   * Public surface (exported via the static method) for testability and
   * so the streaming path can reuse the exact same formatting.
   */
  static formatGroundingFooter(metadata: unknown): string {
    if (!metadata || typeof metadata !== 'object') return '';
    const meta = metadata as {
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
      webSearchQueries?: string[];
    };
    const chunks = Array.isArray(meta.groundingChunks) ? meta.groundingChunks : [];
    const seen = new Set<string>();
    const sources: Array<{ uri: string; title: string }> = [];
    for (const chunk of chunks) {
      const uri = chunk.web?.uri;
      if (!uri || seen.has(uri)) continue;
      seen.add(uri);
      sources.push({ uri, title: chunk.web?.title?.trim() || uri });
    }
    if (sources.length === 0) return '';

    const lines = ['', '', '**Sources:**'];
    for (const s of sources) {
      lines.push(`- [${s.title}](${s.uri})`);
    }
    if (Array.isArray(meta.webSearchQueries) && meta.webSearchQueries.length > 0) {
      lines.push('', `_Search queries: ${meta.webSearchQueries.join(', ')}_`);
    }
    return lines.join('\n');
  }

  /**
   * Gemini type mapping: lowercase OpenAI types to uppercase Gemini types
   */
  /** JSON-Schema keywords rejected by Gemini's OpenAPI-subset parameter schema. */
  private static readonly GEMINI_UNSUPPORTED_SCHEMA_KEYS: readonly string[] = [
    'additionalProperties', 'patternProperties', 'unevaluatedProperties', '$schema', '$id', '$ref',
    'definitions', '$defs', 'default', 'examples', 'title', 'const', 'contentMediaType',
  ];

  private static readonly GEMINI_TYPE_MAP: Record<string, string> = {
    'string': 'STRING',
    'number': 'NUMBER',
    'integer': 'INTEGER',
    'boolean': 'BOOLEAN',
    'array': 'ARRAY',
    'object': 'OBJECT',
  };

  constructor(opts: GeminiNativeProviderOptions) {
    this.apiKey = opts.apiKey;
    this.baseURL = opts.baseURL;
    this.currentModel = opts.model;
    this.defaultMaxTokens = opts.defaultMaxTokens;
    this.geminiRequestTimeoutMs = opts.geminiRequestTimeoutMs;
    this.defaultThinkingLevel = opts.defaultThinkingLevel;
    this.defaultGoogleSearch = opts.defaultGoogleSearch;
    logger.info('Using native Gemini API');
  }

  /** Output asked when a call names none. */
  setDefaultMaxTokens(value: number): void {
    this.defaultMaxTokens = value;
  }

  setModel(model: string): void {
    this.currentModel = model;
  }

  setDefaultThinkingLevel(level: GeminiThinkingLevel): void {
    this.defaultThinkingLevel = level;
  }

  setDefaultGoogleSearch(enabled: boolean): void {
    this.defaultGoogleSearch = enabled;
  }

  private buildGeminiBody(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    opts?: ChatOptions
  ): Record<string, unknown> {
    // Convert messages to Gemini format
    const contents: Array<{
      role: string;
      parts: Array<{ text?: string; functionResponse?: { name: string; response: unknown }; inlineData?: { mimeType: string; data: string } }>;
    }> = [];

    let systemInstruction: { parts: Array<{ text: string }> } | undefined;

    for (const msg of messages) {
      if (msg.role === 'system') {
        // Recover the first main instruction even from an older resumed transcript.
        // Append-only workspace/middleware context must retain its conversation position.
        if (!systemInstruction && !isInterleavedContext(String(msg.content))) {
          systemInstruction = { parts: [{ text: String(msg.content) }] };
        } else {
          contents.push({ role: 'user', parts: [{ text: `<context role="system">\n${String(msg.content)}\n</context>` }] });
        }
      } else if (msg.role === 'user') {
        const parts = this.convertContentToGeminiParts(msg.content);
        contents.push({ role: 'user', parts });
      } else if (msg.role === 'assistant') {
        const assistantMsg = msg as { content?: string | null; tool_calls?: CodeBuddyToolCall[] };
        if (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0) {
          // Assistant with tool calls
          const parts: Array<{ functionCall?: { name: string; args: unknown }; text?: string; thoughtSignature?: string }> = [];
          if (assistantMsg.content) {
            parts.push({ text: assistantMsg.content });
          }
          for (const tc of assistantMsg.tool_calls) {
            let args: unknown;
            try {
              args = JSON.parse(tc.function.arguments);
            } catch {
              args = {};
            }
            parts.push({
              functionCall: {
                name: tc.function.name,
                args,
              },
              // Gemini 3.x validates a thoughtSignature on every echoed functionCall; when the
              // call was not produced by Gemini (other provider, injected, compacted away) the
              // documented escape hatch skips the validator instead of failing the whole turn.
              thoughtSignature: tc.thoughtSignature ?? 'skip_thought_signature_validator',
            } as { functionCall: { name: string; args: unknown }; thoughtSignature: string });
          }
          contents.push({ role: 'model', parts: parts as Array<{ text?: string; functionResponse?: { name: string; response: unknown } }> });
        } else {
          contents.push({
            role: 'model',
            parts: [{ text: String(msg.content || '') }],
          });
        }
      } else if (msg.role === 'tool') {
        const toolMsg = msg as { tool_call_id?: string; name?: string; content?: string };
        const functionName = toolMsg.name || toolMsg.tool_call_id || 'unknown';

        logger.debug('Adding functionResponse to Gemini request', {
          source: 'GeminiNativeProvider',
          functionName,
          hasName: !!toolMsg.name,
          toolCallId: toolMsg.tool_call_id,
          contentLength: toolMsg.content?.length || 0,
        });

        const part = {
          functionResponse: {
            name: functionName,
            response: { result: toolMsg.content },
          },
        };
        // Merge consecutive tool results into a single 'function' turn
        // (Gemini requires strict role alternation)
        const lastContent = contents[contents.length - 1];
        if (lastContent && lastContent.role === 'function') {
          lastContent.parts.push(part);
        } else {
          contents.push({ role: 'function', parts: [part] });
        }
      }
    }

    // Sanitize contents for Gemini's strict conversation rules:
    // 1. Must start with 'user'
    // 2. No consecutive same-role turns
    // 3. 'function' must immediately follow 'model' with functionCall
    // 4. 'model' with functionCall must be immediately followed by 'function'
    // Context compression can break these rules by removing intermediate messages.

    // Pass 1: Drop orphaned function responses and strip orphaned functionCalls
    const sanitized: typeof contents = [];
    for (let i = 0; i < contents.length; i++) {
      const entry = contents[i];
      if (!entry) continue;
      if (entry.role === 'function') {
        const prev = sanitized[sanitized.length - 1];
        if (prev && prev.role === 'model' && prev.parts.some(p => 'functionCall' in p)) {
          sanitized.push(entry);
        }
        // else: drop orphaned function response
      } else if (entry.role === 'model' && entry.parts.some(p => 'functionCall' in p)) {
        const next = contents[i + 1];
        if (next && next.role === 'function') {
          sanitized.push(entry);
        } else {
          // Strip functionCall parts, keep text only
          const textParts = entry.parts.filter(p => 'text' in p && p.text);
          if (textParts.length > 0) {
            sanitized.push({ role: 'model', parts: textParts });
          }
        }
      } else {
        sanitized.push(entry);
      }
    }

    // Pass 2: Merge consecutive same-role entries
    const merged: typeof contents = [];
    for (const entry of sanitized) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === entry.role) {
        prev.parts.push(...entry.parts);
      } else {
        merged.push(entry);
      }
    }

    // Pass 3: Ensure conversation starts with 'user'
    if (merged.length > 0 && merged[0]?.role !== 'user') {
      merged.unshift({ role: 'user', parts: [{ text: '(continuing previous conversation)' }] });
    }

    // Pass 4: the current Gemini API rejects role 'function' (« Role 'function' is not supported »,
    // 2026-09-06). Function responses travel as `functionResponse` parts inside a 'user' turn; the
    // internal 'function' role above only served the ordering checks.
    for (const entry of merged) {
      if (entry.role === 'function') entry.role = 'user';
    }

    // Build request body
    // Build generationConfig with optional thinkingConfig for Gemini 3.x
    const generationConfig: Record<string, unknown> = {
      temperature: opts?.temperature ?? clientRuntime.defaults.temperature,
      maxOutputTokens: opts?.maxTokens ?? this.defaultMaxTokens,
    };

    // Add thinkingLevel for Gemini 3.x models (never mix with budget_tokens)
    // Use explicitly passed level, or fall back to the default from settings
    const effectiveThinkingLevel = opts?.thinkingLevel || this.defaultThinkingLevel;
    if (effectiveThinkingLevel) {
      generationConfig.thinkingConfig = {
        thinkingLevel: effectiveThinkingLevel,
      };
      logger.debug('Gemini thinkingLevel set', { level: effectiveThinkingLevel });
    }

    // JSON mode for Gemini: add responseMimeType
    if (opts?.responseFormat === 'json') {
      generationConfig.responseMimeType = 'application/json';
    }

    const body: Record<string, unknown> = {
      contents: merged,
      generationConfig,
    };

    if (systemInstruction) {
      body.systemInstruction = systemInstruction;
    }

    // Decide whether to inject Google Search grounding. The per-call
    // option wins (including `false` to force off when the default is on).
    const groundingEnabled =
      opts?.googleSearch !== undefined ? opts.googleSearch : this.defaultGoogleSearch === true;

    // Build the tools array. Gemini accepts heterogeneous entries:
    //   tools: [{ googleSearch: {} }, { functionDeclarations: [...] }]
    // — server-side tools and client-side function declarations live
    // side by side. We only set toolConfig when we have local functions.
    const toolEntries: Array<Record<string, unknown>> = [];
    if (groundingEnabled) {
      toolEntries.push({ googleSearch: {} });
    }
    if (tools && tools.length > 0) {
      const functionDeclarations = tools.map(tool => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: this.sanitizeSchemaForGemini(tool.function.parameters),
      }));
      toolEntries.push({ functionDeclarations });
      body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };

      // Log first tool's sanitized schema for debugging
      const firstDeclaration = functionDeclarations[0];
      if (firstDeclaration) {
        logger.debug('Gemini tool schema sample (first tool)', {
          source: 'GeminiNativeProvider',
          toolName: firstDeclaration.name,
          parametersType: (firstDeclaration.parameters as Record<string, unknown>)?.type,
        });
      }
    }
    if (toolEntries.length > 0) {
      body.tools = toolEntries;
    }
    if (groundingEnabled) {
      // Gemini rejects responseMimeType=application/json combined with
      // googleSearch — strip it with a warning rather than 400-ing.
      if ((generationConfig as Record<string, unknown>).responseMimeType) {
        logger.warn('Gemini googleSearch is incompatible with JSON mode — dropping responseMimeType', {
          source: 'GeminiNativeProvider',
        });
        delete (generationConfig as Record<string, unknown>).responseMimeType;
      }
      logger.debug('Gemini googleSearch grounding enabled for this request', {
        source: 'GeminiNativeProvider',
      });
    }

    // Log request for debugging
    logger.debug('Gemini request body built', {
      source: 'GeminiNativeProvider',
      contentsCount: merged.length,
      hasTools: !!(tools && tools.length > 0),
      toolCount: tools?.length || 0,
      toolNames: tools?.slice(0, clientRuntime.diagnostics.toolNameLimit).map(t => t.function.name).join(', ') || 'none',
    });

    return body;
  }

  private getCircuitBreakerKey(): string {
    return `provider:${this.baseURL}`;
  }

  /**
   * Wrap a network call in the shared circuit breaker when the caller opts in
   * (`ChatOptions.circuitBreaker`). When disabled (the default), runs the fn directly
   * so the common path is unchanged. Mirrors the OpenAI-compat provider (parity fix).
   */
  private async withCircuitBreaker<T>(enabled: boolean | undefined, fn: () => Promise<T>): Promise<T> {
    if (!enabled) return fn();
    return getCircuitBreaker(this.getCircuitBreakerKey()).execute(fn);
  }

  /**
   * Gemini-specific chat implementation
   */
  async chat(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    opts?: ChatOptions
  ): Promise<CodeBuddyResponse> {
    const performChat = async (messagesPayload: CodeBuddyMessage[]): Promise<CodeBuddyResponse> => {
      const model = opts?.model || this.currentModel;
      const malformedRetryCount = opts?.geminiMalformedRetryCount ?? 0;
      const url = `${this.baseURL}${clientRuntime.endpoints.generate.replace('{model}', model)}`;
      const requestTimeoutMs =
        opts?.timeoutMs && opts.timeoutMs >= clientRuntime.defaults.minimumRequestTimeoutMs ? opts.timeoutMs : this.geminiRequestTimeoutMs;

      const body = this.buildGeminiBody(messagesPayload, tools, opts);

      // Log request for debugging
      logger.debug('Gemini request', {
        source: 'GeminiNativeProvider',
        model,
        hasTools: !!(tools && tools.length > 0),
        toolCount: tools?.length || 0,
      });

      let response: Response;
      let responseAbortControl: LinkedRequestAbortControl | undefined;
      try {
        // Make request with retry, optionally guarded by the circuit breaker.
        response = await this.withCircuitBreaker(opts?.circuitBreaker, () => retry(
          async () => {
            const control = createLinkedRequestAbortControl(opts?.signal, requestTimeoutMs);
            try {
              if (opts?.signal?.aborted) throw abortErrorForSignal(opts.signal);
              const res = await modelFetch(url, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-goog-api-key': this.apiKey,
                },
                body: JSON.stringify(body),
                signal: control.signal,
              });
              // Preserve the previous timeout semantics (headers/connect), but
              // keep caller cancellation linked through body consumption.
              control.clearTimeout();

              if (!res.ok) {
                const errorText = await res.text();
                logger.error('Gemini API error', {
                  source: 'GeminiNativeProvider',
                  status: res.status,
                  statusText: res.statusText,
                  errorBody: errorText?.substring(0, clientRuntime.diagnostics.errorChars),
                });
                // Audit 2026-09-02 (D8) : sans `.status`, RetryPredicates.llmApiError
                // ne reconnaît jamais un 429/5xx Gemini — aucun retry/backoff.
                const httpError = new Error(`${res.status} ${errorText || res.statusText}`);
                (httpError as Error & { status?: number }).status = res.status;
                throw httpError;
              }

              responseAbortControl = control;
              return res;
            } catch (error) {
              control.dispose(true);
              throw error;
            }
          },
          {
            ...RetryStrategies.llmApi,
            timeout: requestTimeoutMs * clientRuntime.defaults.retryTimeoutMultiplier,
            isRetryable: error =>
              !opts?.signal?.aborted && RetryPredicates.llmApiError(error),
            onRetry: (error, attempt, delay) => {
              logger.warn(`Gemini API call failed, retrying (attempt ${attempt}) in ${delay}ms...`, {
                source: 'GeminiNativeProvider',
                error: error instanceof Error ? error.message : String(error),
                requestTimeoutMs,
              });
            },
          }
        ));
      } catch (error) {
        responseAbortControl?.dispose(true);
        if (opts?.signal?.aborted) throw abortErrorForSignal(opts.signal);
        throw error;
      }

      // Surface provider rate-limit headers for /quota visibility (parity with
      // OpenAI-compat). Best-effort: never let telemetry affect the response path,
      // and tolerate non-standard/mocked header objects.
      try {
        if (response.headers && typeof response.headers.forEach === 'function') {
          const rlHeaders: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            rlHeaders[key] = value;
          });
          storeRateLimitInfo(parseRateLimitHeaders(rlHeaders, 'gemini'));
        }
      } catch {
        /* rate-limit telemetry is best-effort */
      }

      const data = await (async () => {
        try {
          return await response.json() as {
            candidates: Array<{
              content: {
                parts: Array<{ text?: string; functionCall?: { name: string; args: unknown } }>;
              };
              finishReason: string;
              groundingMetadata?: unknown;
            }>;
            usageMetadata?: GeminiUsageMetadata;
          };
        } finally {
          responseAbortControl?.dispose();
        }
      })();

      // Convert response to CodeBuddy format
      const candidate = data.candidates?.[0];

      // Handle MALFORMED_FUNCTION_CALL: Gemini sometimes generates Python-style
      // calls instead of strict JSON tool-call args.
      if (candidate && !candidate.content && candidate.finishReason === 'MALFORMED_FUNCTION_CALL') {
        const finishMsg = (candidate as { finishMessage?: string }).finishMessage || '';
        logger.warn('Gemini returned MALFORMED_FUNCTION_CALL, requesting retry', {
          source: 'GeminiNativeProvider',
          snippet: finishMsg.substring(0, clientRuntime.diagnostics.snippetChars),
          malformedRetryCount,
        });

        if (malformedRetryCount < clientRuntime.defaults.malformedRetries) {
          const recoverySystemMessage: CodeBuddyMessage = {
            role: 'system',
            content: 'Retry tool calling with strict JSON arguments only. Do not emit Python-style function syntax.',
          };
          return await this.chat(
            [...messagesPayload, recoverySystemMessage],
            tools,
            { ...opts, geminiMalformedRetryCount: malformedRetryCount + 1 },
          );
        }

        throw new Error('Gemini malformed function call retries exhausted');
      }

      if (!candidate || !candidate.content) {
        logger.error('Gemini response missing candidate or content', {
          source: 'GeminiNativeProvider',
          hasCandidates: !!data.candidates,
          candidatesLength: data.candidates?.length,
          rawResponse: JSON.stringify(data).substring(0, clientRuntime.diagnostics.errorChars),
        });
        throw new Error('Invalid Gemini response: missing candidate content');
      }

      // Handle empty content (Gemini may return content without parts for certain queries)
      if (!candidate.content.parts || candidate.content.parts.length === 0) {
        logger.error('Gemini returned empty content parts', {
          source: 'GeminiNativeProvider',
          finishReason: candidate.finishReason,
        });
        throw new Error('Gemini returned empty content parts');
      }

      const toolCalls: CodeBuddyToolCall[] = [];
      let content = '';

      for (const part of candidate.content.parts) {
        if (part.text) {
          content += part.text;
        } else if (part.functionCall) {
          const toolCall: CodeBuddyToolCall = {
            id: `call_${Date.now()}_${Math.random().toString(36).slice(2)}`,
            type: 'function' as const,
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args),
            },
          };
          const sig = (part as { thoughtSignature?: unknown }).thoughtSignature;
          if (typeof sig === 'string' && sig) toolCall.thoughtSignature = sig;
          toolCalls.push(toolCall);
          logger.debug('Gemini tool call extracted', {
            source: 'GeminiNativeProvider',
            toolName: part.functionCall.name,
            args: JSON.stringify(part.functionCall.args).substring(0, clientRuntime.diagnostics.snippetChars),
          });
        }
      }

      // When grounding was active, append the citation footer so the
      // assistant message carries the sources alongside the prose. This
      // is what the agent loop sees and what gets persisted to history.
      const groundingFooter = GeminiNativeProvider.formatGroundingFooter(candidate.groundingMetadata);
      if (groundingFooter && content) {
        content += groundingFooter;
      }

      // Log response summary
      logger.debug('Gemini response parsed', {
        source: 'GeminiNativeProvider',
        hasContent: !!content,
        contentLength: content.length,
        toolCallCount: toolCalls.length,
        finishReason: candidate.finishReason,
        hasGrounding: !!groundingFooter,
      });

      // Same translation as the stream path: consumers detect truncation on
      // 'length' only, so MAX_TOKENS must not surface as 'max_tokens'.
      const nonStreamFinishMap: Record<string, 'stop' | 'length' | 'content_filter'> = {
        'STOP': 'stop',
        'MAX_TOKENS': 'length',
        'SAFETY': 'content_filter',
        'RECITATION': 'content_filter',
      };
      const nonStreamFinishReason = nonStreamFinishMap[candidate.finishReason]
        ?? candidate.finishReason.toLowerCase();

      return {
        choices: [{
          message: {
            role: 'assistant',
            content: content || null,
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
          },
          finish_reason: nonStreamFinishReason,
        }],
        ...(candidate.finishReason === 'MAX_TOKENS' ? { truncated: true } : {}),
        usage: data.usageMetadata ? normalizeGeminiUsage(data.usageMetadata) : undefined,
      };
    };

    if (opts?.responseFormat === 'json') {
      const { generateJsonWithRetry } = await import('../../utils/llm-retry.js');
      const generateFn = async (promptUpdate: string): Promise<string> => {
        const callMessages = [...messages];
        if (promptUpdate !== 'initial') {
          callMessages.push({ role: 'user', content: promptUpdate });
        }
        const response = await performChat(callMessages);
        return response.choices[0]?.message?.content || '';
      };

      const parsed = await generateJsonWithRetry<any>(generateFn, 'initial');
      const finalString = JSON.stringify(parsed);
      return {
        choices: [{
          message: {
            role: 'assistant',
            content: finalString,
          },
          finish_reason: 'stop',
        }],
      };
    }

    return await performChat(messages);
  }

  private convertContentToGeminiParts(
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> | null | undefined
  ): Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> {
    if (!content) {
      return [{ text: '' }];
    }
    if (typeof content === 'string') {
      return [{ text: content }];
    }
    const parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> = [];
    for (const part of content) {
      if (part.type === 'text' && part.text) {
        parts.push({ text: part.text });
      } else if (part.type === 'image_url' && part.image_url) {
        const { mimeType, data } = this.parseDataUrl(part.image_url.url);
        parts.push({ inlineData: { mimeType, data } });
      }
    }
    return parts.length > 0 ? parts : [{ text: '' }];
  }

  private parseDataUrl(url: string): { mimeType: string; data: string } {
    const match = url.match(/^data:([^;]+);base64,(.+)$/);
    if (match && match[1] !== undefined && match[2] !== undefined) {
      return { mimeType: match[1], data: match[2] };
    }
    return { mimeType: 'image/png', data: url };
  }

  /**
   * Sanitize JSON Schema for Gemini API compatibility
   * - Converts lowercase types to uppercase (string -> STRING, object -> OBJECT)
   * - Ensures all array types have 'items' defined
   */
  private sanitizeSchemaForGemini(schema: Record<string, unknown>): Record<string, unknown> {
    if (!schema || typeof schema !== 'object') {
      return schema;
    }

    const result: Record<string, unknown> = { ...schema };

    // Gemini's function_declarations accept an OpenAPI subset: JSON-Schema-only keywords make the
    // whole request fail with 400 « Unknown name "additionalProperties" » (seen 2026-09-06 on the
    // Telegram companion). Drop them here so every tool definition stays usable on this provider.
    for (const key of GeminiNativeProvider.GEMINI_UNSUPPORTED_SCHEMA_KEYS) {
      if (key in result) delete result[key];
    }

    // Convert lowercase type to uppercase for Gemini
    if (typeof result.type === 'string') {
      const upperType = GeminiNativeProvider.GEMINI_TYPE_MAP[result.type.toLowerCase()];
      if (upperType) {
        result.type = upperType;
      }
    }

    // If this is an array type without items, add default items (use uppercase for Gemini)
    if (result.type === 'ARRAY' && !result.items) {
      result.items = { type: 'OBJECT' };
      logger.debug('Added missing items to array schema', {
        source: 'GeminiNativeProvider',
      });
    }

    // Recursively sanitize properties
    if (result.properties && typeof result.properties === 'object') {
      const props = result.properties as Record<string, Record<string, unknown>>;
      const sanitizedProps: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(props)) {
        sanitizedProps[key] = this.sanitizeSchemaForGemini(value);
      }
      result.properties = sanitizedProps;

      // Filter required to only include properties that actually exist
      if (Array.isArray(result.required)) {
        const propKeys = new Set(Object.keys(sanitizedProps));
        result.required = (result.required as string[]).filter(r => propKeys.has(r));
        if ((result.required as string[]).length === 0) {
          delete result.required;
        }
      }
    }

    // Recursively sanitize items if present
    if (result.items && typeof result.items === 'object') {
      result.items = this.sanitizeSchemaForGemini(result.items as Record<string, unknown>);
    }

    // Recursively sanitize enum values (keep as-is, just ensure array items are sanitized)
    if (result.enum && Array.isArray(result.enum)) {
      // Enum values stay as-is (they're string values, not types)
    }

    return result;
  }

  /**
   * Parse Gemini SSE stream into individual JSON chunks
   */
  private async *parseGeminiSSE(
    reader: ReadableStreamDefaultReader<Uint8Array>
  ): AsyncGenerator<Record<string, unknown>, void, unknown> {
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      // Split on SSE boundaries
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data: ')) {
          const jsonStr = trimmed.slice(6);
          if (jsonStr === '[DONE]') return;
          try {
            yield JSON.parse(jsonStr);
          } catch {
            // Audit 2026-09-02 (D2) : ne plus jeter une ligne en silence — le
            // trou dans la réponse était invisible, même en debug.
            logger.warn('Gemini SSE: malformed data line dropped (possible content gap)', {
              source: 'GeminiNativeProvider',
              linePreview: jsonStr.slice(0, clientRuntime.diagnostics.streamPreviewChars),
            });
          }
        }
      }
    }

    // Process remaining buffer
    if (buffer.trim().startsWith('data: ')) {
      const jsonStr = buffer.trim().slice(6);
      if (jsonStr !== '[DONE]') {
        try {
          yield JSON.parse(jsonStr);
        } catch {
          logger.warn('Gemini SSE: malformed trailing data dropped (possible content gap)', {
            source: 'GeminiNativeProvider',
            linePreview: jsonStr.slice(0, clientRuntime.diagnostics.streamPreviewChars),
          });
        }
      }
    }
  }

  /**
   * Gemini-specific streaming using streamGenerateContent SSE API
   */
  async *chatStream(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    opts?: ChatOptions
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const model = opts?.model || this.currentModel;
    const streamUrl = `${this.baseURL}${clientRuntime.endpoints.stream.replace('{model}', model)}`;
    const requestTimeoutMs =
      opts?.timeoutMs && opts.timeoutMs >= clientRuntime.defaults.minimumRequestTimeoutMs ? opts.timeoutMs : this.geminiRequestTimeoutMs;
    const requestControl = createLinkedRequestAbortControl(opts?.signal, requestTimeoutMs);
    // Audit 2026-09-02 (D3/D1) : suivre ce qui a déjà été émis pour ne jamais
    // rejouer la requête après émission (duplication silencieuse), et signaler
    // une fin de stream sans finishReason (troncature possible).
    let emittedChunks = 0;
    let sawFinishReason = false;
    let terminalFinishReason: 'stop' | 'tool_calls' | 'length' | 'content_filter' | null | undefined;

    try {
      if (opts?.signal?.aborted) throw abortErrorForSignal(opts.signal);
      // Build the same request body as chat
      const body = this.buildGeminiBody(messages, tools, opts);

      let res: Response;
      try {
        res = await this.withCircuitBreaker(opts?.circuitBreaker, () => modelFetch(streamUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.apiKey,
          },
          body: JSON.stringify(body),
          signal: requestControl.signal,
        }));
      } finally {
        // The provider timeout guards connection/headers as before. The parent
        // signal remains linked until the SSE reader is fully consumed.
        requestControl.clearTimeout();
      }

      if (!res.ok) {
        // Fallback to non-streaming on error
        logger.warn('Gemini streaming failed, falling back to non-streaming', {
          source: 'GeminiNativeProvider',
          status: res.status,
        });
        requestControl.dispose(true);
        yield* this.geminiChatStreamFallback(messages, tools, opts);
        return;
      }

      if (!res.body) {
        requestControl.dispose(true);
        yield* this.geminiChatStreamFallback(messages, tools, opts);
        return;
      }

      const reader = res.body.getReader();
      let chunkIndex = 0;
      // One stream index per function call: the stream reducer merges tool-call
      // deltas by index, so reusing 0 fused parallel calls into one.
      let toolCallIndex = 0;
      let lastGroundingMetadata: unknown = null;
      let lastUsage: GeminiUsageMetadata | undefined;

      for await (const chunk of this.parseGeminiSSE(reader)) {
        // Usage may arrive after the final candidate in a usage-only event.
        if (chunk.usageMetadata) lastUsage = chunk.usageMetadata as GeminiUsageMetadata;
        const candidates = (chunk as Record<string, unknown>).candidates as Array<Record<string, unknown>> | undefined;
        if (!candidates || candidates.length === 0) continue;

        const candidate = candidates[0];
        if (!candidate) continue;
        // Grounding metadata typically arrives in the final chunk of the
        // stream — keep the latest non-empty payload around so we can
        // emit the "Sources:" footer right before the terminal chunk.
        if (candidate.groundingMetadata) {
          lastGroundingMetadata = candidate.groundingMetadata;
        }
        const content = candidate.content as { parts?: Array<Record<string, unknown>> } | undefined;
        const finishReason = candidate.finishReason as string | undefined;
        if (finishReason) {
          sawFinishReason = true;
          // Keep one terminal reason for the final chunk. In particular, do
          // not emit length/content_filter and then overwrite it with stop.
          if (terminalFinishReason === undefined) {
            const finishMap: Record<string, 'stop' | 'tool_calls' | 'length' | 'content_filter'> = {
              'STOP': 'stop',
              'MAX_TOKENS': 'length',
              'SAFETY': 'content_filter',
              'RECITATION': 'content_filter',
            };
            terminalFinishReason = finishMap[finishReason] || 'stop';
          }
        }
        const parts = content?.parts;
        if (!parts) continue;

        for (const part of parts) {
          if (part.text) {
            emittedChunks++;
            yield {
              id: `chatcmpl-gemini-${Date.now()}-${chunkIndex++}`,
              object: 'chat.completion.chunk' as const,
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant' as const,
                  content: part.text as string,
                },
                finish_reason: null,
              }],
            };
          }

          if (part.functionCall) {
            const fc = part.functionCall as { name: string; args?: Record<string, unknown> };
            const streamSig = (part as { thoughtSignature?: unknown }).thoughtSignature;
            emittedChunks++;
            yield {
              id: `chatcmpl-gemini-${Date.now()}-${chunkIndex++}`,
              object: 'chat.completion.chunk' as const,
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: toolCallIndex++,
                    id: `call_${Date.now()}_${chunkIndex}`,
                    type: 'function' as const,
                    function: {
                      name: fc.name,
                      arguments: JSON.stringify(fc.args || {}),
                    },
                    ...(typeof streamSig === 'string' && streamSig ? { thoughtSignature: streamSig } : {}),
                  }],
                },
                finish_reason: null,
              }],
            };
          }
        }

      }

      // Emit the Sources footer (if any) BEFORE the final terminal chunk so
      // it lands in the assistant content rather than after finish_reason.
      const groundingFooter = GeminiNativeProvider.formatGroundingFooter(lastGroundingMetadata);
      if (groundingFooter) {
        yield {
          id: `chatcmpl-gemini-${Date.now()}-${chunkIndex++}`,
          object: 'chat.completion.chunk' as const,
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{
            index: 0,
            delta: {
              role: 'assistant' as const,
              content: groundingFooter,
            },
            finish_reason: null,
          }],
        };
      }

      // Audit 2026-09-02 (D1) : un stream fermé par le serveur sans aucun
      // finishReason est très probablement tronqué — on termine quand même en
      // 'stop' (compat consommateurs) mais on le dit au lieu de se taire.
      if (!sawFinishReason) {
        logger.warn('Gemini stream ended without a finishReason — response may be truncated', {
          source: 'GeminiNativeProvider',
          emittedChunks,
        });
      }

      // Final terminal chunk
      yield {
        id: `chatcmpl-gemini-${Date.now()}-${chunkIndex}`,
        object: 'chat.completion.chunk' as const,
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{
          index: 0,
          delta: {},
          finish_reason: terminalFinishReason ?? 'stop',
        }],
        ...(lastUsage ? { usage: normalizeGeminiUsage(lastUsage) } : {}),
      };
    } catch (error) {
      requestControl.dispose(true);
      if (opts?.signal?.aborted) throw abortErrorForSignal(opts.signal);
      // A missing model must reach the client, which builds a new provider.
      // Falling through to chat() here would retry the same rejected model.
      if (isGeminiModelNotFoundError(error)) throw error;
      // Audit 2026-09-02 (D3) : après émission, le repli non-stream rejouerait
      // TOUTE la réponse à la suite du préfixe déjà livré — contenu dupliqué
      // présenté comme une seule réponse, et requête facturée deux fois. On ne
      // replie que si rien n'a été émis ; sinon l'erreur remonte au client.
      if (emittedChunks > 0) {
        logger.warn('Gemini stream failed after chunks were emitted — propagating (no non-stream fallback, it would duplicate content)', {
          source: 'GeminiNativeProvider',
          emittedChunks,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      logger.warn('Gemini streaming error, falling back to non-streaming', {
        source: 'GeminiNativeProvider',
        error: error instanceof Error ? error.message : String(error),
      });
      yield* this.geminiChatStreamFallback(messages, tools, opts);
    } finally {
      // Also cancels an unread body when a consumer stops iterating early.
      requestControl.dispose(true);
    }
  }

  /**
   * Fallback: non-streaming Gemini call emitted as synthetic chunks
   */
  private async *geminiChatStreamFallback(
    messages: CodeBuddyMessage[],
    tools?: CodeBuddyTool[],
    opts?: ChatOptions
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    const response = await this.chat(messages, tools, opts);
    const choice = response.choices[0];
    if (!choice) {
      throw new Error('Gemini chat response contained no choices');
    }

    if (choice.message.content) {
      yield {
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion.chunk' as const,
        created: Math.floor(Date.now() / 1000),
        model: opts?.model || this.currentModel,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant' as const,
            content: choice.message.content,
          },
          finish_reason: null,
        }],
      };
    }

    if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
      for (const [index, toolCall] of choice.message.tool_calls.entries()) {
        yield {
          id: `chatcmpl-${Date.now()}`,
          object: 'chat.completion.chunk' as const,
          created: Math.floor(Date.now() / 1000),
          model: opts?.model || this.currentModel,
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index,
                id: toolCall.id,
                ...(toolCall.thoughtSignature ? { thoughtSignature: toolCall.thoughtSignature } : {}),
                type: 'function' as const,
                function: {
                  name: toolCall.function.name,
                  arguments: toolCall.function.arguments,
                },
                ...(toolCall.thoughtSignature ? { thoughtSignature: toolCall.thoughtSignature } : {}),
              }],
            },
            finish_reason: null,
          }],
        };
      }
    }

    yield {
      id: `chatcmpl-${Date.now()}`,
      object: 'chat.completion.chunk' as const,
      created: Math.floor(Date.now() / 1000),
      model: opts?.model || this.currentModel,
      choices: [{
        index: 0,
        delta: {},
        finish_reason: choice.finish_reason as 'stop' | 'tool_calls' | 'length' | 'content_filter' | null,
      }],
      ...(response.usage ? { usage: response.usage } : {}),
    };
  }
}
