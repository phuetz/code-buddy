import { liveView } from './model-fallback-data.js';
import { getAnthropicFallbackModel as getAnthropicModel } from './model-fallbacks.js';
import type { ModelRouterConfig, TaskType } from '../utils/model-router.js';
import bundled from './data/model-prices.json' with { type: 'json' };

/** Versioned data only, in `data/model-prices.json`. USD per million uncached text tokens, standard API tier.
 * checkedAt is the date the quoted source was reviewed; legacy rows are unverified estimates.
 * Cache reads and a long-context tier have optional rates; writes, batch, region and subscriptions need separate accounting.
 * scope states when a verified base rate applies; unverified rows retain project estimates.
 */
export interface LongContextPricing {
  /** Applies to the whole request only when total prompt tokens exceed this threshold. */
  thresholdTokens: number;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
}

export interface ModelPriceRow {
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
  longContext?: LongContextPricing;
  source: string;
  checkedAt: string;
  verified: boolean;
  scope?: string;
}

interface TomlModelRow {
  fallbackRole?: 'default' | 'architect' | 'light';
  provider: string;
  model_id: string;
  max_context_tokens: number;
  description: string;
}
interface RouterModelRow {
  name: string;
  contextWindow: number;
  speed: 'fast' | 'medium' | 'slow';
  capabilities: TaskType[];
}
interface OptimizationModelRow {
  tier: 'mini' | 'standard' | 'reasoning' | 'vision';
  maxTokens: number;
  supportsVision: boolean;
  supportsToolUse: boolean;
  reasoning: 'basic' | 'standard' | 'extended';
}
interface ModelIdRules {
  exact: string[];
  prefixes: string[];
  contains?: string[];
}

export interface ModelPriceData {
  prices: Record<string, ModelPriceRow>;
  unknownPrice: { inputPerMillion: number; outputPerMillion: number };
  aliases: Record<string, string>;
  tomlDefaultActiveModel: string;
  tomlModels: Record<string, TomlModelRow>;
  routerModels: Record<string, RouterModelRow>;
  routerDefaults: ModelRouterConfig;
  optimizationModels: Record<string, OptimizationModelRow>;
  localNoCostModelIds: ModelIdRules;
}

type Check = (value: unknown) => boolean;
type Shape = Record<string, { check: Check; optional?: boolean }>;

const TASK_TYPES: Record<TaskType, true> = {
  search: true,
  planning: true,
  coding: true,
  review: true,
  debug: true,
  docs: true,
  chat: true,
  complex: true,
};
const isText: Check = (value) => typeof value === 'string' && value.trim() !== '';
const isBoolean: Check = (value) => typeof value === 'boolean';
const isPrice: Check = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isPositiveInteger: Check = (value) => Number.isSafeInteger(value) && (value as number) > 0;
const isDate: Check = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const oneOf =
  (...allowed: string[]): Check =>
  (value) =>
    typeof value === 'string' && allowed.includes(value);
const listOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const isTask = oneOf(...Object.keys(TASK_TYPES));

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkShape(value: unknown, shape: Shape, where: string): void {
  if (!isObject(value)) throw new Error(`Invalid model price data: ${where} must be an object`);
  for (const name of Object.keys(value)) {
    if (!Object.hasOwn(shape, name)) throw new Error(`Unknown model price data field: ${where}.${name}`);
  }
  for (const [name, { check, optional }] of Object.entries(shape)) {
    if (value[name] === undefined && optional) continue;
    if (!check(value[name])) throw new Error(`Invalid model price data field: ${where}.${name}`);
  }
}

function checkRecord(
  value: unknown,
  where: string,
  check: (row: unknown, key: string) => void
): void {
  if (!isObject(value)) throw new Error(`Invalid model price data: ${where} must be an object`);
  for (const [key, row] of Object.entries(value)) check(row, `${where}.${key}`);
}

const PRICE_ROW: Shape = {
  inputPerMillion: { check: isPrice },
  outputPerMillion: { check: isPrice },
  cachedInputPerMillion: { check: isPrice, optional: true },
  longContext: { check: isObject, optional: true },
  source: { check: isText },
  checkedAt: { check: isDate },
  verified: { check: isBoolean },
  scope: { check: isText, optional: true },
};
const LONG_CONTEXT_ROW: Shape = {
  thresholdTokens: { check: isPositiveInteger },
  inputPerMillion: { check: isPrice },
  outputPerMillion: { check: isPrice },
  cachedInputPerMillion: { check: isPrice, optional: true },
};
const TOML_ROW: Shape = {
  fallbackRole: { check: oneOf('default', 'architect', 'light'), optional: true },
  provider: { check: isText },
  model_id: { check: isText },
  max_context_tokens: { check: isPositiveInteger },
  description: { check: isText },
};
const ROUTER_ROW: Shape = {
  name: { check: isText },
  contextWindow: { check: isPositiveInteger },
  speed: { check: oneOf('fast', 'medium', 'slow') },
  capabilities: { check: listOf(isTask) },
};
const OPTIMIZATION_ROW: Shape = {
  tier: { check: oneOf('mini', 'standard', 'reasoning', 'vision') },
  maxTokens: { check: isPositiveInteger },
  supportsVision: { check: isBoolean },
  supportsToolUse: { check: isBoolean },
  reasoning: { check: oneOf('basic', 'standard', 'extended') },
};
const ID_RULES: Shape = {
  exact: { check: listOf(isText) },
  prefixes: { check: listOf(isText) },
  contains: { check: listOf(isText), optional: true },
};

/** Validate the bundled price file; `note` (provenance of the file) is dropped. Throws on the first invalid field. */
export function parseModelPriceData(value: unknown): ModelPriceData {
  const root: Shape = {
    note: { check: listOf(isText), optional: true },
    prices: { check: isObject },
    unknownPrice: { check: isObject },
    aliases: { check: isObject },
    tomlDefaultActiveModel: { check: isText },
    tomlModels: { check: isObject },
    routerModels: { check: isObject },
    routerDefaults: { check: isObject },
    optimizationModels: { check: isObject },
    localNoCostModelIds: { check: isObject },
  };
  checkShape(value, root, 'root');
  const data = value as Record<string, unknown>;
  checkRecord(data.prices, 'prices', (row, where) => {
    checkShape(row, PRICE_ROW, where);
    const price = row as Record<string, unknown>;
    if (price.longContext !== undefined) {
      checkShape(price.longContext, LONG_CONTEXT_ROW, `${where}.longContext`);
    }
  });
  checkShape(
    data.unknownPrice,
    { inputPerMillion: { check: isPrice }, outputPerMillion: { check: isPrice } },
    'unknownPrice'
  );
  checkRecord(data.aliases, 'aliases', (target, where) => {
    if (!isText(target)) throw new Error(`Invalid model price data field: ${where}`);
  });
  checkRecord(data.tomlModels, 'tomlModels', (row, where) => checkShape(row, TOML_ROW, where));
  checkRecord(data.routerModels, 'routerModels', (row, where) =>
    checkShape(row, ROUTER_ROW, where)
  );
  const taskModels: Shape = Object.fromEntries(
    Object.keys(TASK_TYPES).map((task) => [task, { check: isText }])
  );
  checkShape(
    data.routerDefaults,
    {
      defaultModel: { check: isText },
      taskModels: {
        check: (value) => (checkShape(value, taskModels, 'routerDefaults.taskModels'), true),
      },
      costThreshold: { check: isPrice, optional: true },
      autoSwitch: { check: isBoolean },
      preferSpeed: { check: isBoolean },
      fallbackChain: { check: listOf(isText), optional: true },
      enableFallback: { check: isBoolean },
    },
    'routerDefaults'
  );
  checkRecord(data.optimizationModels, 'optimizationModels', (row, where) =>
    checkShape(row, OPTIMIZATION_ROW, where)
  );
  checkShape(data.localNoCostModelIds, ID_RULES, 'localNoCostModelIds');
  const { note: _note, ...rest } = structuredClone(data);
  return rest as unknown as ModelPriceData;
}

const data = parseModelPriceData(bundled);

export const MODEL_PRICE_DATA: Record<string, ModelPriceRow> = data.prices;

export const UNKNOWN_MODEL_PRICE = data.unknownPrice;

function aliasTarget(name: string): string | undefined {
  if (name === 'sonnet') return getAnthropicModel();
  if (name === 'opus') return getAnthropicModel('architect');
  if (name === 'haiku') return getAnthropicModel('light');
  return data.aliases[name];
}

/** Role aliases follow the env at the moment of the read, not at import. */
export const MODEL_ALIASES: Record<string, string> = liveView(() => {
  const aliases: Record<string, string> = {};
  for (const name of Object.keys(data.aliases)) {
    const target = aliasTarget(name);
    if (target !== undefined) aliases[name] = target;
  }
  return aliases;
});

export const TOML_DEFAULT_ACTIVE_MODEL = data.tomlDefaultActiveModel;

function tomlRow(name: string): TomlModelRow | undefined {
  const row = data.tomlModels[name];
  if (!row) return undefined;
  if (!row.fallbackRole) return row;
  const { fallbackRole, ...rest } = row;
  return { ...rest, model_id: getAnthropicModel(fallbackRole) };
}

/** Rows with a fallback role recompute `model_id` from the env on each read. */
export const TOML_MODEL_DATA: Record<string, TomlModelRow> = liveView(() => {
  const rows: Record<string, TomlModelRow> = {};
  for (const name of Object.keys(data.tomlModels)) {
    const row = tomlRow(name);
    if (row) rows[name] = row;
  }
  return rows;
});

export const ROUTER_MODEL_DATA: Record<string, RouterModelRow> = data.routerModels;

export const ROUTER_DEFAULT_DATA: ModelRouterConfig = data.routerDefaults;

export const OPTIMIZATION_MODEL_DATA: Record<string, OptimizationModelRow> =
  data.optimizationModels;

export const LOCAL_NO_COST_MODEL_IDS = data.localNoCostModelIds;
