import { t } from '../i18n/index.js';
import { isModelIdentifier } from './model-discovery.js';
import { guardedModelFetch } from './address-key.js';
import { loadProviderModelData } from '../config/provider-model-data.js';
import { getOllamaBaseUrl } from '../utils/ollama-url.js';
import { availableMemoryBytes as readAvailableMemoryBytes, rankLocalModelsForCoding } from '../wizard/local-model-ranking.js';
import { localModelPurpose, type OllamaModelCandidate } from '../wizard/environment-detection.js';
/**
 * Local-model resolution for Ollama.
 *
 * Fixes the "$0 local" onboarding trap: `CODEBUDDY_PROVIDER=ollama buddy`
 * used to detect Ollama correctly but then send a stale cloud model id
 * (`grok-code-fast-1`) as the request model, producing a cryptic
 * `404 model 'grok-code-fast-1' not found`.
 *
 * The resolver probes the tags actually installed on the local Ollama
 * server and picks a real one (preferring a coding model). If the server
 * is reachable but empty, or unreachable, callers get a clear, actionable
 * signal (`ollama pull <model>`) instead of a 404.
 *
 * Pure functions (probe is injectable) so the whole thing is unit-testable
 * without a live Ollama.
 */

const OLLAMA_TAGS_TIMEOUT_MS = 2_000;

/** Default coding model advertised during onboarding — the pull hint target. */
export const DEFAULT_OLLAMA_MODEL = loadProviderModelData().ollama.defaultModel;

interface OllamaTagsResponse {
  models?: Array<{ name?: unknown; model?: unknown; size?: unknown; details?: { parameter_size?: unknown } }>;
}

/**
 * Choose an installed Ollama model without assuming an exact tag.
 *
 * Order: an exact match for `requested` → with sizes from `/api/tags`, the
 * first-run wizard's ranking (declared tool calls, fits memory, largest) →
 * without sizes, a coding-oriented name (qwen coder, devstral, codestral,
 * anything "coder"/"code") → the first installed model. Returns `null` when
 * nothing is installed.
 */
export function chooseInstalledOllamaModel(
  models: readonly string[],
  requested?: string,
  details?: readonly OllamaModelCandidate[],
  availableMemory?: number,
): string | null {
  const usable = models.map((model) => model.trim()).filter(Boolean);
  const requestedModel = requested?.trim();
  if (requestedModel) {
    const exact = usable.find((model) => model.toLowerCase() === requestedModel.toLowerCase());
    if (exact) return exact;
  }

  // With sizes from /api/tags, follow the first-run wizard's ranking (tool
  // calls, fits memory, largest) — before any name heuristic, so a small
  // "coder" model without declared tool calls never beats the wizard's pick.
  if (details && details.length > 0) {
    const candidates = details.filter((model) => usable.includes(model.name.trim()) && !localModelPurpose(model));
    const ranked = rankLocalModelsForCoding(candidates, availableMemory ?? readAvailableMemoryBytes());
    if (ranked[0]) return ranked[0].name;
  }
  for (const pattern of [/qwen.*coder/i, /devstral/i, /codestral/i, /coder/i, /code/i]) {
    const match = usable.find((model) => pattern.test(model));
    if (match) return match;
  }
  return usable[0] ?? null;
}

/** Turn an Ollama base URL (with or without a trailing `/v1`) into its `/api/tags` endpoint. */
export function ollamaTagsUrl(baseURL: string): string {
  let host = (baseURL || getOllamaBaseUrl()).trim();
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  host = host.replace(/\/+$/, '').replace(/\/v1$/i, '');
  return `${host}/api/tags`;
}

function parseOllamaModelCandidates(value: unknown): OllamaModelCandidate[] {
  if (!value || typeof value !== 'object') return [];
  const models = (value as OllamaTagsResponse).models;
  if (!Array.isArray(models)) return [];
  return models.flatMap((entry): OllamaModelCandidate[] => {
    const name = entry.name ?? entry.model;
    if (typeof name !== 'string' || !name) return [];
    const parameterSize = entry.details?.parameter_size;
    return [{
      name,
      ...(typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size > 0 ? { sizeBytes: entry.size } : {}),
      ...(typeof parameterSize === 'string' ? { parameterSize } : {}),
    }];
  });
}

function parseOllamaModels(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const models = (value as OllamaTagsResponse).models;
  if (!Array.isArray(models)) return [];
  return models
    .map((entry) => {
      const candidate = entry.name ?? entry.model;
      return typeof candidate === 'string' ? candidate : null;
    })
    .filter((model): model is string => Boolean(model));
}

/**
 * Fetch the installed model tags from a local Ollama server.
 *
 * Returns `null` when the server can't be reached or returns junk (so the
 * caller can distinguish "Ollama is down" from "no models installed"), or a
 * (possibly empty) list of tag names when it responds.
 */
export async function fetchOllamaTags(
  baseURL: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<string[] | null> {
  const body = await fetchOllamaTagsBody(baseURL, options);
  return body === null ? null : parseOllamaModels(body);
}

async function fetchOllamaTagsBody(
  baseURL: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<unknown | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? OLLAMA_TAGS_TIMEOUT_MS);
  try {
    const response = await guardedModelFetch(fetchImpl)(ollamaTagsUrl(baseURL), { signal: controller.signal });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface OllamaModelResolution {
  /** The chosen installed model, or `null` when none is usable. */
  model: string | null;
  /** Whether the server was reachable (null tags ⇒ unreachable). */
  reachable: boolean;
  /** Number of installed models seen (0 when unreachable). */
  installedCount: number;
  /** Présent seulement si `strict` a refusé de remplacer le modèle demandé. */
  substitutionRefused?: boolean;
  installed?: string[];
}

/**
 * Resolve the model to send to a local Ollama provider: probe the server,
 * then pick an installed tag (preferring `requested`, then a coder model).
 */
export async function resolveInstalledOllamaModel(options: {
  baseURL: string;
  requested?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /**
   * Quand c'est vrai, un modèle demandé qui n'est pas installé n'est jamais
   * remplacé par un autre tag. Le choix historique (sans ce drapeau) reste
   * celui de l'accueil local.
   */
  strict?: boolean;
  /** Memory available for the weights; defaults to MemAvailable (tests inject it). */
  availableMemoryBytes?: number;
}): Promise<OllamaModelResolution> {
  const body = await fetchOllamaTagsBody(options.baseURL, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  if (body === null) {
    return { model: null, reachable: false, installedCount: 0 };
  }
  const tags = parseOllamaModels(body);
  const chosen = chooseInstalledOllamaModel(
    tags,
    options.requested,
    parseOllamaModelCandidates(body),
    options.availableMemoryBytes,
  );
  const requested = options.requested?.trim();
  if (options.strict && requested && chosen && chosen.toLowerCase() !== requested.toLowerCase()) {
    return { model: null, reachable: true, installedCount: tags.length, substitutionRefused: true, installed: tags };
  }
  return {
    model: chosen,
    reachable: true,
    installedCount: tags.length,
  };
}

export function strictModelRefusalMessage(requested: string, installed: readonly string[] = []): string {
  const names = installed.slice(0, 5).filter(isModelIdentifier).map(name =>
    name.length > 80 ? name.slice(0, 79) + '…' : name);
  return [
    t('models.missing', { model: requested }),
    ...(names.length ? [`${t('models.installed')}: ${names.join(', ')}${installed.length > names.length ? ', …' : '.'}`] : []),
    t('models.repair'),
  ].join(' ');
}

/**
 * Build the clear, actionable message shown when no local model can be
 * resolved — the honest replacement for the cryptic Grok 404.
 */
export function buildOllamaPullHint(options: {
  baseURL: string;
  reachable: boolean;
  requested?: string;
}): string {
  const model = options.requested?.trim() || DEFAULT_OLLAMA_MODEL;
  if (!options.reachable) {
    return [
      `Ollama not reachable at ${options.baseURL}.`,
      'Start it, then install a model:',
      '  ollama serve            # if it is not already running',
      `  ollama pull ${model}`,
    ].join('\n');
  }
  return [
    'No Ollama model is installed for the local ($0) path.',
    'Install one, then re-run:',
    `  ollama pull ${model}`,
  ].join('\n');
}
