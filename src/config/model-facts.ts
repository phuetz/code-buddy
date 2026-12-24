import { CATALOGUE_MAXIMUM } from './model-limits.js';
/**
 * What providers announce about their models, by address AND model: the same name
 * can have another limit behind a subscription and behind the paid API.
 *
 * The facts come from the catalogue each provider serves (see
 * `src/providers/model-discovery.ts`). They are kept in the discovery cache
 * (`<home>/.codebuddy/models-cache/`), never in the file of the user, and read
 * back without any network.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isSameDestination } from '../utils/base-url.js';
import { getSessionLlmRoute } from '../providers/session-llm-route.js';

export interface ModelPriceFacts {
  /** USD per million tokens. */
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
}

export interface ModelFacts {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsToolCalls?: boolean;
  supportsReasoning?: boolean;
  adaptiveThinking?: boolean;
  midConversationSystem?: boolean;
  price?: ModelPriceFacts;
}

interface AddressFacts {
  provider: string;
  baseURL: string;
  models: Map<string, ModelFacts>;
  measured?: Map<string, number>;
}

const MAX_CACHE_FILES = 64;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;

let addresses: AddressFacts[] | undefined;
let loadedHome = '';
let revision = 0;

const keyOf = (model: string): string => model.trim().toLowerCase().replace(/:latest$/, '');

/** Changes each time facts change: memos built on them must be dropped. */
export function modelFactsRevision(): number {
  return revision;
}

export function invalidateModelFacts(): void {
  revision += 1;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isRate = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Keep the valid fields only; `undefined` when nothing usable remains. */
export function cleanModelFacts(value: unknown): ModelFacts | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const facts: ModelFacts = {};
  if (isCount(raw.contextWindow) && raw.contextWindow >= 1024 && raw.contextWindow <= CATALOGUE_MAXIMUM.contextWindow) facts.contextWindow = raw.contextWindow;
  if (isCount(raw.maxOutputTokens) && raw.maxOutputTokens >= 64 && raw.maxOutputTokens <= CATALOGUE_MAXIMUM.maxOutputTokens
    && raw.maxOutputTokens <= (facts.contextWindow ?? Infinity)) facts.maxOutputTokens = raw.maxOutputTokens;
  for (const flag of ['supportsVision', 'supportsToolCalls', 'supportsReasoning', 'adaptiveThinking', 'midConversationSystem'] as const) {
    if (typeof raw[flag] === 'boolean') facts[flag] = raw[flag];
  }
  const price = raw.price as Partial<ModelPriceFacts> | undefined;
  if (price && isRate(price.inputPerMillion) && isRate(price.outputPerMillion)) {
    facts.price = {
      inputPerMillion: price.inputPerMillion,
      outputPerMillion: price.outputPerMillion,
      ...(isRate(price.cachedInputPerMillion) ? { cachedInputPerMillion: price.cachedInputPerMillion } : {}),
    };
  }
  return Object.keys(facts).length > 0 ? facts : undefined;
}

export function modelsCacheDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir(), '.codebuddy', 'models-cache');
}

function loadFromDisk(directory: string): AddressFacts[] {
  let files: string[];
  try {
    files = readdirSync(directory).filter(name => name.endsWith('.json')).slice(0, MAX_CACHE_FILES);
  } catch {
    return [];
  }
  return files.flatMap(name => {
    try {
      const path = join(directory, name);
      if (statSync(path).size > MAX_CACHE_BYTES) return [];
      const data = JSON.parse(readFileSync(path, 'utf8')) as { provider?: unknown; baseURL?: unknown; models?: unknown };
      if (typeof data.provider !== 'string' || typeof data.baseURL !== 'string' || !Array.isArray(data.models)) return [];
      return [toAddress(data.provider, data.baseURL, data.models as Array<{ id: string; facts?: unknown }>)];
    } catch {
      return [];
    }
  });
}

function toAddress(provider: string, baseURL: string, models: ReadonlyArray<{ id: string; facts?: unknown }>): AddressFacts {
  const facts = new Map<string, ModelFacts>();
  for (const model of models) {
    if (typeof model?.id !== 'string') continue;
    const clean = cleanModelFacts(model.facts);
    if (clean) facts.set(keyOf(model.id), clean);
  }
  return { provider, baseURL, models: facts };
}

function known(): AddressFacts[] {
  const directory = modelsCacheDirectory();
  if (!addresses || loadedHome !== directory) {
    addresses = loadFromDisk(directory);
    loadedHome = directory;
    revision += 1;
  }
  return addresses;
}

/** Record what a provider has just announced (the disk cache is written by the caller). */
export function rememberModelFacts(
  provider: string,
  baseURL: string,
  models: ReadonlyArray<{ id: string; facts?: ModelFacts }>,
): void {
  const next = toAddress(provider, baseURL, models);
  // A local tag listing carries no limits. Keep measurements from /show and /ps.
  const previous = known().find(entry => isSameDestination(entry.baseURL, baseURL));
  if (previous && provider === 'ollama') {
    for (const [id, facts] of previous.models) if (!next.models.has(id)) next.models.set(id, facts);
  }
  // Loaded limits belong to this runtime, even when discovery names it "custom".
  if (previous?.measured) {
    next.measured = previous.measured;
    for (const [id, contextWindow] of next.measured) {
      next.models.set(id, { ...next.models.get(id), contextWindow });
    }
  }
  addresses = [...known().filter(address => address !== previous), next];
  revision += 1;
}

/** A single probe must not replace the rest of the catalogue. */
export function rememberContextWindow(provider: string, baseURL: string, model: string, contextWindow: number): void {
  if (!model.trim() || !cleanModelFacts({ contextWindow })) return;
  const entries = known();
  let entry = entries.find(item => item.baseURL === baseURL || isSameDestination(item.baseURL, baseURL));
  if (!entry) {
    entry = toAddress(provider, baseURL, []);
    entries.push(entry);
  }
  const key = keyOf(model);
  if (['ollama', 'lmstudio', 'vllm'].includes(provider)) {
    (entry.measured ??= new Map()).set(key, contextWindow);
  }
  entry.models.set(key, { ...entry.models.get(key), contextWindow });
  invalidateModelFacts();
}

export interface FoundModelFacts {
  provider: string;
  baseURL: string;
  facts: ModelFacts;
}

/**
 * Facts of this model at `baseURL`, by default the address of the session. The
 * limits announced by another provider for the same name never apply. Without a
 * session, the smallest window known is used.
 */
export function findModelFacts(model: string, baseURL = getSessionLlmRoute()?.baseURL): FoundModelFacts | undefined {
  const key = keyOf(model);
  const found = known().flatMap(address => {
    const facts = address.models.get(key);
    return facts ? [{ provider: address.provider, baseURL: address.baseURL, facts }] : [];
  });
  if (baseURL) return found.find(entry => isSameDestination(entry.baseURL, baseURL));
  return found.sort((a, b) => (a.facts.contextWindow ?? Infinity) - (b.facts.contextWindow ?? Infinity))[0];
}

/** Models with facts at an address, to find a relative of a new one. */
export function listModelFacts(baseURL = getSessionLlmRoute()?.baseURL): Array<{ id: string; facts: ModelFacts }> {
  const address = baseURL ? known().find(entry => isSameDestination(entry.baseURL, baseURL)) : undefined;
  return address ? [...address.models].map(([id, facts]) => ({ id, facts })) : [];
}

/** Test seam. */
export function resetModelFacts(): void {
  addresses = undefined;
  revision += 1;
}
