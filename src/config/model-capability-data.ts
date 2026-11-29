/**
 * Per-model capability table: `data/model-capabilities.json` plus an optional
 * per-user overlay at `<CODEBUDDY_HOME|HOME>/.codebuddy/models/model-capabilities.json`.
 *
 * Entries keep their order: the first matching pattern wins (see `model-tools.ts`).
 * The overlay is a list of entries. An entry whose `model` pattern already exists
 * is merged field by field in place; any other entry is placed before the table,
 * so it takes precedence. `note` (provenance: sources, dates) is accepted and
 * dropped.
 *
 * An invalid overlay is ignored as a whole with one warning: this table is read
 * by most of the CLI, including `buddy doctor`, so a typo in a user file must not
 * stop it. The bundled table is validated strictly (a broken file is a bug).
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';
import bundled from './data/model-capabilities.json' with { type: 'json' };
import type { ModelToolConfig, ReasoningEffort } from './model-tools.js';
import type { ModelStrength } from './model-strengths.js';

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

/** The bundled table, with the per-user overlay when it exists and is valid. */
export function loadModelCapabilityData(env: NodeJS.ProcessEnv = process.env): ModelToolConfig[] {
  const table = parseModelCapabilityEntries(bundled, 'data/model-capabilities.json');
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const path = join(home, '.codebuddy', 'models', 'model-capabilities.json');
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return table;
    logger.warn(`Model capabilities overlay ignored: ${path} (${(error as Error).message})`);
    return table;
  }
  try {
    return mergeOverlay(table, parseModelCapabilityEntries(JSON.parse(content), 'user overlay'));
  } catch (error) {
    logger.warn(`Model capabilities overlay ignored: ${path} (${(error as Error).message})`);
    return table;
  }
}
