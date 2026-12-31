import { modelFetch } from '../providers/model-egress.js';
import { isModelIdentifier, MAX_CATALOGUE_MODELS, readCatalogueBody } from '../providers/catalogue-reader.js';
/**
 * Public catalogue of models (https://models.dev, MIT licence, Copyright (c) 2025
 * models.dev): limits, abilities and prices, used when a provider says nothing.
 *
 * Shipped snapshot, then the copy refreshed on disk. The refresh is asked by the
 * model menus and by `buddy models refresh`; it sends neither a key nor anything
 * about the user, and never runs in local-only mode or with
 * `CODEBUDDY_MODEL_CATALOG=off`.
 */
import { isLocalOnly } from '../providers/address-key.js';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { invalidateModelFacts, cleanModelFacts, type ModelFacts } from './model-facts.js';
import shipped from './data/public-model-catalog.json' with { type: 'json' };

export const PUBLIC_CATALOG_URL = 'https://models.dev/api.json';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 32 * 1024 * 1024;

/** Our provider id → the id of the catalogue, when they differ. Subscriptions are absent on purpose. */
const CATALOG_IDS: Record<string, string> = {
  grok: 'xai', gemini: 'google', together: 'togetherai', fireworks: 'fireworks-ai', novita: 'novita-ai',
};
const PROVIDERS = [
  'openai', 'anthropic', 'google', 'xai', 'mistral', 'deepseek', 'groq', 'cerebras', 'cohere', 'togetherai',
  'fireworks-ai', 'openrouter', 'nvidia', 'novita-ai', 'zai', 'moonshotai', 'minimax', 'alibaba', 'huggingface',
] as const;

/** context, output, flags (v vision, t tools, r reasoning, a adaptive, m mid-system, A/M explicit refusal), price in, price out, cached price. */
type Row = [number, number, string, number?, number?, number?];

export interface PublicModelCatalog {
  source: string;
  license: string;
  fetchedAt: string;
  providers: Record<string, Record<string, Row>>;
}

/** Keep the text models of our providers, one short row each. Throws on an unusable document. */
export function compactPublicCatalog(value: unknown, fetchedAt: string): PublicModelCatalog {
  const document = value as Record<string, { models?: Record<string, Record<string, unknown>> } | undefined>;
  const providers: PublicModelCatalog['providers'] = {};
  for (const id of PROVIDERS) {
    const rows: Array<[string, Row]> = [];
    for (const [name, model] of Object.entries(document?.[id]?.models ?? {})) {
      if (rows.length >= MAX_CATALOGUE_MODELS) break;
      if (!isModelIdentifier(name) || !model || typeof model !== 'object') continue;
      const limit = model.limit as { context?: unknown; output?: unknown } | undefined;
      const modalities = model.modalities as { input?: unknown; output?: unknown } | undefined;
      const cost = model.cost as { input?: unknown; output?: unknown; cache_read?: unknown } | undefined;
      const facts = cleanModelFacts({
        contextWindow: limit?.context,
        maxOutputTokens: limit?.output,
        price: { inputPerMillion: cost?.input, outputPerMillion: cost?.output, cachedInputPerMillion: cost?.cache_read },
      });
      if (!facts?.contextWindow || !facts.maxOutputTokens) continue;
      if (Array.isArray(modalities?.output) && !modalities.output.includes('text')) continue;
      const native = (value: unknown, flag: string) => typeof value === 'boolean' ? (value ? flag : flag.toUpperCase()) : '';
      const flags = `${Array.isArray(modalities?.input) && modalities.input.includes('image') ? 'v' : ''}${model.tool_call === true ? 't' : ''}${model.reasoning === true ? 'r' : ''}`
        + native(model.adaptive_thinking, 'a') + native(model.mid_conversation_system, 'm');
      const row: Row = [facts.contextWindow, facts.maxOutputTokens, flags];
      if (facts.price) {
        row.push(facts.price.inputPerMillion, facts.price.outputPerMillion);
        if (facts.price.cachedInputPerMillion !== undefined) row.push(facts.price.cachedInputPerMillion);
      }
      rows.push([name, row]);
    }
    if (rows.length > 0) providers[id] = Object.fromEntries(rows.sort(([a], [b]) => a.localeCompare(b)));
  }
  if (Object.keys(providers).length === 0) throw new Error('Public model catalogue without any known provider');
  return { source: 'https://models.dev', license: 'MIT, Copyright (c) 2025 models.dev', fetchedAt, providers };
}

function toFacts(row: Row): ModelFacts | undefined {
  if (!Array.isArray(row) || typeof row[2] !== 'string') return undefined;
  const [contextWindow, maxOutputTokens, flags, input, output, cached] = row;
  return cleanModelFacts({
    contextWindow,
    maxOutputTokens,
    supportsVision: flags.includes('v'),
    supportsToolCalls: flags.includes('t'),
    supportsReasoning: flags.includes('r'),
    adaptiveThinking: /a/i.test(flags) ? flags.includes('a') : undefined,
    midConversationSystem: /m/i.test(flags) ? flags.includes('m') : undefined,
    ...(input !== undefined && output !== undefined ? {
      price: { inputPerMillion: input, outputPerMillion: output, ...(cached !== undefined ? { cachedInputPerMillion: cached } : {}) },
    } : {}),
  });
}

function catalogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir(), '.codebuddy', 'models-catalog.json');
}

let current: { path: string; stamp: number; catalog: PublicModelCatalog } | undefined;

function catalog(): PublicModelCatalog {
  const path = catalogPath();
  let stamp = 0;
  try {
    const stat = statSync(path);
    if (stat.size <= MAX_BYTES) stamp = stat.mtimeMs;
  } catch { /* no refreshed copy: the shipped one */ }
  if (current?.path === path && current.stamp === stamp) return current.catalog;
  let found = shipped as unknown as PublicModelCatalog;
  if (stamp > 0) {
    try {
      const copy = JSON.parse(readFileSync(path, 'utf8')) as PublicModelCatalog;
      if (copy.providers && Date.parse(copy.fetchedAt) > Date.parse(found.fetchedAt)) found = copy;
    } catch (error) {
      logger.debug('Refreshed model catalogue ignored', { error: String(error) });
    }
  }
  current = { path, stamp, catalog: found };
  return found;
}

function rowsOf(provider: string): Record<string, Row> {
  const rows = catalog().providers[CATALOG_IDS[provider] ?? provider];
  if (!rows || typeof rows !== 'object') return {};
  return rows;
}

export function findPublicModel(provider: string, model: string): ModelFacts | undefined {
  const rows = rowsOf(provider);
  const row = rows[model] ?? rows[model.trim().toLowerCase()];
  return Array.isArray(row) ? toFacts(row) : undefined;
}

export function listPublicModels(provider: string): Array<{ id: string; facts: ModelFacts }> {
  return Object.entries(rowsOf(provider)).slice(0, MAX_CATALOGUE_MODELS).flatMap(([id, row]) => {
    const facts = isModelIdentifier(id) && toFacts(row);
    return facts ? [{ id, facts }] : [];
  });
}

export function publicCatalogDate(): string {
  return catalog().fetchedAt;
}

export function isPublicCatalogRefreshAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_MODEL_CATALOG?.trim().toLowerCase() !== 'off' && !isLocalOnly(env) && !isLocalOnly();
}

/** Refresh the copy on disk at most once a day. Failures keep the known catalogue. */
export async function refreshPublicCatalog(options: { force?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<'refreshed' | 'fresh' | 'off' | 'failed'> {
  const env = options.env ?? process.env;
  if (!isPublicCatalogRefreshAllowed(env)) return 'off';
  if (!options.force && Date.now() - Date.parse(publicCatalogDate()) < REFRESH_MS) return 'fresh';
  try {
    const response = await modelFetch(env.CODEBUDDY_MODEL_CATALOG_URL?.trim() || PUBLIC_CATALOG_URL, {
      headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const document = await readCatalogueBody(response, MAX_BYTES);
    writeJsonAtomicSync(catalogPath(env), compactPublicCatalog(document, new Date().toISOString()), { mode: 0o600 });
    current = undefined;
    invalidateModelFacts();
    return 'refreshed';
  } catch (error) {
    logger.debug('Public model catalogue not refreshed', { error: error instanceof Error ? error.message : String(error) });
    return 'failed';
  }
}
