import { CATALOGUE_MAXIMUM } from './model-limits.js';
import { guardedModelFetch } from '../providers/address-key.js';
/**
 * Best-effort context discovery for inference runtimes.
 *
 * Local runtimes (Ollama, LM Studio, vLLM) expose what they actually serve;
 * hosted OpenAI-compatible gateways (OpenRouter, GMI Cloud, Together, vLLM
 * behind a domain…) publish a `context_length` in their `/v1/models`
 * catalogue. Both feed the same facts, keyed by address and model.
 *
 * Network I/O stays out of `getModelToolConfig()` itself: startup awaits this
 * probe once, then primes the synchronous model-config cache. Failed probes return
 * `null` and leave the next call free to retry.
 */

import { isLocalRuntimeURL, parseRuntimeURL as normalizeRuntimeURL } from '../utils/base-url.js';
export { isLocalRuntimeURL } from '../utils/base-url.js';
import { logger } from '../utils/logger.js';
import { findRuntimeProviderByBaseURL } from '../providers/provider-catalog.js';
import { factsOfCatalogue, readCatalogueBody } from '../providers/model-discovery.js';
import { findModelFacts, rememberContextWindow, rememberModelFacts } from './model-facts.js';
import { bareModelName } from './model-tools.js';
import { CLIENT_RUNTIME } from './client-runtime.js';

export type LocalRuntimeKind = 'ollama' | 'lmstudio' | 'vllm' | 'catalog';

export interface LocalRuntimeContextInfo {
  runtime: LocalRuntimeKind;
  /** Maximum encoded in model metadata, when the runtime exposes it. */
  advertisedContextWindow?: number;
  /** Lower load-time limit (KV cache / max_model_len), when observable. */
  servedContextWindow?: number;
  /** Safe value cached by Code Buddy: min(advertised, served) when both exist. */
  contextWindow: number;
}

export interface LocalRuntimeContextProbeOptions {
  model: string;
  baseURL?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  runtimeHint?: LocalRuntimeKind;
  refresh?: boolean;
}

const probeCache = new Map<string, Promise<LocalRuntimeContextInfo | null>>();

function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > CATALOGUE_MAXIMUM.contextWindow) return null;
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function sameModel(left: unknown, right: string): boolean {
  if (typeof left !== 'string') return false;
  const normalize = (value: string): string => value.trim().toLowerCase().replace(/:latest$/, '');
  return normalize(left) === normalize(right);
}

function minPositive(values: Array<number | null | undefined>): number | null {
  const usable = values.filter((value): value is number => value !== null && value !== undefined);
  return usable.length > 0 ? Math.min(...usable) : null;
}

function collectNumericFields(
  value: unknown,
  matches: (key: string) => boolean,
  output: number[] = [],
): number[] {
  if (Array.isArray(value)) {
    for (const entry of value) collectNumericFields(entry, matches, output);
    return output;
  }
  const record = asRecord(value);
  if (!record) return output;
  for (const [key, entry] of Object.entries(record)) {
    const parsed = positiveInteger(entry);
    if (parsed !== null && matches(key)) output.push(parsed);
    if (entry !== null && typeof entry === 'object') collectNumericFields(entry, matches, output);
  }
  return output;
}

function runtimeRoot(url: URL): string {
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/(?:api\/)?v\d+$/i, '');
  return `${url.origin}${path}`.replace(/\/+$/, '');
}

function endpoint(root: string, path: string): string {
  return `${root}${path.startsWith('/') ? path : `/${path}`}`;
}

function runtimeHintFromURL(url: URL): LocalRuntimeKind | null {
  const host = url.host.toLowerCase();
  const matchesEnv = (names: string[]): boolean => names.some((name) => {
    const configured = normalizeRuntimeURL(process.env[name]);
    return configured?.host.toLowerCase() === host;
  });
  if (url.port === '11434' || matchesEnv(['OLLAMA_HOST'])) return 'ollama';
  if (url.port === '1234' || matchesEnv([
    'LMSTUDIO_BASE_URL',
    'LM_STUDIO_BASE_URL',
    'CODEBUDDY_LMSTUDIO_BASE_URL',
  ])) return 'lmstudio';
  if (matchesEnv(['VLLM_BASE_URL'])) return 'vllm';
  return null;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  init?: RequestInit,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await guardedModelFetch(fetchImpl)(url, { ...init, signal: controller.signal });
    if (!response.ok) return null;
    return response.body ? await readCatalogueBody(response) : await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseNumCtx(parameters: unknown): number | null {
  if (typeof parameters !== 'string') return null;
  const match = parameters.match(/^\s*num_ctx\s+(\d+)\s*$/im);
  return match?.[1] ? positiveInteger(Number(match[1])) : null;
}

function ollamaAdvertisedContext(show: unknown): number | null {
  const modelInfo = asRecord(asRecord(show)?.model_info);
  if (!modelInfo) return null;
  // GGUF prefixes this field with `general.architecture` (qwen35, llama,
  // qwen35moe, ...). Searching the suffix handles future families without a
  // hard-coded architecture list.
  return minPositive(Object.entries(modelInfo)
    .filter(([key]) => key.endsWith('.context_length'))
    .map(([, value]) => positiveInteger(value)));
}

function ollamaLoadedContext(ps: unknown, model: string): number | null {
  const models = asRecord(ps)?.models;
  if (!Array.isArray(models)) return null;
  const loaded = models.find((entry) => {
    const record = asRecord(entry);
    return record && (sameModel(record.name, model) || sameModel(record.model, model));
  });
  const record = asRecord(loaded);
  return positiveInteger(record?.context_length) ?? positiveInteger(record?.num_ctx);
}

async function probeOllama(
  root: string,
  model: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<LocalRuntimeContextInfo | null> {
  const show = await fetchJson(fetchImpl, endpoint(root, '/api/show'), timeoutMs, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: model }),
  });
  const advertisedContextWindow = ollamaAdvertisedContext(show);
  if (advertisedContextWindow === null) return null;

  const ps = await fetchJson(fetchImpl, endpoint(root, '/api/ps'), timeoutMs);
  const showRecord = asRecord(show);
  const servedContextWindow = minPositive([
    parseNumCtx(showRecord?.parameters),
    ollamaLoadedContext(ps, model),
  ]);
  return {
    runtime: 'ollama',
    advertisedContextWindow,
    ...(servedContextWindow === null ? {} : { servedContextWindow }),
    contextWindow: Math.min(advertisedContextWindow, servedContextWindow ?? advertisedContextWindow),
  };
}

function responseModels(value: unknown): unknown[] {
  const record = asRecord(value);
  if (!record) return [];
  if (Array.isArray(record.data)) return record.data;
  if (Array.isArray(record.models)) return record.models;
  return [];
}

function containsTrueBoolean(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(containsTrueBoolean);
  const record = asRecord(value);
  return record !== null && Object.values(record).some(containsTrueBoolean);
}

function hasUsableCatalogCapabilities(value: unknown): boolean {
  const capabilities = asRecord(value);
  return capabilities !== null && Object.values(capabilities).some(containsTrueBoolean);
}

function findModelRecord(value: unknown, model: string): Record<string, unknown> | null {
  const candidates = responseModels(value).map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null);
  return candidates.find((entry) => sameModel(entry.id, model)
    || sameModel(entry.key, model)
    || sameModel(entry.model, model)
    || sameModel(entry.model_key, model)
    || sameModel(entry.modelKey, model)
    || (Array.isArray(entry.loaded_instances) && entry.loaded_instances.some((instance) =>
      sameModel(asRecord(instance)?.id, model)))) ?? null;
}

function advertisedContext(record: Record<string, unknown> | null): number | null {
  if (!record) return null;
  return minPositive([
    positiveInteger(record.max_context_length),
    positiveInteger(record.maxContextLength),
    positiveInteger(record.model_max_length),
  ]);
}

function servedContext(record: Record<string, unknown> | null): number | null {
  if (!record) return null;
  return minPositive(collectNumericFields(record, (key) =>
    key === 'context_length' || key === 'loaded_context_length'));
}

function bearerHeaders(apiKey: string | undefined): HeadersInit | undefined {
  const key = apiKey?.trim();
  if (!key || ['ollama', 'lmstudio', 'local'].includes(key.toLowerCase())) return undefined;
  return { authorization: `Bearer ${key}` };
}

async function probeLMStudio(
  root: string,
  model: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  apiKey: string | undefined,
): Promise<LocalRuntimeContextInfo | null> {
  const init = { headers: bearerHeaders(apiKey) };
  const [v1, v0] = await Promise.all([
    fetchJson(fetchImpl, endpoint(root, '/api/v1/models'), timeoutMs, init),
    fetchJson(fetchImpl, endpoint(root, '/api/v0/models'), timeoutMs, init),
  ]);
  const record = findModelRecord(v1, model) ?? findModelRecord(v0, model);
  const advertisedContextWindow = advertisedContext(record);
  const servedContextWindow = servedContext(record);
  const contextWindow = minPositive([advertisedContextWindow, servedContextWindow]);
  if (contextWindow === null) return null;
  return {
    runtime: 'lmstudio',
    ...(advertisedContextWindow === null ? {} : { advertisedContextWindow }),
    ...(servedContextWindow === null ? {} : { servedContextWindow }),
    contextWindow,
  };
}

async function probeVllm(
  root: string,
  model: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  apiKey: string | undefined,
): Promise<LocalRuntimeContextInfo | null> {
  const init = { headers: bearerHeaders(apiKey) };
  const [models, serverInfo] = await Promise.all([
    fetchJson(fetchImpl, endpoint(root, '/v1/models'), timeoutMs, init),
    fetchJson(fetchImpl, endpoint(root, '/server_info?config_format=json'), timeoutMs),
  ]);
  const record = findModelRecord(models, model);
  if (!record) return null;
  const modelRecordLimit = minPositive([
    advertisedContext(record),
    servedContext(record),
    ...collectNumericFields(record, (key) => key === 'max_model_len'),
  ]);
  const serverLimit = minPositive(collectNumericFields(serverInfo, (key) => key === 'max_model_len'));
  const contextWindow = minPositive([modelRecordLimit, serverLimit]);
  if (contextWindow === null) return null;
  return {
    runtime: 'vllm',
    servedContextWindow: contextWindow,
    contextWindow,
  };
}

/**
 * Where a gateway's catalogue lives. The OpenAI convention is `<baseURL>/models`
 * with a base that already ends in `/v1` (`https://openrouter.ai/api/v1`,
 * `https://api.gmi-serving.com/v1`); a bare origin gets `/v1/models`.
 */
function catalogCandidates(url: URL, root: string): string[] {
  const base = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  const candidates = [`${base}/models`, endpoint(root, '/v1/models')];
  return [...new Set(candidates)];
}

/** `/v1/models` entry for this model, tolerant to a gateway prefix or routing tag on either side. */
function findCatalogRecord(value: unknown, model: string): Record<string, unknown> | null {
  const exact = findModelRecord(value, model);
  if (exact) return exact;
  const bare = bareModelName(model).toLowerCase();
  const candidates = responseModels(value).map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null);
  return candidates.find((entry) => {
    const id = typeof entry.id === 'string' ? entry.id : typeof entry.name === 'string' ? entry.name : null;
    return id !== null && bareModelName(id).toLowerCase() === bare;
  }) ?? null;
}

/** Context keys published by hosted catalogues (OpenRouter, GMI, Together, Fireworks, Groq, vLLM). */
const CATALOG_CONTEXT_KEYS = new Set([
  'context_length',
  'context_window',
  'max_context_length',
  'max_model_len',
  'max_input_tokens',
]);

/**
 * Hosted OpenAI-compatible catalogue. One GET, read-only, bounded. OpenRouter
 * nests the serving provider's smaller limit under `top_provider`; the
 * recursive collection takes the minimum so the value cached is what will be
 * accepted, not the model card's theoretical maximum. A catalogue that lists
 * the model without any length or usable capability (NVIDIA Build, or a
 * provider placeholder) yields `null`, and the family table in model-tools.ts
 * stays in charge.
 */
async function probeCatalog(
  catalogURLs: string[],
  model: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  apiKey: string | undefined,
): Promise<LocalRuntimeContextInfo | null> {
  const init: RequestInit = {
    headers: {
      ...(bearerHeaders(apiKey) as Record<string, string> | undefined),
      // Some gateways sit behind Cloudflare rules that reject a bare client UA.
      'user-agent': 'Mozilla/5.0 (compatible; CodeBuddy context discovery)',
    },
  };
  let record: Record<string, unknown> | null = null;
  for (const url of catalogURLs) {
    const document = await fetchJson(fetchImpl, url, timeoutMs, init);
    const facts = factsOfCatalogue(document);
    if (facts.length > 0) {
      const baseURL = url.replace(/\/models$/, '');
      rememberModelFacts(findRuntimeProviderByBaseURL(baseURL)?.id ?? 'custom', baseURL, facts);
    }
    record = findCatalogRecord(document, model);
    if (record) break;
  }
  if (!record) return null;
  if (!hasUsableCatalogCapabilities(record.capabilities)) {
    logger.debug('Ignoring hosted catalogue entry without usable capabilities', {
      model,
      reason: 'capabilities missing or all false',
    });
    return null;
  }
  const contextWindow = minPositive(collectNumericFields(record, (key) => CATALOG_CONTEXT_KEYS.has(key)));
  if (contextWindow === null) return null;
  return { runtime: 'catalog', advertisedContextWindow: contextWindow, contextWindow };
}

/** Probe metadata without mutating the synchronous model-config cache. */
export async function probeLocalRuntimeContext(
  options: LocalRuntimeContextProbeOptions,
): Promise<LocalRuntimeContextInfo | null> {
  const url = normalizeRuntimeURL(options.baseURL);
  if (!url || !options.model.trim() || !['http:', 'https:'].includes(url.protocol)) return null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  const timeoutMs = options.timeoutMs ?? CLIENT_RUNTIME.defaults.runtimeContextTimeoutMs;
  const root = runtimeRoot(url);

  // A hosted gateway only gets the read-only catalogue GET — never the
  // Ollama/LM Studio/vLLM endpoints, which do not exist there.
  if (!isLocalRuntimeURL(options.baseURL)) {
    return probeCatalog(catalogCandidates(url, root), options.model, fetchImpl, timeoutMs, options.apiKey);
  }
  const hint = options.runtimeHint ?? runtimeHintFromURL(url);

  if (hint === 'ollama') return probeOllama(root, options.model, fetchImpl, timeoutMs);
  if (hint === 'lmstudio') {
    return probeLMStudio(root, options.model, fetchImpl, timeoutMs, options.apiKey);
  }
  if (hint === 'vllm') return probeVllm(root, options.model, fetchImpl, timeoutMs, options.apiKey);

  // Unknown local OpenAI-compatible endpoint: probes run concurrently so a
  // powered-off or unfamiliar runtime costs at most one bounded timeout.
  const results = await Promise.all([
    probeOllama(root, options.model, fetchImpl, timeoutMs),
    probeLMStudio(root, options.model, fetchImpl, timeoutMs, options.apiKey),
    probeVllm(root, options.model, fetchImpl, timeoutMs, options.apiKey),
    probeCatalog(catalogCandidates(url, root), options.model, fetchImpl, timeoutMs, options.apiKey),
  ]);
  return results.find((result) => result !== null) ?? null;
}

/** Vendors whose catalogue has its own address, authentication or format. */
const DESCRIBED_BY_VENDOR = new Set(['chatgpt', 'anthropic', 'gemini']);

/**
 * What the vendor announces for this model, from its cache (60 minutes) or from one
 * read of its own catalogue, with its own login. `null` when it says nothing.
 */
async function readVendorFacts(options: LocalRuntimeContextProbeOptions): Promise<LocalRuntimeContextInfo | null> {
  const provider = findRuntimeProviderByBaseURL(options.baseURL)?.id;
  if (!provider || !DESCRIBED_BY_VENDOR.has(provider) || !options.baseURL) return null;
  const { refreshModels } = await import('./model-discovery-cache.js');
  await refreshModels({
    provider,
    baseURL: options.baseURL,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    timeoutMs: options.timeoutMs ?? CLIENT_RUNTIME.defaults.runtimeContextTimeoutMs,
  });
  const contextWindow = findModelFacts(options.model, options.baseURL)?.facts.contextWindow;
  return contextWindow ? { runtime: 'catalog', advertisedContextWindow: contextWindow, contextWindow } : null;
}

/** Probe once per runtime/model and prime `getModelToolConfig()` on success. */
export async function primeLocalRuntimeModelConfig(
  options: LocalRuntimeContextProbeOptions,
): Promise<LocalRuntimeContextInfo | null> {
  const url = normalizeRuntimeURL(options.baseURL);
  if (!url || !options.model.trim()) return null;
  const cacheKey = `${url.origin}${url.pathname}|${options.model.trim().toLowerCase()}`;
  let pending = options.refresh ? undefined : probeCache.get(cacheKey);
  if (!pending) {
    const vendor = findRuntimeProviderByBaseURL(options.baseURL)?.id;
    pending = vendor && DESCRIBED_BY_VENDOR.has(vendor) && !options.fetchImpl
      ? readVendorFacts(options)
      : probeLocalRuntimeContext(options);
    probeCache.set(cacheKey, pending);
  }
  const info = await pending;
  if (probeCache.get(cacheKey) !== pending) return info;
  if (info) {
    const baseURL = options.baseURL!;
    if (info.runtime !== 'catalog' || !findModelFacts(options.model, baseURL)?.facts.contextWindow) {
      rememberContextWindow(info.runtime, baseURL, options.model, info.contextWindow);
    }
    logger.debug('Runtime context detected', {
      model: options.model,
      runtime: info.runtime,
      advertised: info.advertisedContextWindow,
      served: info.servedContextWindow,
      effective: info.contextWindow,
    });
  } else if (probeCache.get(cacheKey) === pending) {
    probeCache.delete(cacheKey);
  }
  return info;
}

/** Test seam: a new startup may probe the same runtime/model again. */
export function resetLocalRuntimeContextProbeCache(): void {
  probeCache.clear();
}
