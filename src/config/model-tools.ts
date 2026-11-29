/**
 * Per-Model Tool Configuration (Codex-inspired)
 *
 * Different models get different tool sets and prompt templates
 * based on their capabilities. For example, smaller models might
 * not get complex tools, and some models support specific features
 * like extended thinking or structured outputs.
 */

import { logger } from '../utils/logger.js';
import { loadModelCapabilityData } from './model-capability-data.js';
import { installCataloguePriceOverlays } from './model-pricing.js';
import type { ModelStrength } from './model-strengths.js';

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** Native Messages capabilities, documented 2026-10-16. Unknown models fail closed. */
export function getAnthropicCapabilities(model: string): { midConversationSystem: boolean; adaptiveThinking: boolean } {
  const name = bareModelName(model).toLowerCase();
  const midConversationSystem = /^claude-(?:(?:fable|mythos)-5(?:-1)?|opus-(?:5(?:-5)?|4-8)|(?:sonnet|haiku)-5-5)(?:-latest|-\d{8})?$/.test(name);
  const adaptiveThinking = midConversationSystem || /^claude-(?:opus|sonnet)-(?:4-[678]|5)(?:-latest|-\d{8})?$/.test(name);
  return { midConversationSystem, adaptiveThinking };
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
let defaultModelConfigs: ModelToolConfig[] | undefined;

function getDefaultModelConfigs(): ModelToolConfig[] {
  defaultModelConfigs ??= loadModelCapabilityData();
  return defaultModelConfigs;
}

/** Test seam: reload the capability table (and its overlay) on next use. */
export function resetModelToolConfigData(): void {
  defaultModelConfigs = undefined;
  _configCache.clear();
  resetModelStrengthsCache();
}

/**
 * Match a model name against a pattern with glob-like wildcards.
 */
/** Tags de routage que les passerelles accolent au nom (`:free`, `:batch`…) — ce n'est pas une taille. */
const ROUTING_TAGS = /:(free|batch|nitro|floor|online|exacto|latest)$/i;

/**
 * Nom « nu » d'un modèle : sans préfixe fournisseur (`moonshotai/kimi-k3` → `kimi-k3`) ni tag
 * de routage (`minimax/minimax-m3:free` → `minimax-m3`). Les passerelles servent les mêmes poids
 * sous des préfixes différents ; c'est le second essai de `getModelToolConfig` quand le nom
 * complet ne correspond à aucun motif. Un tag de taille Ollama (`qwen3.8:27b`) est conservé.
 */
export function bareModelName(modelName: string): string {
  const trimmed = modelName.trim();
  const bare = trimmed.slice(trimmed.lastIndexOf('/') + 1).replace(ROUTING_TAGS, '');
  return bare || trimmed;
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

function matchModel(modelName: string, pattern: string): boolean {
  // Escape regex metacharacters FIRST (except the glob wildcards * and ?), THEN
  // expand the wildcards. Without escaping, a literal '.' in a version pattern
  // like `gpt-5.5` / `gpt-4.1` acted as regex "any char" and could match the
  // wrong family (e.g. `gpt-4.1` matching `gpt-4o1`), assigning a model the
  // wrong context/output caps.
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  // `*` never crosses a `/`: a generic family such as `deepseek*` or `mistral*`
  // must not swallow `deepseek/deepseek-v4-pro` or `mistralai/mistral-large` on
  // the FULL name with its conservative local-runtime caps. Vendor-prefixed
  // names are matched on their bare name in a second pass (see findConfigMatch),
  // where the hosted families declared above take precedence.
  const regex = new RegExp('^' + escaped.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$', 'i');
  return regex.test(modelName);
}

/**
 * Get the tool configuration for a specific model.
 * Falls back to permissive defaults if no match.
 * Results are cached per model name (when no custom configs are provided).
 */
const _configCache = new Map<string, ModelToolConfig>();
export type RuntimeContextSource = 'local' | 'catalog';

interface RuntimeContextCacheEntry {
  contextWindow: number;
  source: RuntimeContextSource;
}

const _runtimeContextWindows = new Map<string, RuntimeContextCacheEntry>();

function modelCacheKey(modelName: string): string {
  return modelName.trim().toLowerCase();
}

function applyRuntimeContextWindow(
  modelName: string,
  config: ModelToolConfig,
  byFamily = false,
): ModelToolConfig {
  const runtimeContext = _runtimeContextWindows.get(modelCacheKey(modelName));
  if (runtimeContext === undefined) return config;

  // A declaration matched on the FULL name is an intentional ceiling, not merely
  // documentation. The runtime can reveal that less context is actually served,
  // but can never enlarge a configured cap (for example the deliberately
  // conservative Gemma profiles above). A FAMILY match (bare name, see
  // `bareModelName`) is only an estimate of the weights: what the serving
  // catalogue publishes for this exact model replaces it, in both directions.
  // Hosted catalogues are not runtime truth for a nominative declaration:
  // providers occasionally publish placeholder metadata (for example a
  // catalogue entry that reports 32k while the named model is documented at
  // 128k). A local runtime still measures the context it actually serves and
  // may lower the nominative declaration.
  if (runtimeContext.source === 'catalog' && !byFamily && config.contextWindow !== undefined) {
    return config;
  }
  const contextWindow = config.contextWindow === undefined || byFamily
    ? runtimeContext.contextWindow
    : Math.min(config.contextWindow, runtimeContext.contextWindow);
  return contextWindow === config.contextWindow ? config : { ...config, contextWindow };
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

/**
 * Prime the synchronous hot-path cache with a limit measured asynchronously.
 * Invalid values are ignored so discovery stays fail-open. Direct callers
 * default to `local` for backwards compatibility; catalogue probes pass their
 * source explicitly from `local-runtime-context.ts`.
 */
export function cacheRuntimeModelContextWindow(
  modelName: string,
  contextWindow: number,
  source: RuntimeContextSource = 'local',
): void {
  if (!modelName.trim() || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return;

  const normalizedModel = modelCacheKey(modelName);
  _runtimeContextWindows.set(normalizedModel, { contextWindow, source });
  for (const cachedModel of _configCache.keys()) {
    if (modelCacheKey(cachedModel) === normalizedModel) _configCache.delete(cachedModel);
  }
  resetModelStrengthsCache();
}

/** Test seam: restore the pre-probe behaviour and clear derived memos. */
export function resetRuntimeModelContextCache(): void {
  _runtimeContextWindows.clear();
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

function applyCatalogueOverlay(modelName: string, config: ModelToolConfig): ModelToolConfig {
  const extra = _catalogueOverlays.get(modelCacheKey(modelName));
  if (!extra) return config;
  const next: ModelToolConfig = { ...config };
  if (extra.contextWindow !== undefined) next.contextWindow = extra.contextWindow;
  if (extra.maxOutputTokens !== undefined) next.maxOutputTokens = extra.maxOutputTokens;
  if (extra.supportsReasoning !== undefined) next.supportsReasoning = extra.supportsReasoning;
  if (extra.supportsVision !== undefined) next.supportsVision = extra.supportsVision;
  if (extra.supportsToolCalls !== undefined) next.supportsToolCalls = extra.supportsToolCalls;
  return next;
}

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

export function getModelToolConfig(
  modelName: string,
  customConfigs?: ModelToolConfig[],
): ModelToolConfig {
  // Use cache for default config lookups (hot path)
  if (!customConfigs && _configCache.has(modelName)) {
    return applyEnvContextOverride(applyCatalogueOverlay(modelName, _configCache.get(modelName)!));
  }

  const configs = [...(customConfigs || []), ...getDefaultModelConfigs()];
  const match = findConfigMatch(modelName, configs);
  if (match) {
    logger.debug('Model tool config matched', {
      model: modelName,
      pattern: match.config.model,
      byFamily: match.byFamily,
    });
    const resolved = applyRuntimeContextWindow(modelName, match.config, match.byFamily);
    if (!customConfigs) _configCache.set(modelName, resolved);
    return applyEnvContextOverride(applyCatalogueOverlay(modelName, resolved));
  }

  // Permissive fallback
  logger.debug('No model tool config match, using defaults', { model: modelName });
  const fallback: ModelToolConfig = {
    model: modelName,
    supportsReasoning: false,
    supportsToolCalls: true,
    supportsVision: false,
    contextWindow: _runtimeContextWindows.get(modelCacheKey(modelName))?.contextWindow ?? 32768,
    maxOutputTokens: 4096,
    patchFormat: 'search_replace',
  };
  if (!customConfigs) _configCache.set(modelName, fallback);
  return applyEnvContextOverride(applyCatalogueOverlay(modelName, fallback));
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
const NAME_REASONING_FALLBACK = /opus|gpt-5|o1|o3|reason|think|r1|qwq|deepseek|gemini|sonnet|grok-[34]/i;
const NAME_VISION_FALLBACK = /vision|gpt-4o|gpt-5|gemini/i;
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
