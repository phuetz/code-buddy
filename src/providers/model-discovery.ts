import { t } from '../i18n/index.js';
import { isModelIdentifier } from '../config/model-identifier.js';
export { isModelIdentifier } from '../config/model-identifier.js';
import { modelFetch } from './model-egress.js';
import { assertAddressAllowed } from './address-key.js';
/**
 * Read-only catalogue transport shared by provider models, fleet and models refresh.
 *
 * Fields read, with the page that documents them (2026-12-22):
 * - Anthropic `max_input_tokens`, `max_tokens`, `capabilities.*.supported`:
 *   https://platform.claude.com/docs/en/api/models/list
 * - Gemini `models[].name`, `inputTokenLimit`, `outputTokenLimit`, `thinking`,
 *   `supportedGenerationMethods`: https://aistudio.google.com/api-reference/models/list-models
 * - OpenRouter `context_length`, `top_provider`, `architecture.input_modalities`,
 *   `supported_parameters`, `pricing` (USD per token, as text):
 *   https://openrouter.ai/docs/api/api-reference/models/get-models
 * - Mistral `max_context_length`, `capabilities`: https://docs.mistral.ai/api/endpoint/models
 * - Groq `context_window`, `max_completion_tokens`: https://console.groq.com/docs/api-reference
 * - vLLM `max_model_len`. OpenAI publishes no limit: its catalogue only gives names.
 */
import { cleanModelFacts, type ModelFacts } from '../config/model-facts.js';

export interface ModelDiscoveryTarget {
  env?: NodeJS.ProcessEnv;
  provider: string;
  baseURL: string;
  apiKey?: string;
  timeoutMs?: number;
}

export interface ProviderDiscoveredModel {
  id: string;
  capabilities?: string[];
  /** What the provider announces about this model. */
  facts?: ModelFacts;
}

const GEMINI_HOST = 'generativelanguage.googleapis.com';

export function normalizeDiscoveryURL(raw: string): string {
  const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(t('models.invalidUrl'));
  }
  if (url.pathname === '/') url.pathname = url.hostname === GEMINI_HOST ? '/v1beta' : '/v1';
  return url.toString().replace(/\/+$/, '').replace(/\/models$/i, '');
}

export const MAX_CATALOGUE_MODELS = 5000;

export async function readCatalogueBody(response: Response, limit = 4 * 1024 * 1024): Promise<unknown> {
  // Bound the body while streaming as well as when a Content-Length is supplied.
  if (Number(response.headers.get('content-length')) > limit) throw new Error(t('models.tooLarge'));
  const reader = response.body?.getReader();
  if (!reader) throw new Error(t('models.emptyCatalogue'));
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) throw new Error(t('models.tooLarge'));
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function catalogueHeaders(provider: string, apiKey?: string): HeadersInit {
  return provider === 'anthropic' ? {
      'anthropic-version': '2023-06-01',
      ...(apiKey?.startsWith('sk-ant-oat') ? { Authorization: `Bearer ${apiKey}` }
        : apiKey ? { 'x-api-key': apiKey } : {}),
    } : !apiKey ? {} : provider === 'gemini'
      ? { 'x-goog-api-key': apiKey }
      : { Authorization: `Bearer ${apiKey}` };
}

export async function discoverProviderModels(target: ModelDiscoveryTarget): Promise<string[]> {
  return (await discoverProviderModelDetails(target)).map(model => model.id);
}

export async function discoverProviderModelDetails(target: ModelDiscoveryTarget): Promise<ProviderDiscoveredModel[]> {
  assertAddressAllowed(target.provider, target.baseURL, 'model discovery', target.env);
  if (target.provider === 'chatgpt') return discoverSubscriptionModels();
  const base = normalizeDiscoveryURL(target.baseURL);
  const ollama = target.provider === 'ollama';
  const gemini = target.provider === 'gemini';
  const url = ollama
    ? `${base.replace(/\/v1$/i, '')}/api/tags`
    : `${base}/models${gemini ? '?pageSize=1000' : target.provider === 'anthropic' ? '?limit=1000' : ''}`;
  const response = await modelFetch(url, {
    method: 'GET',
    headers: catalogueHeaders(target.provider, target.apiKey),
    signal: AbortSignal.timeout(target.timeoutMs ?? 5000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(t('models.discoveryHttp', { status: String(response.status) }));
  const parsed = await readCatalogueBody(response);
  if (!parsed || typeof parsed !== 'object') throw new Error(t('models.invalidCatalogue'));
  const rows = Array.isArray(parsed) ? parsed : (parsed as Record<string, unknown>)[ollama || gemini ? 'models' : 'data'];
  if (!Array.isArray(rows)) throw new Error(t('models.invalidSchema'));
  const models = new Map<string, ProviderDiscoveredModel>();
  for (const row of rows as unknown[]) {
    const entry = row && typeof row === 'object' ? row as Record<string, unknown> : {};
    const rawId = entry[ollama || gemini ? 'name' : 'id'];
    const id = gemini && typeof rawId === 'string' ? rawId.replace(/^models\//, '') : rawId;
    if (models.size >= MAX_CATALOGUE_MODELS) break;
    if (!isModelIdentifier(id)) continue;
    const facts = ollama ? undefined : announcedFacts(entry);
    const raw = gemini && Array.isArray(entry.supportedGenerationMethods)
      ? entry.supportedGenerationMethods.includes('generateContent') ? ['chat'] : []
      : ollama ? entry.capabilities : undefined;
    if (raw !== undefined && (!Array.isArray(raw) || raw.length > 64 || !raw.every(isModelIdentifier))) {
      continue;
    }
    if (!models.has(id.trim())) models.set(id.trim(), {
      id: id.trim(),
      ...(Array.isArray(raw) ? { capabilities: raw.map(value => String(value).trim().toLowerCase()) } : {}),
      ...(facts ? { facts } : {}),
    });
  }
  if (rows.length && !models.size) throw new Error(t('models.invalidId'));
  return [...models.values()];
}

/** Models of the ChatGPT subscription, asked with its own login to its own backend. */
async function discoverSubscriptionModels(): Promise<ProviderDiscoveredModel[]> {
  const [{ getChatGptAuth }, { chatGptModelFacts, discoverChatGptModels }] = await Promise.all([
    import('./codex-oauth.js'), import('./chatgpt-models.js'),
  ]);
  const auth = await getChatGptAuth();
  const catalog = auth ? await discoverChatGptModels(auth) : null;
  if (!catalog) throw new Error(t('models.noSubscription'));
  return catalog.models.map(model => ({ id: model.slug, facts: chatGptModelFacts(model) }));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function smallest(...values: unknown[]): number | undefined {
  const counts = values.filter((value): value is number => Number.isSafeInteger(value) && (value as number) > 0);
  return counts.length > 0 ? Math.min(...counts) : undefined;
}

/** `{ supported: true }` (Anthropic) or a plain boolean (Mistral). */
function supported(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const flag = record(value).supported;
  return typeof flag === 'boolean' ? flag : undefined;
}

/** USD per token as text (OpenRouter) → USD per million. A negative price means « variable ». */
function perMillion(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const rate = Number(value) * 1_000_000;
  return Number.isFinite(rate) && rate >= 0 ? Number(rate.toFixed(6)) : undefined;
}

/** Facts of every entry of an OpenAI-style catalogue already downloaded by the caller. */
export function factsOfCatalogue(document: unknown): Array<{ id: string; facts?: ModelFacts }> {
  const rows = Array.isArray(document) ? document : record(document).data;
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, MAX_CATALOGUE_MODELS).flatMap((row: unknown) => {
    const entry = record(row);
    const facts = isModelIdentifier(entry.id) ? announcedFacts(entry) : undefined;
    return facts ? [{ id: entry.id as string, facts }] : [];
  });
}

function announcedFacts(entry: Record<string, unknown>): ModelFacts | undefined {
  const capabilities = record(entry.capabilities);
  const flags = Object.values(capabilities).map(supported).filter(flag => flag !== undefined);
  // Every flag off is a placeholder some gateways publish: its figures are not real either.
  const native = {
    midConversationSystem: supported(capabilities.mid_conversation_system),
    adaptiveThinking: supported(capabilities.adaptive_thinking) ?? supported(record(record(capabilities.thinking).types).adaptive),
  };
  if (flags.length > 0 && !flags.includes(true)) return cleanModelFacts(native);
  const serving = record(entry.top_provider);
  const pricing = record(entry.pricing);
  const modalities = record(entry.architecture).input_modalities;
  const parameters = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined;
  return cleanModelFacts({
    contextWindow: smallest(
      entry.context_length, entry.context_window, entry.max_context_length, entry.max_model_len,
      entry.max_input_tokens, entry.inputTokenLimit, serving.context_length,
    ),
    maxOutputTokens: smallest(entry.max_completion_tokens, serving.max_completion_tokens, entry.outputTokenLimit)
      ?? (entry.max_input_tokens !== undefined ? smallest(entry.max_tokens) : undefined),
    ...native,
    supportsVision: Array.isArray(modalities) ? modalities.includes('image') : supported(capabilities.image_input) ?? supported(capabilities.vision),
    supportsToolCalls: parameters ? parameters.includes('tools') : supported(capabilities.function_calling),
    supportsReasoning: parameters ? parameters.includes('reasoning')
      : supported(capabilities.thinking) ?? supported(capabilities.reasoning) ?? (typeof entry.thinking === 'boolean' ? entry.thinking : undefined),
    price: { inputPerMillion: perMillion(pricing.prompt), outputPerMillion: perMillion(pricing.completion), cachedInputPerMillion: perMillion(pricing.input_cache_read) },
  });
}
