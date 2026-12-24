import { isLocalOnly, isOnThisComputer } from './address-key.js';
import { getModelPricing, hasModelPricing } from '../config/model-pricing.js';
import { UNKNOWN_MODEL_PRICE } from '../config/model-price-data.js';

/**
 * Active-LLM registry — the set of providers/models the user is actually
 * authenticated to (and that are reachable), used to drive auto-failover and
 * "together" (ensemble) execution.
 *
 * This does NOT add new failover logic: it produces a `RuntimeFallbackProvider[]`
 * that drops straight into `CodeBuddyClient`'s existing `fallbackProviders` slot
 * (see `src/codebuddy/client.ts` `chatWithProviderFallback`). It joins existing
 * resolvers — the provider catalog (`resolveProviderFromCatalog`), the ChatGPT /
 * xAI OAuth credential checks, and the env-configured fallback list — rather than
 * reinventing detection. The primary provider is passed in by the caller (the
 * session bootstrap already resolved it) to avoid a circular import on
 * `getDetectedProvider` in `src/index.ts`.
 */
import {
  getDirectRuntimeProviderCatalog,
  findRuntimeProvider,
  resolveProviderFromCatalog,
  type ResolvedRuntimeProvider,
  type RuntimeProviderCatalogEntry,
} from './provider-catalog.js';
import {
  resolveRuntimeFallbackProviders,
  type RuntimeFallbackProvider,
  isLocalFailoverCandidate,
} from './provider-fallback.js';
import { hasCodexCredentials } from './codex-oauth.js';
import { xaiOauthDefaultModel } from '../config/xai-oauth-model.js';
import { logger } from '../utils/logger.js';

export type FailoverOrderPolicy = 'resilience' | 'free-first' | 'manual';

export interface ActiveLlm extends RuntimeFallbackProvider {
  /** Local runtime (Ollama / LM Studio) — pushed last under the resilience policy. */
  isLocal: boolean;
  /** Best-effort: cloud-keyed/OAuth providers are assumed reachable; the reactive
   * failover loop is the final arbiter, so this is advisory only. */
  reachable: boolean;
  /** Catalog priority (lower = preferred). */
  priority: number;
  /** Rough $/Mtok input cost for free-first ordering + the `/llm list` display. */
  costInputUsdPerMtok: number;
  costOutputUsdPerMtok: number;
}

export interface ActiveLlmRegistry {
  /** Canonical id of the detected primary (never appears in `fallbacks`). */
  primaryProvider: string | null;
  /** Other active LLMs, ordered by policy — ready for `fallbackProviders`. */
  fallbacks: ActiveLlm[];
  /** Primary + fallbacks, for the `/llm list` surface. */
  all: ActiveLlm[];
}

export interface BuildActiveLlmRegistryOptions {
  /** The already-resolved session primary (from the index.ts bootstrap). */
  primary?: { provider?: string; apiKey?: string; baseURL?: string; model?: string };
  policy?: FailoverOrderPolicy;
  manualOrder?: string[];
  localOnly?: boolean;
  env?: Record<string, string | undefined>;
  force?: boolean;
}

function canonicalProviderId(provider: string | undefined | null): string | undefined {
  if (!provider) return undefined;
  return findRuntimeProvider(provider)?.id ?? provider.trim().toLowerCase();
}

/**
 * Catalog providers that are only ACTIVE when their endpoint/CLI actually
 * answered the capability probe (a stale env var or default port must never
 * occupy a failover slot or a council seat): the on-box runtimes, the
 * Antigravity CLI and the OmniRoute gateway.
 */
const PROBED_RUNTIME_PROVIDERS = new Set(['ollama', 'lmstudio', 'lemonade', 'agy-cli', 'omniroute']);

/**
 * Local gateways: `authMode: 'local'` in the catalog (loopback endpoint, no
 * key) but the inference leaves the machine — OmniRoute proxies to cloud free
 * tiers. They are probed like runtimes yet reported as NOT local so the
 * privacy escape hatches (`localOnly`) never route through them.
 */
const LOCAL_GATEWAY_PROVIDERS = new Set(['omniroute']);

/** Local runtimes that actually responded to a probe → their first real
 * installed model (reuses the fleet capability registry's Ollama/LM Studio
 * HTTP probes; `probeOllama` sets `id` to the actual model name). */
async function getReachableRuntimeModels(force?: boolean): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const { getLocalCapabilities } = await import('../fleet/capability-registry.js');
    const caps = await getLocalCapabilities({ force });
    for (const m of caps.models) {
      const id = canonicalProviderId(m.provider);
      if (id && PROBED_RUNTIME_PROVIDERS.has(id) && !map.has(id)) {
        map.set(id, m.id);
      }
    }
  } catch {
    /* no local runtimes reachable */
  }
  return map;
}

/** Resolve the xAI subscription-login bearer when there's no GROK_API_KEY,
 * mirroring `getDetectedProvider` in src/index.ts. */
async function resolveXaiOAuthProvider(
  entry: RuntimeProviderCatalogEntry,
  env: Record<string, string | undefined>,
): Promise<ResolvedRuntimeProvider | null> {
  try {
    const { hasXaiCredentials, getValidXaiAccessToken, XAI_OAUTH_BASE_URL } = await import('./xai-oauth.js');
    if (!hasXaiCredentials()) return null;
    const token = await getValidXaiAccessToken();
    if (!token) return null;
    return {
      provider: 'grok',
      label: entry.label,
      apiMode: entry.apiMode,
      authMode: entry.authMode,
      apiKey: token,
      baseURL: XAI_OAUTH_BASE_URL,
      defaultModel: xaiOauthDefaultModel(env),
      source: 'override',
    };
  } catch (err) {
    logger.debug('xAI OAuth resolution skipped in active-llm-registry', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function toActiveLlm(
  resolved: ResolvedRuntimeProvider,
  entry: RuntimeProviderCatalogEntry | undefined,
): ActiveLlm {
  const isLocal =
    (entry?.authMode ?? resolved.authMode) === 'local' &&
    !LOCAL_GATEWAY_PROVIDERS.has(resolved.provider);
  const resolvedModel = resolved.defaultModel;
  const isFreeOpenRouterModel =
    resolved.provider === 'openrouter' &&
    (resolvedModel === 'openrouter/free' || resolvedModel.endsWith(':free'));
  const includedUsage = LOCAL_GATEWAY_PROVIDERS.has(resolved.provider) || resolved.authMode === 'oauth' ||
    (isFreeOpenRouterModel && !hasModelPricing(resolvedModel));
  const priceKey = isLocal ? resolved.provider : includedUsage ? 'included-usage' : resolvedModel;
  const pricing = getModelPricing(isLocal && !hasModelPricing(priceKey) ? 'local' : priceKey);
  return {
    ...resolved,
    model: resolvedModel,
    rawSpec: `active:${resolved.provider}`,
    fallbackSource: 'environment',
    isLocal,
    reachable: true,
    priority: entry?.priority ?? 500,
    costInputUsdPerMtok: pricing.inputPerMillion,
    costOutputUsdPerMtok: pricing.outputPerMillion,
  };
}

export function orderFallbacks(
  list: ActiveLlm[],
  policy: FailoverOrderPolicy,
  manualOrder?: string[],
): ActiveLlm[] {
  const sorted = [...list];
  if (policy === 'free-first') {
    sorted.sort(
      (a, b) => a.costInputUsdPerMtok - b.costInputUsdPerMtok || a.priority - b.priority,
    );
  } else if (policy === 'manual' && manualOrder && manualOrder.length > 0) {
    const rank = (p: ActiveLlm): number => {
      const i = manualOrder.findIndex((m) => canonicalProviderId(m) === canonicalProviderId(p.provider));
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    sorted.sort((a, b) => rank(a) - rank(b));
  } else {
    // resilience (default): capable cloud/subscription first (by catalog
    // priority), local runtimes LAST as a free safety net.
    sorted.sort(
      (a, b) => Number(a.isLocal) - Number(b.isLocal) || a.priority - b.priority,
    );
  }
  return sorted;
}

export async function buildActiveLlmRegistry(
  opts: BuildActiveLlmRegistryOptions = {},
): Promise<ActiveLlmRegistry> {
  const env = opts.env ?? process.env;
  const policy = opts.policy ?? 'resilience';
  const localOnly = opts.localOnly || isLocalOnly(env) || isLocalOnly();
  const hasOAuth = !localOnly && hasCodexCredentials();
  const primaryProvider = canonicalProviderId(opts.primary?.provider) ??
    (opts.primary?.apiKey === 'claude-cli' || opts.primary?.baseURL?.startsWith('claude-cli://')
      ? 'claude-cli' : null);

  const catalog = getDirectRuntimeProviderCatalog();
  const reachableRuntimeModels = await getReachableRuntimeModels(opts.force);
  const all: ActiveLlm[] = [];
  const seen = new Set<string>();

  for (const entry of catalog) {
    // A subscription CLI placeholder is a transport selector, not proof of a
    // login. Merely enumerating the catalog must not enrol this opt-in bridge
    // into failover, councils, buddy llm or voice routing.
    if (entry.id === 'claude-cli' &&
        canonicalProviderId(env.CODEBUDDY_PROVIDER) !== 'claude-cli' &&
        primaryProvider !== 'claude-cli' &&
        opts.primary?.apiKey !== 'claude-cli' &&
        !opts.primary?.baseURL?.startsWith('claude-cli://')) continue;
    let resolved = resolveProviderFromCatalog({
      providerOverride: entry.id,
      env,
      hasChatGptOAuth: hasOAuth,
      requireConfigured: true,
    });

    // xAI subscription login (no GROK_API_KEY) — the catalog can't see the
    // OAuth token, so resolve it directly.
    if (!localOnly && !resolved && entry.id === 'grok') {
      resolved = await resolveXaiOAuthProvider(entry, env);
    }
    if (!resolved) continue;

    // Antigravity is represented in the catalog so every provider surface can
    // name it, but it is only active when the CLI probe actually returned a
    // model. This prevents a stale PATH/config entry from occupying a council
    // seat and failing on every deliberation.
    if (entry.id === 'agy-cli') {
      const realModel = reachableRuntimeModels.get('agy-cli');
      if (!realModel) continue;
      resolved = { ...resolved, defaultModel: realModel };
    }

    const isGateway = LOCAL_GATEWAY_PROVIDERS.has(entry.id);
    const isLocal = (entry.authMode ?? resolved.authMode) === 'local' && !isGateway;
    if (localOnly && (!isLocal || !isOnThisComputer(entry.id, resolved.baseURL))) continue;
    // The catalog reports a local provider as "configured" even when it isn't
    // running — only keep locals we actually probed as reachable, and use their
    // real installed model (not the catalog default, which may not be pulled).
    if (isLocal) {
      const realModel = reachableRuntimeModels.get(canonicalProviderId(resolved.provider) ?? '');
      if (!realModel) continue;
      resolved = { ...resolved, defaultModel: realModel };
    }
    // A local gateway (OmniRoute) is active only when its `/v1/models` answered;
    // its resolved model (env override or the catalog's `auto/best-free` combo)
    // is kept — the gateway routes any of its ids, unlike a runtime whose
    // catalog default may not be installed.
    if (isGateway && !reachableRuntimeModels.has(entry.id)) continue;

    const key = `${canonicalProviderId(resolved.provider)}:${resolved.baseURL.replace(/\/+$/, '')}`;
    if (seen.has(key)) continue;
    seen.add(key);

    all.push(toActiveLlm(resolved, entry));
  }

  // Fallbacks = active set minus the primary provider.
  const fallbacks = all.filter((p) => canonicalProviderId(p.provider) !== primaryProvider);

  // Preserve any explicit env-configured fallbacks (CODEBUDDY_FALLBACK_PROVIDERS)
  // — concat + dedupe so setting the env var never regresses.
  for (const f of resolveRuntimeFallbackProviders({
    env,
    hasChatGptOAuth: hasOAuth,
    active: opts.primary,
  })) {
    const key = `${canonicalProviderId(f.provider)}:${f.baseURL.replace(/\/+$/, '')}`;
    if (seen.has(key)) continue;
    if (localOnly && !isLocalFailoverCandidate(f)) continue;
    seen.add(key);
    const pricing = f.model ? getModelPricing(f.model) : UNKNOWN_MODEL_PRICE;
    fallbacks.push({
      ...f,
      isLocal: false,
      reachable: true,
      priority: 900,
      costInputUsdPerMtok: pricing.inputPerMillion,
      costOutputUsdPerMtok: pricing.outputPerMillion,
    });
  }

  return {
    primaryProvider,
    fallbacks: orderFallbacks(fallbacks, policy, opts.manualOrder),
    all,
  };
}
