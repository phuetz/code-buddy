import { canonicalModelProvider } from './model-provider-key.js';
/**
 * Per-model capability table: `data/model-capabilities.json` plus an optional
 * per-user overlay at `<CODEBUDDY_HOME|HOME>/.codebuddy/models/model-capabilities.json`.
 *
 * Entries keep their order: the first matching pattern wins (see `model-tools.ts`).
 * The overlay is a list of entries. An entry whose `model` pattern already exists
 * is merged field by field in place; any other entry is placed before the table,
 * so it takes precedence. `note` (provenance: sources, dates) is accepted and
 * dropped. This file is the one place where a user sets the context, the output,
 * the abilities and the price (`price`, USD per million tokens) of a model, for
 * every provider or, with `provider`, for one of them. It comes before anything
 * the provider or a catalogue says. See `docs/catalogue-modeles.md`.
 *
 * An invalid overlay is ignored as a whole with one warning: this table is read
 * by most of the CLI, including `buddy doctor`, so a typo in a user file must not
 * stop it. The bundled table is validated strictly (a broken file is a bug).
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './data/model-capabilities.json' with { type: 'json' };
import type { ModelToolConfig, ReasoningEffort } from './model-tools.js';
import type { ModelStrength } from './model-strengths.js';
import type { ModelFacts, ModelPriceFacts } from './model-facts.js';
import { bareModelName, matchModel } from './model-name-match.js';

const STRENGTHS: Record<ModelStrength, true> = {
  reasoning: true,
  vision: true,
  code: true,
  'long-context': true,
  cheap: true,
  fast: true,
  'tool-calling': true,
  french: true,
  thinking: true,
};
const REASONING_EFFORTS: Record<ReasoningEffort, true> = {
  none: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  ultra: true,
};
const PATCH_FORMATS = ['unified', 'search_replace', 'full_file'];
const PROMPT_PROFILES = ['lite', 'standard', 'rich'];
const CODE_EXEC = ['off', 'offer', 'prefer'];

type Check = (value: unknown) => boolean;

const isString: Check = value => typeof value === 'string' && value.trim() !== '';
const isBoolean: Check = value => typeof value === 'boolean';
const isPositiveInteger: Check = value => Number.isSafeInteger(value) && (value as number) > 0;
// 0 tool rounds is meaningful: a completion-only model (for example a small vision model).
const isNonNegativeInteger: Check = value => Number.isSafeInteger(value) && (value as number) >= 0;
const oneOf = (allowed: readonly string[]): Check => value => typeof value === 'string' && allowed.includes(value);
const listOf = (check: Check): Check => value => Array.isArray(value) && value.every(check);

const FIELDS: Record<Exclude<keyof ModelToolConfig, 'model'>, Check> = {
  strengths: listOf(oneOf(Object.keys(STRENGTHS))),
  enabledTools: value => value === null || listOf(isString)(value),
  disabledTools: listOf(isString),
  maxToolRounds: isNonNegativeInteger,
  supportsReasoning: isBoolean,
  supportedReasoningEfforts: listOf(oneOf(Object.keys(REASONING_EFFORTS))),
  supportsToolCalls: isBoolean,
  supportsVision: isBoolean,
  acceptsTemperature: isBoolean,
  systemPromptTemplate: isString,
  maxOutputTokens: isPositiveInteger,
  contextWindow: isPositiveInteger,
  chatGptContextWindow: isPositiveInteger,
  patchFormat: oneOf(PATCH_FORMATS),
  promptProfile: oneOf(PROMPT_PROFILES),
  codeExec: oneOf(CODE_EXEC),
  codeExecEvidence: isString,
};

/** Entry of the user file: limits of a model, for one provider or for all, and its price. */
export interface UserModelSettings extends ModelToolConfig {
  /** Provider the entry applies to (`openai`, `chatgpt`, `ollama`…). Absent: every provider. */
  provider?: string;
  /** USD per million tokens. */
  price?: ModelPriceFacts;
}

const isRate: Check = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isPrice: Check = value => Boolean(value) && typeof value === 'object'
  && isRate((value as ModelPriceFacts).inputPerMillion) && isRate((value as ModelPriceFacts).outputPerMillion)
  && ((value as ModelPriceFacts).cachedInputPerMillion === undefined || isRate((value as ModelPriceFacts).cachedInputPerMillion))
  && Object.keys(value as object).every(name => ['inputPerMillion', 'outputPerMillion', 'cachedInputPerMillion'].includes(name));

/** The only file a user edits to change the limits or the price of a model. */
export function modelSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir(), '.codebuddy', 'models', 'model-capabilities.json');
}

/** Validate the user file: the fields of the shipped table, plus `provider` and `price`. */
export function parseUserModelSettings(value: unknown, source: string): UserModelSettings[] {
  if (!Array.isArray(value)) throw new Error(`Invalid model capabilities (${source}): a list is expected`);
  return value.map((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid model capabilities (${source}) #${index}: an object is expected`);
    }
    const { provider, price, ...rest } = entry as Record<string, unknown>;
    const [config] = parseModelCapabilityEntries([rest], source);
    if (provider !== undefined && !isString(provider)) throw new Error(`Invalid model capabilities field (${source}) ${config!.model}.provider`);
    if (price !== undefined && !isPrice(price)) throw new Error(`Invalid model capabilities field (${source}) ${config!.model}.price`);
    return {
      ...config!,
      ...(provider !== undefined ? { provider: canonicalModelProvider((provider as string).trim().toLowerCase()) } : {}),
      ...(price !== undefined ? { price: { ...(price as ModelPriceFacts) } } : {}),
    };
  });
}

/** Validate a list of capability entries; `note` is dropped. Throws on the first invalid field. */
export function parseModelCapabilityEntries(value: unknown, source: string): ModelToolConfig[] {
  if (!Array.isArray(value)) throw new Error(`Invalid model capabilities (${source}): a list is expected`);
  return value.map((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid model capabilities (${source}) #${index}: an object is expected`);
    }
    const { model, note: _note, ...fields } = entry as Record<string, unknown>;
    if (!isString(model)) throw new Error(`Invalid model capabilities (${source}) #${index}: model`);
    for (const [name, field] of Object.entries(fields)) {
      const check = (FIELDS as Record<string, Check>)[name];
      if (!Object.hasOwn(FIELDS, name)) throw new Error(`Unknown model capabilities field (${source}) ${String(model)}.${name}`);
      if (!check!(field)) throw new Error(`Invalid model capabilities field (${source}) ${String(model)}.${name}`);
    }
    return structuredClone({ model, ...fields }) as ModelToolConfig;
  });
}

function mergeOverlay(table: ModelToolConfig[], overlay: readonly ModelToolConfig[]): ModelToolConfig[] {
  const key = (pattern: string) => pattern.trim().toLowerCase();
  const added: ModelToolConfig[] = [];
  for (const entry of overlay) {
    const index = table.findIndex(existing => key(existing.model) === key(entry.model));
    if (index >= 0) table[index] = { ...table[index]!, ...entry, model: table[index]!.model };
    else {
      const addedIndex = added.findIndex(existing => key(existing.model) === key(entry.model));
      if (addedIndex >= 0) added[addedIndex] = { ...added[addedIndex]!, ...entry, model: added[addedIndex]!.model };
      else added.push(entry);
    }
  }
  return [...added, ...table];
}

export interface ModelCapabilityData {
  /** Shipped table, with the entries of the user that apply to every provider. */
  table: ModelToolConfig[];
  /** Entries of the table that only the user file names. */
  added: ReadonlySet<ModelToolConfig>;
  /** Entries of the user file, in the order of the file. */
  user: UserModelSettings[];
}

/** Shipped table and user file. An invalid file is ignored as a whole, with its path and the field. */
export function loadModelSettings(env: NodeJS.ProcessEnv = process.env): ModelCapabilityData {
  const table = parseModelCapabilityEntries(bundled, 'data/model-capabilities.json');
  const path = modelSettingsPath(env);
  try {
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch (error) {
      if (isMissingConfigFile(path, error)) return { table, added: new Set(), user: [] };
      throw error;
    }
    const user = parseUserModelSettings(JSON.parse(content), 'user overlay');
    const general = user.filter(entry => !entry.provider).map(({ price: _price, provider: _provider, ...config }) => config);
    const shippedCount = table.length;
    const merged = mergeOverlay([...table], general);
    return { table: merged, added: new Set(merged.slice(0, merged.length - shippedCount)), user };
  } catch (error) {
    logger.warn(`Model capabilities overlay ignored: ${path} (${(error as Error).message})`);
    return { table, added: new Set(), user: [] };
  }
}

/** The bundled table, with the per-user overlay when it exists and is valid. */
export function loadModelCapabilityData(env: NodeJS.ProcessEnv = process.env): ModelToolConfig[] {
  return loadModelSettings(env).table;
}

let settings: ModelCapabilityData | undefined;

let settingsStamp = '';

/** Check for an atomic replacement or in-place edit without parsing on every lookup. */
export function refreshModelSettings(): boolean {
  const file = modelSettingsPath();
  let stamp = file;
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat) stamp += `:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch { stamp += ':unreadable'; }
  if (stamp === settingsStamp) return false;
  settingsStamp = stamp;
  settings = undefined;
  return true;
}

export function getModelSettings(): ModelCapabilityData {
  return settings ??= loadModelSettings();
}

/** Test seam: read the files again on next use. */
export function resetModelSettings(): void {
  settings = undefined;
}

/** What the user file says of this model at this provider; an entry naming the provider wins. */
export function findUserModelSettings(modelName: string, provider?: string): ModelFacts | undefined {
  const matching = getModelSettings().user.filter(entry => (!entry.provider || entry.provider === provider)
    && (matchModel(modelName, entry.model) || matchModel(bareModelName(modelName), entry.model)));
  if (matching.length === 0) return undefined;
  const ordered = [...matching.filter(entry => entry.provider), ...matching.filter(entry => !entry.provider)];
  const facts: ModelFacts = {};
  for (const { contextWindow, maxOutputTokens, supportsVision, supportsToolCalls, supportsReasoning, price } of ordered) {
    const found = { contextWindow, maxOutputTokens, supportsVision, supportsToolCalls, supportsReasoning, price };
    for (const [name, value] of Object.entries(found)) if (value !== undefined && !(name in facts)) Object.assign(facts, { [name]: value });
  }
  return facts;
}
