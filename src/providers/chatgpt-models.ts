import { guardedModelFetch } from './model-egress.js';
import { isLocalOnly } from './address-key.js';
import { isModelIdentifier, MAX_CATALOGUE_MODELS, readCatalogueBody } from './catalogue-reader.js';
/**
 * ChatGPT/Codex OAuth model discovery and routing policy.
 *
 * The subscription backend exposes a per-account model catalog at `/models`.
 * Treat that response as the source of truth instead of baking every rollout
 * slug into the provider. The small static policy below is only the offline
 * safety net used when discovery is temporarily unavailable.
 */

import type { ModelFacts } from '../config/model-facts.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';
import { fallbackData } from '../config/model-fallbacks.js';
import { spawnSync } from 'node:child_process';
import { SettingsHierarchy } from '../config/settings-hierarchy.js';
import { getConfigManager } from '../config/toml-config.js';
import type { ChatGptAuth } from './codex-oauth.js';
import { logger } from '../utils/logger.js';
import { getInstallationId } from '../utils/installation-id.js';
import { isChatGptSubscriptionModel } from './chatgpt-subscription-model.js';

export { isChatGptSubscriptionModel } from './chatgpt-subscription-model.js';

// Codex CLI presents gpt-6-sol as the "workhorse model for coding and everyday
// work" and files gpt-5.6-sol under "older" models (model picker, 2026-09-23).
// `CHATGPT_MODEL=gpt-5.6-sol` restores the previous default.
export const CHATGPT_OAUTH_DEFAULT_MODEL = getStartupProviderModels().chatgpt.defaultModel;
export const CHATGPT_OAUTH_API_ALIAS = fallbackData.chatgptOAuth.apiAlias;
/** The public `gpt-5.6` alias names Sol 5.6, whatever the current default is. */
const CHATGPT_OAUTH_API_ALIAS_TARGET = fallbackData.chatgptOAuth.aliasTarget;
export const CHATGPT_OAUTH_SAFE_FALLBACK_MODEL = fallbackData.chatgptOAuth.safeFallback;

// The backend filters `/models` by client version. Resolve overrides first,
// then the installed Codex CLI (once, with a short timeout and a minimum); 0.164.0 is the
// offline fallback observed to expose GPT-6.1 on 2026-10-27.
export const CHATGPT_CODEX_CLIENT_VERSION = '0.164.0';
let detectedCodexVersion: string | null | undefined;

function detectCodexVersion(): string | undefined {
  if (detectedCodexVersion === undefined) {
    const result = spawnSync('codex', ['--version'], { encoding: 'utf8', timeout: 500, windowsHide: true });
    detectedCodexVersion = result.status === 0
      ? result.stdout.match(/^codex-cli\s+(\d+\.\d+\.\d+)(?:\s|$)/)?.[1] ?? null
      : null;
  }
  return detectedCodexVersion ?? undefined;
}

export function resolveCodexClientVersion(options: {
  envVersion?: string;
  settingsVersion?: unknown;
  detect?: () => string | undefined;
} = {}): string {
  const envVersion = options.envVersion ?? process.env.CODEBUDDY_CODEX_CLIENT_VERSION;
  if (envVersion?.trim()) return envVersion.trim();
  let settingsVersion = options.settingsVersion;
  if (settingsVersion === undefined) {
    const settings = new SettingsHierarchy();
    settings.loadAllLevels();
    settingsVersion = settings.get('codexClientVersion');
  }
  if (typeof settingsVersion === 'string' && settingsVersion.trim()) return settingsVersion.trim();
  try {
    const configured = getConfigManager().getConfig().codexClientVersion;
    if (typeof configured === 'string' && configured.trim()) return configured.trim();
  } catch {
    // Invalid or unavailable TOML configuration must not block discovery.
  }
  try {
    const detected = (options.detect ?? detectCodexVersion)();
    const version = detected?.match(/^(?:codex-cli\s+)?(\d+\.\d+\.\d+)(?:\s|$)/)?.[1];
    if (!version) return CHATGPT_CODEX_CLIENT_VERSION;
    const parts = version.split('.').map(Number);
    const minimum = CHATGPT_CODEX_CLIENT_VERSION.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if (parts[i]! > minimum[i]!) return version;
      if (parts[i]! < minimum[i]!) return CHATGPT_CODEX_CLIENT_VERSION;
    }
    return version;
  } catch {
    return CHATGPT_CODEX_CLIENT_VERSION;
  }
}

const MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';
const ORIGINATOR = 'codex_cli_rs';
const MODEL_CATALOG_TIMEOUT_MS = 10_000;
const MAX_MODEL_CATALOG_BYTES = 2 * 1024 * 1024;
const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
const MODEL_CATALOG_RETRY_BACKOFF_MS = 30_000;

export type ChatGptReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra';

const REASONING_EFFORTS = new Set<ChatGptReasoningEffort>([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export interface ChatGptCodexModel {
  slug: string;
  displayName?: string;
  priority: number;
  contextWindow?: number;
  maxContextWindow?: number;
  /** Share of `contextWindow` the service keeps usable for the conversation. */
  effectiveContextPercent?: number;
  supportsVision?: boolean;
  defaultReasoningEffort?: ChatGptReasoningEffort;
  supportedReasoningEfforts: ChatGptReasoningEffort[];
  useResponsesLite: boolean;
}

export interface ChatGptCodexModelCatalog {
  models: ChatGptCodexModel[];
  etag?: string;
  fetchedAt: number;
}

interface RawModel {
  slug?: unknown;
  display_name?: unknown;
  priority?: unknown;
  visibility?: unknown;
  supported_in_api?: unknown;
  context_window?: unknown;
  max_context_window?: unknown;
  effective_context_window_percent?: unknown;
  input_modalities?: unknown;
  default_reasoning_level?: unknown;
  supported_reasoning_levels?: unknown;
  use_responses_lite?: unknown;
}

interface RawModelsResponse {
  models?: unknown;
}

export type ChatGptModelCatalogProvider = (
  auth: ChatGptAuth,
) => Promise<ChatGptCodexModelCatalog | null>;

export function normalizeChatGptOAuthModel(model: string): string {
  const trimmed = model.trim();
  return trimmed.toLowerCase() === CHATGPT_OAUTH_API_ALIAS.toLowerCase()
    ? CHATGPT_OAUTH_API_ALIAS_TARGET
    : trimmed;
}

export function findChatGptModel(
  catalog: ChatGptCodexModelCatalog | null | undefined,
  model: string,
): ChatGptCodexModel | undefined {
  const normalized = normalizeChatGptOAuthModel(model).toLowerCase();
  return catalog?.models.find((candidate) => candidate.slug.toLowerCase() === normalized);
}

/**
 * Preserve a compatible user selection. If it is absent from a discovered
 * catalog, prefer Sol and then the account's first list-visible API model.
 */
export function selectChatGptOAuthModel(
  requestedModel: string | undefined,
  catalog?: ChatGptCodexModelCatalog | null,
): string {
  const requested = requestedModel
    ? normalizeChatGptOAuthModel(requestedModel)
    : CHATGPT_OAUTH_DEFAULT_MODEL;

  if (!catalog || catalog.models.length === 0) {
    return isChatGptSubscriptionModel(requested)
      ? requested
      : CHATGPT_OAUTH_DEFAULT_MODEL;
  }

  const requestedMatch = findChatGptModel(catalog, requested);
  if (requestedMatch) return requestedMatch.slug;

  const preferred = findChatGptModel(catalog, CHATGPT_OAUTH_DEFAULT_MODEL);
  return preferred?.slug ?? catalog.models[0]?.slug ?? CHATGPT_OAUTH_SAFE_FALLBACK_MODEL;
}

/**
 * Return account-supported alternatives in backend priority order. Without a
 * catalog we make one conservative retry on gpt-5.5 and stop.
 */
export function getChatGptOAuthFallbackModels(
  currentModel: string,
  catalog?: ChatGptCodexModelCatalog | null,
): string[] {
  const current = normalizeChatGptOAuthModel(currentModel).toLowerCase();
  if (!catalog || catalog.models.length === 0) {
    return current === CHATGPT_OAUTH_SAFE_FALLBACK_MODEL
      ? []
      : [CHATGPT_OAUTH_SAFE_FALLBACK_MODEL];
  }

  return catalog.models
    .map((model) => model.slug)
    .filter((slug) => slug.toLowerCase() !== current);
}

/** Never treat authentication, quota, or transient failures as model errors. */
export function isChatGptModelCompatibilityError(status: number, body: string): boolean {
  if (status !== 400 && status !== 404) return false;

  let code = '';
  let message = body;
  try {
    const parsed = JSON.parse(body) as {
      code?: unknown;
      detail?: unknown;
      message?: unknown;
      error?: { code?: unknown; message?: unknown };
    };
    code = String(parsed.error?.code ?? parsed.code ?? '');
    message = String(parsed.error?.message ?? parsed.detail ?? parsed.message ?? body);
  } catch {
    // Plain-text backend errors are still matched below.
  }

  if (/^model_(?:not_found|not_supported)$/i.test(code)) return true;
  return /model/i.test(message) && /(?:not|isn.t).{0,12}(?:supported|available|found)/i.test(message);
}

export function resolveChatGptReasoningEffort(
  requested: string | undefined,
  model: string,
  catalog?: ChatGptCodexModelCatalog | null,
): ChatGptReasoningEffort | undefined {
  const modelInfo = findChatGptModel(catalog, model);
  const normalizedRequested = requested?.trim().toLowerCase() === 'off'
    ? 'none'
    : requested?.trim().toLowerCase();
  const requestedEffort = normalizedRequested && REASONING_EFFORTS.has(
    normalizedRequested as ChatGptReasoningEffort,
  )
    ? normalizedRequested as ChatGptReasoningEffort
    : modelInfo?.defaultReasoningEffort ??
      (hasOfflineReasoningProfile(model)
        ? offlineDefaultReasoningEffort(model)
        : undefined);

  if (!requestedEffort) return undefined;
  const supported = modelInfo?.supportedReasoningEfforts ?? inferReasoningEfforts(model);
  if (supported.length === 0 || supported.includes(requestedEffort)) return requestedEffort;

  const downgradeOrder: ChatGptReasoningEffort[] = [
    'ultra',
    'max',
    'xhigh',
    'high',
    'medium',
    'low',
    'minimal',
    'none',
  ];
  const requestedIndex = downgradeOrder.indexOf(requestedEffort);
  return downgradeOrder.slice(Math.max(0, requestedIndex)).find((effort) => supported.includes(effort))
    ?? supported[0];
}

// Offline data applies only when account discovery has no answer.
const ultraEffortModels = new Set(fallbackData.chatgptOAuth.ultraEffortModels.map(id => id.toLowerCase()));
const maxEffortModels = new Set(fallbackData.chatgptOAuth.maxEffortModels.map(id => id.toLowerCase()));
const lowDefaultModels = new Set(fallbackData.chatgptOAuth.lowDefaultModels.map(id => id.toLowerCase()));

function offlineDefaultReasoningEffort(model: string): ChatGptReasoningEffort {
  return process.env.CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS === '1' &&
    lowDefaultModels.has(normalizeChatGptOAuthModel(model).toLowerCase())
    ? 'low'
    : 'medium';
}

function hasOfflineReasoningProfile(model: string): boolean {
  const id = normalizeChatGptOAuthModel(model).toLowerCase();
  return ultraEffortModels.has(id) || maxEffortModels.has(id);
}

function inferReasoningEfforts(model: string): ChatGptReasoningEffort[] {
  const normalized = normalizeChatGptOAuthModel(model).toLowerCase();
  if (ultraEffortModels.has(normalized)) {
    return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  }
  if (maxEffortModels.has(normalized)) {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  return ['minimal', 'low', 'medium', 'high', 'xhigh'];
}

export function modelUsesResponsesLite(
  model: string,
  catalog?: ChatGptCodexModelCatalog | null,
): boolean {
  const info = findChatGptModel(catalog, model);
  if (info) return info.useResponsesLite;
  return hasOfflineReasoningProfile(model);
}

export function parseChatGptModelCatalog(
  payload: unknown,
  etag?: string,
  fetchedAt = Date.now(),
): ChatGptCodexModelCatalog | null {
  const rawModels = (payload as RawModelsResponse | null)?.models;
  if (!Array.isArray(rawModels)) return null;

  const models = rawModels.slice(0, MAX_CATALOGUE_MODELS)
    .map(parseModel)
    .filter((model): model is ChatGptCodexModel => model !== null)
    .sort((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));

  if (models.length === 0) return null;
  return { models, etag, fetchedAt };
}

function parseModel(raw: unknown): ChatGptCodexModel | null {
  const model = raw as RawModel;
  if (
    !isModelIdentifier(model?.slug) ||
    model.visibility !== 'list' ||
    model.supported_in_api !== true
  ) {
    return null;
  }

  const efforts = Array.isArray(model.supported_reasoning_levels)
    ? model.supported_reasoning_levels.flatMap((entry): ChatGptReasoningEffort[] => {
        const effort = typeof entry === 'string'
          ? entry
          : (entry as { effort?: unknown } | null)?.effort;
        return typeof effort === 'string' && REASONING_EFFORTS.has(effort as ChatGptReasoningEffort)
          ? [effort as ChatGptReasoningEffort]
          : [];
      })
    : [];

  const defaultEffort = typeof model.default_reasoning_level === 'string' &&
    REASONING_EFFORTS.has(model.default_reasoning_level as ChatGptReasoningEffort)
    ? model.default_reasoning_level as ChatGptReasoningEffort
    : undefined;

  return {
    slug: model.slug,
    displayName: typeof model.display_name === 'string' ? model.display_name : undefined,
    priority: typeof model.priority === 'number' && Number.isFinite(model.priority)
      ? model.priority
      : Number.MAX_SAFE_INTEGER,
    contextWindow: positiveInteger(model.context_window),
    maxContextWindow: positiveInteger(model.max_context_window),
    effectiveContextPercent: positiveInteger(model.effective_context_window_percent),
    ...(Array.isArray(model.input_modalities) ? { supportsVision: model.input_modalities.includes('image') } : {}),
    defaultReasoningEffort: defaultEffort,
    supportedReasoningEfforts: efforts,
    useResponsesLite: model.use_responses_lite === true,
  };
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

export interface ChatGptModelCatalogClientOptions {
  fetchImpl?: typeof fetch;
  clientVersion?: string;
  timeoutMs?: number;
  cacheTtlMs?: number;
  retryBackoffMs?: number;
}

/** Account-aware, ETag-revalidating client for the Codex `/models` route. */
export class ChatGptModelCatalogClient {
  private readonly fetchImpl: typeof fetch;
  private readonly clientVersion: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly retryBackoffMs: number;
  private cached: ChatGptCodexModelCatalog | null = null;
  private cachedAccountId: string | undefined;
  private inFlightByAccount = new Map<string, Promise<ChatGptCodexModelCatalog | null>>();
  private lastAttemptAtByAccount = new Map<string, number>();

  constructor(opts: ChatGptModelCatalogClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.clientVersion = opts.clientVersion?.trim() || resolveCodexClientVersion();
    this.timeoutMs = opts.timeoutMs ?? MODEL_CATALOG_TIMEOUT_MS;
    this.cacheTtlMs = opts.cacheTtlMs ?? MODEL_CATALOG_TTL_MS;
    this.retryBackoffMs = opts.retryBackoffMs ?? MODEL_CATALOG_RETRY_BACKOFF_MS;
  }

  async discover(auth: ChatGptAuth): Promise<ChatGptCodexModelCatalog | null> {
    if (isLocalOnly()) return null;
    // Without an account id, avoid sharing an in-flight result across two
    // anonymous auth bundles. The bearer token is deliberately never used as
    // a cache key or retained in memory beyond the request closure.
    if (!auth.account_id) return this.fetchCatalog(auth);

    const existing = this.inFlightByAccount.get(auth.account_id);
    if (existing) return existing;
    const now = Date.now();
    const hasAccountCache = auth.account_id === this.cachedAccountId && this.cached !== null;
    if (hasAccountCache && now - this.cached!.fetchedAt < this.cacheTtlMs) {
      return this.cached;
    }
    const lastAttemptAt = this.lastAttemptAtByAccount.get(auth.account_id) ?? 0;
    if (now - lastAttemptAt < this.retryBackoffMs) {
      return hasAccountCache ? this.cached : null;
    }

    this.lastAttemptAtByAccount.set(auth.account_id, now);
    const pending = this.fetchCatalog(auth).finally(() => {
      this.inFlightByAccount.delete(auth.account_id!);
    });
    this.inFlightByAccount.set(auth.account_id, pending);
    return pending;
  }

  private async fetchCatalog(auth: ChatGptAuth): Promise<ChatGptCodexModelCatalog | null> {
    const canReuseCache = Boolean(auth.account_id && auth.account_id === this.cachedAccountId);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.access_token}`,
      Accept: 'application/json',
      originator: ORIGINATOR,
      'x-codex-installation-id': getInstallationId(),
      'User-Agent': `codebuddy/${process.env.npm_package_version ?? 'dev'}`,
    };
    if (auth.account_id) headers['ChatGPT-Account-ID'] = auth.account_id;
    if (auth.is_fedramp) headers['X-OpenAI-Fedramp'] = 'true';
    if (canReuseCache && this.cached?.etag) headers['If-None-Match'] = this.cached.etag;

    const url = new URL(MODELS_URL);
    url.searchParams.set('client_version', this.clientVersion);

    try {
      const response = await guardedModelFetch(this.fetchImpl)(url, {
        redirect: 'error',
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status === 304 && canReuseCache && this.cached) {
        this.cached = { ...this.cached, fetchedAt: Date.now() };
        if (auth.account_id) this.lastAttemptAtByAccount.delete(auth.account_id);
        return this.cached;
      }
      if (!response.ok) {
        logger.debug('[chatgpt-models] Model discovery unavailable', { status: response.status });
        return canReuseCache ? this.cached : null;
      }

      const parsed = parseChatGptModelCatalog(
        await readCatalogueBody(response, MAX_MODEL_CATALOG_BYTES),
        response.headers.get('etag') ?? undefined,
      );
      if (!parsed) {
        logger.warn('[chatgpt-models] Ignoring malformed or empty model catalog response');
        return canReuseCache ? this.cached : null;
      }
      this.cached = parsed;
      this.cachedAccountId = auth.account_id;
      if (auth.account_id) this.lastAttemptAtByAccount.delete(auth.account_id);
      return parsed;
    } catch (error) {
      logger.debug('[chatgpt-models] Model discovery failed; using safe local policy', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return canReuseCache ? this.cached : null;
    }
  }
}

let defaultCatalogClient: ChatGptModelCatalogClient | null = null;

/** Limits of this account, as the subscription backend announces them. */
export function chatGptModelFacts(model: ChatGptCodexModel): ModelFacts {
  const percent = model.effectiveContextPercent;
  return {
    // `context_window`, not `max_context_window`: the larger one is an option of the service.
    ...(model.contextWindow ? {
      contextWindow: Math.floor(model.contextWindow * (percent && percent <= 100 ? percent : 100) / 100),
    } : {}),
    ...(model.supportsVision !== undefined ? { supportsVision: model.supportsVision } : {}),
    ...(model.supportedReasoningEfforts.length > 0 ? { supportsReasoning: true } : {}),
  };
}

export function discoverChatGptModels(
  auth: ChatGptAuth,
): Promise<ChatGptCodexModelCatalog | null> {
  defaultCatalogClient ??= new ChatGptModelCatalogClient();
  return defaultCatalogClient.discover(auth);
}
