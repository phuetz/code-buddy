/** Snapshot → disk → explicit network refresh. Consumers never perform network I/O. */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { isModelIdentifier, normalizeDiscoveryURL, type ModelDiscoveryTarget } from '../providers/model-discovery.js';
import { getModelRegistry } from './model-registry.js';
import { findModelToolConfig } from './model-tools.js';
import { logger } from '../utils/logger.js';

export const MODELS_CACHE_TTL_MS = 60 * 60 * 1000;
const staleWarnings = new Map<string, string>();
export interface DiscoveredModel {
  id: string;
  chat?: boolean;
  capabilities?: string[];
  vision?: boolean;
  reasoning?: boolean;
  tools?: boolean;
  fast?: boolean;
}
export interface ModelsCache {
  version: 1;
  provider: string;
  baseURL: string;
  updatedAt: string;
  ttlMs: number;
  models: DiscoveredModel[];
}
export interface ModelsRefreshResult extends ModelsCache {
  source: 'network' | 'cache' | 'stale-cache' | 'snapshot';
  warning?: string;
}

export function canonicalModelProvider(provider: string): string {
  return ({ xai: 'grok', google: 'gemini', claude: 'anthropic', 'lm-studio': 'lmstudio', 'chatgpt-oauth': 'chatgpt' } as Record<string, string>)[provider] ?? provider;
}

export function modelsCachePath(provider: string, baseURL: string, env: NodeJS.ProcessEnv = process.env): string {
  const identity = `${canonicalModelProvider(provider)}\n${normalizeDiscoveryURL(baseURL)}`;
  const key = createHash('sha256').update(identity).digest('hex');
  return join(env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir(), '.codebuddy', 'models-cache', `${key}.json`);
}

export function readModelsCache(provider: string, baseURL: string, env: NodeJS.ProcessEnv = process.env, options: {
  warn?: (message: string) => void;
  warnStale?: boolean;
  now?: number;
} = {}): ModelsCache | null {
  try {
    const path = modelsCachePath(provider, baseURL, env);
    if (statSync(path).size > 4 * 1024 * 1024) return null;
    const data = JSON.parse(readFileSync(path, 'utf8')) as ModelsCache;
    if (data.version !== 1 || data.provider !== canonicalModelProvider(provider)
      || data.baseURL !== normalizeDiscoveryURL(baseURL) || data.ttlMs !== MODELS_CACHE_TTL_MS
      || !Number.isFinite(Date.parse(data.updatedAt)) || !Array.isArray(data.models)
      || !data.models.every(m => m && isModelIdentifier(m.id)
        && (m.capabilities === undefined || (Array.isArray(m.capabilities) && m.capabilities.length <= 64 && m.capabilities.every(isModelIdentifier)))
        && [m.chat, m.vision, m.reasoning, m.tools, m.fast].every(v => v === undefined || typeof v === 'boolean'))) return null;
    if (options.warnStale !== false) {
      const age = (options.now ?? Date.now()) - Date.parse(data.updatedAt);
      if (age < 0 || age >= data.ttlMs) {
        if (staleWarnings.get(path) !== data.updatedAt) {
          staleWarnings.set(path, data.updatedAt);
          if (staleWarnings.size > 128) staleWarnings.delete(staleWarnings.keys().next().value!);
          (options.warn ?? (message => logger.warn(message)))(`Cache modèles périmé (${data.provider}, ${data.updatedAt}) ; choix conservés sans réseau. Lancez buddy models refresh ${data.provider}.`);
        }
      } else staleWarnings.delete(path);
    }
    return data;
  } catch {
    return null;
  }
}

export function snapshotModels(provider: string): DiscoveredModel[] {
  const canonical = canonicalModelProvider(provider);
  // A shipped snapshot describes metadata, not which local tags are installed.
  if (['ollama', 'lmstudio', 'vllm', 'custom'].includes(canonical)) return [];
  const family = ({ grok: 'xai', gemini: 'google', chatgpt: 'openai' } as Record<string, string>)[canonical] ?? canonical;
  return getModelRegistry().listModels({ provider: family }).map(id => describeDiscoveredModel(id));
}

// Task families, not a catalogue of particular model versions. Explicit choices remain allowed.
const NON_CONVERSATIONAL = /(?:^|[/:._-])(?:embed(?:ding|dings)?|rerank(?:er)?|re-rank|whisper|tts|moderation|dall-e|gpt-image|image|stable-diffusion|flux|sora)(?:$|[/:._-])/i;

export function isConversationalModel(model: DiscoveredModel): boolean {
  if (model.capabilities !== undefined) {
    return model.capabilities.includes('completion') || model.capabilities.includes('chat');
  }
  return model.chat !== false && !NON_CONVERSATIONAL.test(model.id);
}

export function describeDiscoveredModel(id: string, capabilities?: string[]): DiscoveredModel {
  const cfg = findModelToolConfig(id);
  const chat = capabilities
    ? capabilities.includes('completion') || capabilities.includes('chat')
    : NON_CONVERSATIONAL.test(id) ? false : cfg?.supportsToolCalls === true ? true : undefined;
  return {
    id,
    ...(capabilities ? { capabilities: [...capabilities] } : {}),
    ...(chat !== undefined ? { chat } : {}),
    ...(capabilities ? { vision: capabilities.includes('vision'), tools: capabilities.includes('tools'), reasoning: capabilities.includes('thinking') }
      : {
        ...(cfg?.supportsVision !== undefined ? { vision: cfg.supportsVision } : {}),
        ...(cfg?.supportsToolCalls !== undefined ? { tools: cfg.supportsToolCalls } : {}),
        ...(cfg?.supportsReasoning !== undefined ? { reasoning: cfg.supportsReasoning } : {}),
      }),
    ...(cfg?.strengths ? { fast: cfg.strengths.includes('fast') || cfg.strengths.includes('cheap') } : {}),
  };
}

export async function refreshModels(options: ModelDiscoveryTarget & {
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  now?: number;
}): Promise<ModelsRefreshResult> {
  const env = options.env ?? process.env;
  const provider = canonicalModelProvider(options.provider);
  const baseURL = normalizeDiscoveryURL(options.baseURL);
  const now = options.now ?? Date.now();
  const cached = readModelsCache(provider, baseURL, env, { warnStale: false });
  const baseline: ModelsCache = cached ?? {
    version: 1, provider, baseURL, updatedAt: new Date(0).toISOString(),
    ttlMs: MODELS_CACHE_TTL_MS, models: snapshotModels(provider),
  };
  const age = cached ? now - Date.parse(cached.updatedAt) : Infinity;
  if (!options.force && cached && age >= 0 && age < MODELS_CACHE_TTL_MS) return { ...cached, source: 'cache' };
  try {
    // Same inventory service as `buddy provider models`. Lazy to keep role reads lightweight.
    const { buildModelInventory } = await import('../fleet/model-inventory.js');
    const inventory = await buildModelInventory({ discoveryTarget: { ...options, provider, baseURL } });
    const fresh: ModelsCache = {
      version: 1, provider, baseURL, updatedAt: new Date(now).toISOString(), ttlMs: MODELS_CACHE_TTL_MS,
      models: inventory.entries.map(entry => describeDiscoveredModel(entry.model, entry.capabilities)),
    };
    try {
      writeJsonAtomicSync(modelsCachePath(provider, baseURL, env), fresh, { mode: 0o600 });
    } catch {
      return { ...fresh, source: 'network', warning: 'Catalogue découvert, cache non écrit.' };
    }
    return { ...fresh, source: 'network' };
  } catch {
    return { ...baseline, source: cached ? 'stale-cache' : 'snapshot', warning: 'Découverte indisponible ; catalogue conservé.' };
  }
}
