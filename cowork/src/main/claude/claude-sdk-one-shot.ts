import { withModelTransport } from '../../../../src/providers/sdk-transport';
import { isSameAddress } from '../../shared/same-address';
import { resolvePiLimits } from '../config/model-capability-bridge';
import { completeSimple, type UserMessage as PiUserMessage } from '@mariozechner/pi-ai';
import type { ApiTestInput, ApiTestResult } from '../../renderer/types';
import { PROVIDER_PRESETS, type AppConfig, type CustomProtocolType } from '../config/config-store';
import {
  normalizeLmStudioBaseUrl,
  normalizeAnthropicBaseUrl,
  normalizeOllamaBaseUrl,
  normalizeOpenAICompatibleBaseUrl,
  resolveLmStudioCredentials,
  resolveOllamaCredentials,
  resolveOpenAICredentials,
  shouldAllowEmptyAnthropicApiKey,
  shouldAllowEmptyGeminiApiKey,
} from '../config/auth-utils';
import { log, logWarn } from '../utils/logger';
import { normalizeGeneratedTitle } from '../session/session-title-utils';
import { probeKey, checkModelAddress } from '../config/model-address';
import { resolvePiApiKey } from './pi-api-key';
import {
  applyPiModelRuntimeOverrides,
  buildSyntheticPiModel,
  inferPiApi,
  resolvePiModelString,
  resolvePiRegistryModel,
  resolvePiRouteProtocol,
  resolveSyntheticPiModelFallback,
} from './pi-model-resolution';

const NETWORK_ERROR_RE =
  /enotfound|econnrefused|etimedout|eai_again|enetunreach|timed?\s*out|timeout|abort|network\s*error/i;
const AUTH_ERROR_RE =
  /authentication[_\s-]?failed|\bunauthorized\b|invalid[_\s-]?api[_\s-]?key|\bforbidden\b|\b401\b|\b403\b/i;
const RATE_LIMIT_RE = /rate[_\s-]?limit|too\s+many\s+requests|429/i;
const SERVER_ERROR_RE = /server[_\s-]?error|internal\s+server\s+error|\b5\d\d\b/i;
const PROBE_ACK = 'sdk_probe_ok';
const LOCAL_ANTHROPIC_PLACEHOLDER_KEY = 'sk-ant-local-proxy';
const LOCAL_GEMINI_PLACEHOLDER_KEY = 'sk-gemini-local-proxy';

function resolveProbeBaseUrl(input: ApiTestInput): string | undefined {
  const configured = input.baseUrl?.trim();
  if (configured) return configured;
  if (input.provider !== 'custom') {
    return PROVIDER_PRESETS[input.provider]?.baseUrl;
  }
  return undefined;
}

function resolveProbeApiKey(
  input: ApiTestInput,
  resolvedCustomProtocol: CustomProtocolType,
  effectiveBaseUrl: string | undefined,
  explicitApiKey: string | undefined,
  config: AppConfig
): string {
  const candidateApiKey = probeKey({ ...input, apiKey: explicitApiKey, baseUrl: effectiveBaseUrl }, config);
  if (candidateApiKey) {
    return candidateApiKey;
  }

  if (input.provider === 'ollama') {
    return (
      resolveOllamaCredentials({
        provider: input.provider,
        customProtocol: resolvedCustomProtocol,
        apiKey: '',
        baseUrl: effectiveBaseUrl,
      })?.apiKey || ''
    );
  }

  if (input.provider === 'lmstudio') {
    return (
      resolveLmStudioCredentials({
        provider: input.provider,
        customProtocol: resolvedCustomProtocol,
        apiKey: '',
        baseUrl: effectiveBaseUrl,
      })?.apiKey || ''
    );
  }

  if (
    input.provider === 'openai' ||
    input.provider === 'openrouter' ||
    (input.provider === 'custom' && resolvedCustomProtocol === 'openai')
  ) {
    return (
      resolveOpenAICredentials({
        provider: input.provider,
        customProtocol: resolvedCustomProtocol,
        apiKey: '',
        baseUrl: effectiveBaseUrl,
      })?.apiKey || ''
    );
  }

  if (
    shouldAllowEmptyAnthropicApiKey({
      provider: input.provider,
      customProtocol: resolvedCustomProtocol,
      baseUrl: effectiveBaseUrl,
    })
  ) {
    return LOCAL_ANTHROPIC_PLACEHOLDER_KEY;
  }

  if (
    shouldAllowEmptyGeminiApiKey({
      provider: input.provider,
      customProtocol: resolvedCustomProtocol,
      baseUrl: effectiveBaseUrl,
    })
  ) {
    return LOCAL_GEMINI_PLACEHOLDER_KEY;
  }

  return '';
}

function buildProbeConfig(input: ApiTestInput, config: AppConfig): AppConfig {
  const resolvedBaseUrl = resolveProbeBaseUrl(input);
  const normalizedInputApiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : undefined;
  const resolvedCustomProtocol = resolvePiRouteProtocol(
    input.provider,
    input.customProtocol
  ) as CustomProtocolType;
  const effectiveRawBaseUrl = resolvedBaseUrl || '';
  const effectiveBaseUrl =
    input.provider === 'ollama'
      ? normalizeOllamaBaseUrl(effectiveRawBaseUrl) || effectiveRawBaseUrl
      : input.provider === 'lmstudio'
        ? normalizeLmStudioBaseUrl(effectiveRawBaseUrl) || effectiveRawBaseUrl
      : resolvedCustomProtocol === 'openai'
        ? normalizeOpenAICompatibleBaseUrl(effectiveRawBaseUrl) || effectiveRawBaseUrl
        : resolvedCustomProtocol === 'gemini'
          ? effectiveRawBaseUrl
          : normalizeAnthropicBaseUrl(effectiveRawBaseUrl);
  const effectiveApiKey = resolveProbeApiKey(
    input,
    resolvedCustomProtocol,
    effectiveBaseUrl,
    normalizedInputApiKey,
    config
  );
  return {
    ...config,
    provider: input.provider,
    customProtocol: resolvedCustomProtocol,
    apiKey: effectiveApiKey,
    baseUrl: effectiveBaseUrl,
    model: typeof input.model === 'string' ? input.model.trim() : config.model,
  };
}

function mapPiAiError(errorText: string, durationMs: number, provider?: string): ApiTestResult {
  const details = errorText.trim();
  const lowered = details.toLowerCase();

  if (AUTH_ERROR_RE.test(lowered)) {
    return { ok: false, latencyMs: durationMs, errorType: 'unauthorized', details };
  }
  if (RATE_LIMIT_RE.test(lowered)) {
    return { ok: false, latencyMs: durationMs, errorType: 'rate_limited', details };
  }
  if (SERVER_ERROR_RE.test(lowered)) {
    return { ok: false, latencyMs: durationMs, errorType: 'server_error', details };
  }
  if (provider === 'ollama' && /econnrefused/i.test(lowered)) {
    return { ok: false, latencyMs: durationMs, errorType: 'ollama_not_running', details };
  }
  if (provider === 'lmstudio' && /econnrefused/i.test(lowered)) {
    return { ok: false, latencyMs: durationMs, errorType: 'lmstudio_not_running', details };
  }
  if (NETWORK_ERROR_RE.test(lowered)) {
    return { ok: false, latencyMs: durationMs, errorType: 'network_error', details };
  }
  return { ok: false, latencyMs: durationMs, errorType: 'unknown', details };
}

/**
 * Run a simple one-shot prompt via pi-ai model directly (no agent session needed).
 */
async function runPiAiOneShot(
  prompt: string,
  systemPrompt: string,
  config: AppConfig,
  oneShot: { disableReasoning?: boolean } = {}
): Promise<{ text: string; hasThinking: boolean; durationMs: number }> {
  const modelString = resolvePiModelString(config);
  const keyProvider = config.provider === 'chatgpt'
    ? 'openai-codex'
    : config.customProtocol || config.provider || 'anthropic';
  const parts = modelString.split('/');
  const provider = parts.length >= 2 ? parts[0] : keyProvider || 'anthropic';

  // Normalize base URL for OpenAI-compatible providers (strips copy-pasted endpoint suffixes)
  const routeProtocol = resolvePiRouteProtocol(config.provider, config.customProtocol);
  const rawBaseUrl = config.baseUrl?.trim() || undefined;
  const effectiveBaseUrl =
    routeProtocol === 'openai' && config.provider !== 'ollama'
      ? normalizeOpenAICompatibleBaseUrl(rawBaseUrl) || rawBaseUrl
      : rawBaseUrl;

  let piModel = resolvePiRegistryModel(modelString, {
    configProvider: keyProvider,
    customBaseUrl: effectiveBaseUrl,
    rawProvider: config.provider || 'anthropic',
    customProtocol: config.customProtocol,
  });

  if (!piModel) {
    // Synthetic fallback for unknown/custom models
    const effectiveProtocol = resolvePiRouteProtocol(
      config.provider,
      config.customProtocol
    ) as CustomProtocolType;
    const api = effectiveBaseUrl ? inferPiApi(effectiveProtocol) : undefined;
    const synthetic = resolveSyntheticPiModelFallback({
      rawModel: config.model,
      resolvedModelString: modelString,
      rawProvider: config.provider,
      routeProtocol: effectiveProtocol,
      baseUrl: effectiveBaseUrl,
    });
    const limits = await resolvePiLimits(synthetic.modelId, effectiveBaseUrl, config);
    piModel = buildSyntheticPiModel(
      synthetic.modelId,
      synthetic.provider,
      effectiveProtocol,
      effectiveBaseUrl || '',
      api,
      undefined,
      limits.contextWindow,
      limits.maxTokens
    );
    piModel = applyPiModelRuntimeOverrides(piModel, {
      configProvider: keyProvider,
      customBaseUrl: effectiveBaseUrl,
      rawProvider: config.provider || 'anthropic',
      customProtocol: config.customProtocol,
    });
    logWarn('[OneShot] Model not in pi-ai registry, using synthetic model:', modelString, '→', api);
  } else {
    const limits = await resolvePiLimits(piModel.id, effectiveBaseUrl || piModel.baseUrl, config);
    piModel = { ...piModel, ...limits };
  }

  // piModel is guaranteed non-undefined after synthetic fallback
  const resolvedModel = effectiveBaseUrl && !isSameAddress(piModel.baseUrl, effectiveBaseUrl)
    ? { ...piModel, baseUrl: effectiveBaseUrl } : piModel;

  checkModelAddress(config, resolvedModel.baseUrl || effectiveBaseUrl);
  const apiKey = await resolvePiApiKey(config) ||
    (config.provider === 'ollama' || config.provider === 'lmstudio' ? 'local' : undefined);
  if (!apiKey) throw new Error('No key configured for this endpoint');

  const start = Date.now();

  // Use pi-ai's completeSimple for a one-shot call
  // Pass apiKey directly in options — completeSimple uses options.apiKey || env var
  const userMsg: PiUserMessage = { role: 'user', content: prompt, timestamp: Date.now() };
  log(
    '[OneShot] Calling completeSimple:',
    resolvedModel.provider,
    resolvedModel.id,
    'baseUrl:',
    resolvedModel.baseUrl,
    'api:',
    resolvedModel.api
  );
  const response = await withModelTransport(() => completeSimple(
    resolvedModel,
    {
      systemPrompt,
      messages: [userMsg],
    },
    {
      apiKey: apiKey || undefined,
      ...(oneShot.disableReasoning && config.provider === 'ollama'
        ? { onPayload: (payload: unknown) => withReasoningOff(payload) }
        : {}),
    }
  ));

  // pi-ai resolves provider failures as AssistantMessages rather than rejecting.
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    throw new Error(response.errorMessage || 'Provider request failed without an error message.');
  }

  // Extract text and thinking content from response
  const textBlocks = response.content.filter((b) => b.type === 'text');
  const thinkingBlocks = response.content.filter((b) => b.type === 'thinking');
  const text = textBlocks
    .map((b) => (b as { text: string }).text)
    .join('')
    .trim();
  const hasThinking = thinkingBlocks.some(
    (b) => (b as { thinking: string }).thinking?.trim().length > 0
  );
  log(
    '[OneShot] Response:',
    text ? text.substring(0, 200) : '(empty)',
    'blocks:',
    response.content.length,
    'textBlocks:',
    textBlocks.length,
    'thinkingBlocks:',
    thinkingBlocks.length
  );
  return { text, hasThinking, durationMs: Date.now() - start };
}

/**
 * Ollama (OpenAI route) honours `reasoning_effort: "none"`; without it a thinking model such as
 * gemma4 spends ~500 tokens reasoning before a three-word title (measured 21-22/11).
 */
function withReasoningOff(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return undefined;
  const body = payload as Record<string, unknown>;
  if (body.reasoning_effort !== undefined) return undefined;
  return { ...body, reasoning_effort: 'none' };
}

function normalizeProbeAck(raw: string): string {
  // Strip markdown formatting and quotes around/between words, but preserve
  // underscores inside words (PROBE_ACK = 'sdk_probe_ok' contains underscores).
  return raw
    .replace(/(?<!\w)[*_~`"']+|[*_~`"']+(?!\w)/g, '')
    .replace(/[.,!?;:]+$/g, '')
    .trim()
    .toLowerCase();
}

export async function probeWithClaudeSdk(
  input: ApiTestInput,
  config: AppConfig
): Promise<ApiTestResult> {
  const probeConfig = buildProbeConfig(input, config);

  if (input.provider === 'custom' && !probeConfig.baseUrl?.trim()) {
    return { ok: false, errorType: 'missing_base_url' };
  }

  if (!probeConfig.model?.trim()) {
    return { ok: false, errorType: 'unknown', details: 'missing_model' };
  }

  if (!probeConfig.apiKey?.trim()) {
    return { ok: false, errorType: 'missing_key', details: 'API key is required.' };
  }

  const probeStart = Date.now();
  try {
    const result = await runPiAiOneShot(
      `Please reply with exactly: ${PROBE_ACK}`,
      `You are a connectivity probe. Do not use tools. Reply with exactly: ${PROBE_ACK}`,
      probeConfig
    );

    if (!result.text && !result.hasThinking) {
      return {
        ok: false,
        latencyMs: result.durationMs,
        errorType: 'unknown',
        details: 'empty_probe_response',
      };
    }
    // Thinking models may respond only with reasoning content and no text —
    // treat as successful probe since the model is reachable and responding.
    if (!result.text && result.hasThinking) {
      log(
        '[Probe] Thinking-only response — treating as ok (model reachable, cannot validate ack text)'
      );
      return { ok: true, latencyMs: result.durationMs };
    }
    if (!normalizeProbeAck(result.text).includes(PROBE_ACK)) {
      return {
        ok: false,
        latencyMs: result.durationMs,
        errorType: 'unknown',
        details: `probe_response_mismatch:${result.text.slice(0, 120)}`,
      };
    }
    return { ok: true, latencyMs: result.durationMs };
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    const elapsed = Date.now() - probeStart;
    return mapPiAiError(details, elapsed, input.provider);
  }
}

export async function generateTitleWithClaudeSdk(
  titlePrompt: string,
  config: AppConfig
): Promise<string | null> {
  try {
    const result = await runPiAiOneShot(
      titlePrompt,
      'Generate a concise title. Reply with only the title text and no extra markup.',
      config,
      { disableReasoning: true }
    );
    const title = normalizeGeneratedTitle(result.text);
    if (!title && result.hasThinking) {
      logWarn('[SessionTitle] Thinking model returned reasoning only — no usable title text');
    }
    return title;
  } catch (error) {
    logWarn('[SessionTitle] pi-ai title generation failed:', error);
    return null;
  }
}

/**
 * Hooks prompt-handler dry-run: send a single user message to the
 * configured LLM with a dry-run-aware system prompt and return the
 * answer text + duration. Used by `HooksBridge.testPromptHandler`
 * to let authors validate a prompt hook without firing the full
 * agent loop.
 */
export async function dryRunPromptHook(
  prompt: string,
  config: AppConfig
): Promise<{ text: string; hasThinking: boolean; durationMs: number }> {
  return runPiAiOneShot(
    prompt,
    'You are a hook handler being tested in DRY-RUN mode. Respond briefly to '
      + 'demonstrate the hook works; do not assume the real event happened.',
    config
  );
}

/**
 * Clipboard summariser — produces a 2-3 sentence French summary of
 * the supplied text using the user's configured LLM. Used by the
 * `ClipboardWatcher` (Lisa-derived feature) so the user sees a
 * digest after copying long content (error stack, paper, etc.)
 * without having to spin up a chat session.
 *
 * Returns null on LLM failure rather than throwing — clipboard
 * summarisation is a polish feature and shouldn't break the host
 * if the configured model is offline.
 */
export async function summarizeForClipboard(
  text: string,
  config: AppConfig
): Promise<string | null> {
  const trimmed = text.length > 8000 ? text.slice(0, 8000) + '…' : text;
  try {
    const result = await runPiAiOneShot(
      trimmed,
      'Tu es un assistant. Résume le texte de l\'utilisateur en 2 ou 3 '
        + 'phrases courtes en français. Conserve les informations clés '
        + '(nombres, noms propres, dates). Réponds uniquement par le '
        + 'résumé, sans préambule ni mise en forme.',
      config
    );
    const text = result.text?.trim();
    if (!text) {
      logWarn('[ClipboardSummary] LLM returned empty text');
      return null;
    }
    return text;
  } catch (err) {
    logWarn('[ClipboardSummary] LLM call failed:', err);
    return null;
  }
}
