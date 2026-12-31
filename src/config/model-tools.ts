/**
 * Per-Model Tool Configuration (Codex-inspired)
 *
 * Different models get different tool sets and prompt templates
 * based on their capabilities. For example, smaller models might
 * not get complex tools, and some models support specific features
 * like extended thinking or structured outputs.
 */

import { logger } from '../utils/logger.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';
import { getSessionLlmRoute } from '../providers/session-llm-route.js';
import { findUserModelSettings, getModelSettings, refreshModelSettings, resetModelSettings } from './model-capability-data.js';
import { bareModelName, matchModel } from './model-name-match.js';
import { findNearestRelative } from './model-family.js';
import { findModelFacts, listModelFacts, modelFactsRevision, rememberContextWindow, resetModelFacts, type ModelFacts } from './model-facts.js';
import { UNKNOWN_MODEL_LIMITS } from './model-limits.js';
import { providerAt } from './model-price-sources.js';
import { findPublicModel, listPublicModels } from './public-model-catalog.js';
import { installCataloguePriceOverlays } from './model-pricing.js';
import type { ModelStrength } from './model-strengths.js';

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export function isOfficialOpenAIEndpoint(baseURL: string): boolean {
  try {
    const hostname = new URL(baseURL).hostname.toLowerCase();
    return hostname === 'openai.com' || hostname.endsWith('.openai.com');
  } catch {
    return false;
  }
}

/**
 * OpenAI `/v1/chat/completions` rejects function tools on GPT-5.6 / GPT-6+
 * models unless `reasoning_effort` is `'none'` (and `gpt-6.2-sol` rejects
 * `'none'` altogether). Routing official OpenAI tool calls for those families
 * to `/v1/responses` preserves reasoning and function calling cleanly.
 */
export function requiresOpenAIResponsesForTools(baseURL: string, model: string, useTools: boolean): boolean {
  return useTools && isOfficialOpenAIEndpoint(baseURL) && /^(?:gpt-5\.6|gpt-(?:[6-9]|\d{2,}))(?:$|[.-])/i.test(model);
}

/** Native Messages capabilities, documented 2026-10-16. Unknown models fail closed. */
export function getAnthropicCapabilities(model: string, baseURL?: string): { midConversationSystem: boolean; adaptiveThinking: boolean } {
  const name = bareModelName(model).toLowerCase();
  const midConversationSystem = /^claude-(?:(?:fable|mythos)-5(?:-1)?|opus-(?:5(?:-5)?|4-8)|(?:sonnet|haiku)-5-5)(?:-latest|-\d{8})?$/.test(name);
  const adaptiveThinking = midConversationSystem || /^claude-(?:opus|sonnet)-(?:4-[678]|5)(?:-latest|-\d{8})?$/.test(name);
  const announced = findModelFacts(model, baseURL)?.facts;
  const catalog = findPublicModel('anthropic', name);
  return {
    midConversationSystem: announced?.midConversationSystem ?? catalog?.midConversationSystem ?? midConversationSystem,
    adaptiveThinking: announced?.adaptiveThinking ?? catalog?.adaptiveThinking ?? adaptiveThinking,
  };
}

export interface ModelToolConfig {
  /** Model name pattern (glob-like matching) */
  model: string;
  /**
   * Strengths the booleans cannot express (code, thinking, french, fast,
   * cheap). reasoning/vision/tool-calling/long-context are DERIVED from the
   * booleans + contextWindow by `getModelStrengths()` — do not duplicate them
   * here. This field is the single source of truth that replaced the three
   * name-regex mappers (inferStrengths / deriveStrengths / cfgToStrengths).
   */
  strengths?: ModelStrength[];
  /** Tools to enable for this model (null = all tools) */
  enabledTools?: string[] | null;
  /** Tools to disable for this model */
  disabledTools?: string[];
  /** Maximum tool rounds per turn */
  maxToolRounds?: number;
  /** Whether this model supports extended thinking/reasoning */
  supportsReasoning?: boolean;
  /** Reasoning efforts accepted by the model API, when explicitly documented. */
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  /** Whether this model supports structured tool calls (function calling) */
  supportsToolCalls?: boolean;
  /** Whether this model supports vision/images */
  supportsVision?: boolean;
  /** False when the model API rejects the temperature parameter. Absent preserves the default. */
  acceptsTemperature?: boolean;
  /** System prompt template override */
  systemPromptTemplate?: string;
  /** Max output tokens for this model */
  maxOutputTokens?: number;
  /** Context window size */
  contextWindow?: number;
  /** Offline context advertised by the ChatGPT subscription route when it differs from the API. */
  chatGptContextWindow?: number;
  /** Preferred patch format: 'unified' | 'search_replace' | 'full_file' */
  patchFormat?: 'unified' | 'search_replace' | 'full_file';
  /**
   * Phase d.22 — system-prompt size profile.
   *   - `'lite'` : minimal SP (base + writing-rules only). For small
   *     local models (Ollama qwen 7b, llama3 8b) that drown in context
   *     and hallucinate tool calls when shown 73 KB of directives.
   *   - `'standard'` (default) : query-classified gating per
   *     `classifyQuery(message).complexity` — trivial gets minimal,
   *     complex gets full.
   *   - `'rich'` : every block always injected. For top-tier cloud
   *     models (Claude Opus, Grok-3) that handle and benefit from the
   *     full instruction set.
   */
  promptProfile?: 'lite' | 'standard' | 'rich';
  /**
   * Programmatic tool calling policy (P5, `src/config/code-exec-policy.ts`).
   * Absent = `offer` (historical behaviour). `prefer` requires `codeExecEvidence`.
   */
  codeExec?: 'off' | 'offer' | 'prefer';
  /** Path of the Buddy recette report (ADV01–ADV09) that justifies `codeExec: 'prefer'`. */
  codeExecEvidence?: string;
}

/**
 * Default per-model configurations, loaded from `data/model-capabilities.json`
 * (plus the per-user overlay, see `model-capability-data.ts`) on first use.
 * Models are matched in order — first match wins.
 */
function getDefaultModelConfigs(): ModelToolConfig[] {
  return getModelSettings().table;
}

/** Test seam: reload the capability table (and its overlay) on next use. */
export function resetModelToolConfigData(): void {
  resetModelSettings();
  _configCache.clear();
  resetModelStrengthsCache();
}

interface ModelConfigMatch {
  config: ModelToolConfig;
  /** Le motif a été trouvé sur le nom NU : la fenêtre déclarée est une estimation de famille. */
  byFamily: boolean;
}

function findConfigMatch(modelName: string, configs: ModelToolConfig[]): ModelConfigMatch | null {
  for (const config of configs) {
    if (matchModel(modelName, config.model)) return { config, byFamily: false };
  }
  const bare = bareModelName(modelName);
  if (bare.toLowerCase() === modelName.trim().toLowerCase()) return null;
  for (const config of configs) {
    if (matchModel(bare, config.model)) return { config, byFamily: true };
  }
  return null;
}

/**
 * Get the tool configuration for a specific model.
 * Falls back to permissive defaults if no match.
 * Results are cached per model name (when no custom configs are provided).
 */
const _configCache = new Map<string, ExplainedModelConfig>();
export type RuntimeContextSource = 'local' | 'catalog';

function modelCacheKey(modelName: string): string {
  return modelName.trim().toLowerCase();
}

/**
 * `CODEBUDDY_MAX_CONTEXT` is the user's explicit override: it wins over the
 * declared table AND over discovery, for every consumer (context manager and
 * system-prompt budget alike). Read at call time, never cached, so a test or a
 * wrapper can set it after the first lookup.
 */
function applyEnvContextOverride(config: ModelToolConfig): ModelToolConfig {
  const envMaxContext = Number(process.env.CODEBUDDY_MAX_CONTEXT);
  if (!Number.isFinite(envMaxContext) || envMaxContext <= 0) return config;
  const contextWindow = Math.floor(envMaxContext);
  return contextWindow === config.contextWindow ? config : { ...config, contextWindow };
}

// Legacy callers with no endpoint supply only a local estimate. A measured
// serving address is recorded directly by primeLocalRuntimeModelConfig.
export function cacheRuntimeModelContextWindow(
  modelName: string, contextWindow: number, source: RuntimeContextSource = 'local',
): void {
  const match = findConfigMatch(modelName, getDefaultModelConfigs());
  const ceiling = source === 'local' && !match?.byFamily ? match?.config.contextWindow : undefined;
  rememberContextWindow(source, getSessionLlmRoute()?.baseURL ?? '', modelName, Math.min(ceiling ?? Infinity, contextWindow));
}

export function resetRuntimeModelContextCache(): void {
  resetModelFacts();
  _configCache.clear();
  resetModelStrengthsCache();
}

/** Champs qu'une surcharge de catalogue peut poser sur la fiche intégrée. */
export interface ModelCatalogueCapabilityOverlay {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  supportsToolCalls?: boolean;
}

const _catalogueOverlays = new Map<string, ModelCatalogueCapabilityOverlay>();

/** Pose les surcharges utilisateur. `null` retire tout. N'affecte pas le catalogue intégré. */
export function installModelCatalogueOverlays(
  entries: Record<string, ModelCatalogueCapabilityOverlay> | null,
): void {
  _catalogueOverlays.clear();
  if (entries) {
    for (const [modelName, overlay] of Object.entries(entries)) {
      if (!modelName.trim()) continue;
      _catalogueOverlays.set(modelCacheKey(modelName), overlay);
    }
  }
  _configCache.clear();
  resetModelStrengthsCache();
}

export function resetModelCatalogueOverlays(): void {
  installModelCatalogueOverlays(null);
  installCataloguePriceOverlays(null);
}

/**
 * Le motif qui couvre ce modèle, ou `null` s'il n'en existe aucun.
 *
 * `getModelToolConfig` renvoie toujours quelque chose : un repli prudent quand le modèle
 * est inconnu. Impossible, dès lors, de distinguer « déclaré » de « deviné ». Cette
 * fonction le dit — c'est ce qui permet à `getModelInfo` de reconnaître les modèles
 * décrits ici sans les dupliquer dans `SUPPORTED_MODELS`.
 */
export function findModelToolConfig(
  modelName: string,
  customConfigs?: ModelToolConfig[],
): ModelToolConfig | null {
  return findConfigMatch(modelName, [...(customConfigs || []), ...getDefaultModelConfigs()])?.config ?? null;
}

/** Read-only view of the built-in table (consistency tests, e.g. P5 `codeExecEvidence`). */
export function listDefaultModelToolConfigs(): readonly Readonly<ModelToolConfig>[] {
  return getDefaultModelConfigs().map((config) => Object.freeze({ ...config }));
}

export { bareModelName };

/** Where a value comes from, from the strongest to the weakest. */
export type ModelLimitSource = 'user' | 'provider' | 'shipped' | 'catalogue' | 'estimated' | 'fallback';

type LimitField = 'contextWindow' | 'maxOutputTokens' | 'supportsVision' | 'supportsToolCalls' | 'supportsReasoning';
const LIMIT_FIELDS: readonly LimitField[] = [
  'contextWindow', 'maxOutputTokens', 'supportsVision', 'supportsToolCalls', 'supportsReasoning',
];

export interface ExplainedModelConfig {
  config: ModelToolConfig;
  sources: Record<LimitField, ModelLimitSource>;
  /** Relative the « estimated » values were taken from. */
  estimatedFrom?: string;
  provider?: string;
}

const LOCAL_RUNTIMES = new Set(['ollama', 'lmstudio', 'lemonade', 'vllm']);

/** Models the provider is known to serve, with their limits, to find a relative of a new one. */
function relativesAt(provider: string, baseURL: string | undefined): Array<{ id: string; facts: ModelFacts }> {
  const announced = listModelFacts(baseURL);
  const listed = (findRuntimeProvider(provider)?.models ?? []).flatMap((id) => {
    const match = findConfigMatch(id, getDefaultModelConfigs());
    if (!match) return [];
    const { chatGptContextWindow, ...config } = match.config;
    return [{
      id,
      facts: { ...config, contextWindow: (provider === 'chatgpt' ? chatGptContextWindow : undefined) ?? config.contextWindow },
    }];
  });
  return [...announced, ...listPublicModels(provider), ...listed];
}

function computeModelConfig(
  modelName: string,
  customConfigs: ModelToolConfig[] | undefined,
  baseURL: string | undefined,
): ExplainedModelConfig {
  const table = [...(customConfigs ?? []), ...getDefaultModelConfigs()];
  const first = findConfigMatch(modelName, table);
  // An entry the user added completes what is known of the model, it does not hide it.
  const added = first && getModelSettings().added.has(first.config) ? first.config : undefined;
  const match = added ? findConfigMatch(modelName, table.filter(config => !getModelSettings().added.has(config))) : first;
  const provider = providerAt(baseURL, modelName);
  let config: ModelToolConfig;
  let estimatedFrom: string | undefined;
  const sources = {} as Record<LimitField, ModelLimitSource>;
  const mark = (fields: object, source: ModelLimitSource): void => {
    for (const field of LIMIT_FIELDS) if ((fields as ModelToolConfig)[field] !== undefined) sources[field] = source;
  };
  const put = (facts: ModelFacts, source: ModelLimitSource): void => {
    const { price: _price, ...limits } = facts;
    const changed = LIMIT_FIELDS.some(field => limits[field] !== undefined && limits[field] !== config[field]);
    if (changed) config = { ...config, ...Object.fromEntries(LIMIT_FIELDS.flatMap(field => limits[field] === undefined ? [] : [[field, limits[field]]])) };
    mark(limits, source);
  };

  if (match) {
    config = match.config;
    for (const field of LIMIT_FIELDS) sources[field] = 'fallback';
    mark(match.config, 'shipped');
    logger.debug('Model tool config matched', { model: modelName, pattern: match.config.model, byFamily: match.byFamily });
  } else {
    config = { model: modelName, ...UNKNOWN_MODEL_LIMITS, patchFormat: 'search_replace' };
    mark(config, 'fallback');
    logger.debug('No model tool config match, using defaults', { model: modelName });
  }

  // Apply each field independently, from the weakest evidence to the strongest.
  if (provider && !LOCAL_RUNTIMES.has(provider)) {
    const known = findPublicModel(provider, modelName);
    if (known && (!match || baseURL || getSessionLlmRoute()?.baseURL)) put(known, 'catalogue');
    else if (!match) {
      const relative = findNearestRelative(modelName, relativesAt(provider, baseURL));
      if (relative) {
        put(relative.facts, 'estimated');
        estimatedFrom = relative.id;
      }
    }
  }
  const announced = findModelFacts(modelName, baseURL);
  if (announced) put(announced.facts, 'provider');

  const overlay = _catalogueOverlays.get(modelCacheKey(modelName));
  if (overlay) put(overlay, 'user');
  const chosen = findUserModelSettings(modelName, provider);
  if (added) config = { ...config, ...added };
  if (chosen) put(chosen, 'user');
  return { config, sources, ...(estimatedFrom ? { estimatedFrom } : {}), ...(provider ? { provider } : {}) };
}

let factsRevision = -1;

function explained(modelName: string, customConfigs: ModelToolConfig[] | undefined, baseURL: string | undefined): ExplainedModelConfig {
  if (refreshModelSettings()) {
    _configCache.clear();
    resetModelStrengthsCache();
  }
  if (customConfigs) return computeModelConfig(modelName, customConfigs, baseURL);
  // The same name can have other limits at another address.
  const key = `${baseURL ?? getSessionLlmRoute()?.baseURL ?? ''}\0${modelName}`;
  let entry = factsRevision === modelFactsRevision() ? _configCache.get(key) : undefined;
  if (!entry) {
    entry = computeModelConfig(modelName, undefined, baseURL);
    if (factsRevision !== modelFactsRevision()) {
      _configCache.clear();
      resetModelStrengthsCache();
      factsRevision = modelFactsRevision();
    }
    _configCache.set(key, entry);
  }
  return entry;
}

/** Effective limits of a model at an address (default: the session), and where each one comes from. */
export function explainModelToolConfig(modelName: string, baseURL?: string): ExplainedModelConfig {
  const entry = explained(modelName, undefined, baseURL);
  const config = applyEnvContextOverride(entry.config);
  const sources = { ...entry.sources };
  for (const field of LIMIT_FIELDS) if (config[field] !== entry.config[field]) sources[field] = 'user';
  return { ...entry, config, sources };
}

export function getModelToolConfig(
  modelName: string,
  customConfigs?: ModelToolConfig[],
  baseURL?: string,
): ModelToolConfig {
  return applyEnvContextOverride(explained(modelName, customConfigs, baseURL).config);
}

// ─── Model strengths (single source of truth) ───────────────────────
//
// Replaces the three divergent name→strengths mappers that used to live in
// fleet/model-capability-heuristics.ts (inferStrengths), fleet/capability-
// registry.ts (deriveStrengths) and fleet/model-inventory.ts (cfgToStrengths)
// — all three now delegate here.

/** Name heuristics for strengths the config booleans cannot express. */
const NAME_CODE = /code|coder|codex/i;
const NAME_THINKING = /thinking|reasoner|qwq|r1\b|a3b/i;
const NAME_FAST_CHEAP = /flash|mini|fast|haiku|small|nano|tiny|gemma|:3b|:4b|:7b|:8b|\b3b\b|\b7b\b|\b8b\b/i;
const NAME_FRENCH = /mistral|qwen|gemma|mixtral/i;

/** Fallback-only heuristics — applied ONLY when no glob matched (the config
 * booleans are authoritative for reasoning/vision when a glob DID match). */
const NAME_REASONING_FALLBACK = /opus|gpt-[56]|o1|o3|o4|reason|think|r1|qwq|deepseek|gemini|sonnet|grok-[34]/i;
const NAME_VISION_FALLBACK = /vision|gpt-4o|gpt-[56]|gemini/i;
const NAME_LONG_CONTEXT_FALLBACK = /gemini|pro|opus|sonnet|long|1m|200k|128k/i;

function matchModelConfig(modelName: string): { cfg: ModelToolConfig; matched: boolean } {
  const match = findConfigMatch(modelName, getDefaultModelConfigs());
  if (match) return { cfg: getModelToolConfig(modelName), matched: true };
  return { cfg: getModelToolConfig(modelName), matched: false };
}

const _strengthsCache = new Map<string, ModelStrength[]>();

/** Test seam — clear the strengths memo. */
export function resetModelStrengthsCache(): void {
  _strengthsCache.clear();
}

/**
 * Derive a model's strengths from its config entry (single source of truth).
 *
 * Precedence:
 *  - **Glob matched** — the config booleans are AUTHORITATIVE: reasoning /
 *    vision / tool-calling come from `supportsReasoning` / `supportsVision` /
 *    `supportsToolCalls`, long-context from `contextWindow ≥ 128k`. The
 *    explicit `strengths` field and the name heuristics add ONLY strengths
 *    the booleans cannot express (code, thinking, fast, cheap, french) — a
 *    name pattern never grants vision/reasoning/tool-calling against the
 *    config (e.g. gpt-5-codex is NOT vision, qwen2.5 is NOT tool-calling).
 *  - **No glob matched** (unknown model) — no authoritative data, so the full
 *    legacy regex union applies, plus the permissive fallback's booleans
 *    (which include tool-calling).
 */
export function getModelStrengths(modelName: string): ModelStrength[] {
  const { cfg, matched } = matchModelConfig(modelName);
  const cacheKey = `${modelName}\0${cfg.contextWindow}`;
  const cached = _strengthsCache.get(cacheKey);
  if (cached) return [...cached];

  const out = new Set<ModelStrength>();

  if (cfg.supportsReasoning) out.add('reasoning');
  if (cfg.supportsVision) out.add('vision');
  if (cfg.supportsToolCalls) out.add('tool-calling');
  if ((cfg.contextWindow ?? 0) >= 128_000) out.add('long-context');

  if (matched) {
    for (const s of cfg.strengths ?? []) out.add(s);
  }
  if (NAME_CODE.test(modelName)) out.add('code');
  if (NAME_THINKING.test(modelName)) out.add('thinking');
  if (NAME_FAST_CHEAP.test(modelName)) {
    out.add('fast');
    out.add('cheap');
  }
  if (NAME_FRENCH.test(modelName)) out.add('french');

  if (!matched) {
    if (NAME_REASONING_FALLBACK.test(modelName)) {
      out.add('reasoning');
      out.add('thinking');
    }
    if (NAME_VISION_FALLBACK.test(modelName)) out.add('vision');
    if (NAME_LONG_CONTEXT_FALLBACK.test(modelName)) out.add('long-context');
  }

  const arr = [...out];
  _strengthsCache.set(cacheKey, arr);
  return [...arr];
}

/**
 * Filter a list of tool names based on model capabilities.
 */
export function filterToolsForModel(
  toolNames: string[],
  modelConfig: ModelToolConfig,
): string[] {
  let filtered = [...toolNames];

  // Remove disabled tools
  if (modelConfig.disabledTools) {
    filtered = filtered.filter(t => !modelConfig.disabledTools!.includes(t));
  }

  // Keep only enabled tools (if specified)
  if (modelConfig.enabledTools) {
    filtered = filtered.filter(t => modelConfig.enabledTools!.includes(t));
  }

  // Remove vision tools if not supported
  if (!modelConfig.supportsVision) {
    filtered = filtered.filter(t => !['view_image', 'screenshot', 'screen_capture'].includes(t));
  }

  return filtered;
}
