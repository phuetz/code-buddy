/**
 * Résolution du fournisseur des appels LLM auxiliaires
 * (leçons, mémoire, consolidation, classification, juge de rôle, etc.).
 *
 * Ordre :
 *  1. Réglage explicite du rôle, sinon réglage générique
 *     `CODEBUDDY_AUXILIARY_<ROLE>_PROVIDER|MODEL|BASE_URL|API_KEY`
 *     (alias `AUXILIARY_*`). Un nom de fournisseur inconnu ou non configuré
 *     échoue fermé : on ne retombe pas sur un autre compte connecté.
 *  2. Route publiée par la session (`setSessionLlmRoute`) : même clé, même
 *     modèle, même URL que le tour en cours.
 *  3. Fournisseur configuré sur la machine (`detectConfiguredProvider`),
 *     uniquement si `allowAmbient` n'est pas faux. Un login ChatGPT peut donc
 *     encore servir quand c'est le seul fournisseur et qu'aucune session n'a
 *     été choisie.
 *
 * Clé, adresse et modèle sortent toujours ensemble de la même étape. Une
 * fonction annexe passe par `requireAuxiliaryEndpoint` ou
 * `createRequiredAuxiliaryClient` : elles lèvent une erreur qui dit quoi régler,
 * jamais un repli vers un autre fournisseur. Un constructeur qui reçoit déjà
 * une clé et une adresse demande le modèle à `resolveModelForEndpoint`.
 *
 * La clé d'une adresse et le mode local seul sont décidés par `address-key.ts` :
 * une adresse réglée sans clé à elle est refusée, et en local seul seule
 * l'adresse de cette machine passe. Un modèle seul (`*_MODEL`) ne change pas le
 * fournisseur : il remplace le modèle de la session ou de l'ambiant. Une clé
 * seule ne dit pas où elle va : elle est refusée. Aucune clé n'est journalisée.
 */

import { CodeBuddyClient } from '../codebuddy/client.js';
import { hasCodexCredentials } from './codex-oauth.js';
import {
  findRuntimeProvider,
  findRuntimeProviderByBaseURL,
  resolveProviderFromCatalog,
  type ResolvedRuntimeProvider,
} from './provider-catalog.js';
import { DEFAULT_BASE_URL, isSameDestination } from '../utils/base-url.js';
import { detectConfiguredProvider } from '../utils/configured-provider.js';
import { resolveModelRole, type ModelRoleOptions } from '../config/model-role-resolver.js';
import { getModelToolConfig } from '../config/model-tools.js';
import { isModelCompatibleWithProvider } from './model-provider-compat.js';
import {
  EndpointRefusedError,
  isLocalOnly,
  isOnThisComputer,
  keyForAddress,
  localOnlyMessage,
  missingKeyMessage,
  type EnvLike,
} from './address-key.js';
import { getSessionLlmRoute, type SessionLlmRoute } from './session-llm-route.js';
import type { DetectedProvider } from '../utils/provider-detector.js';

export type AuxiliarySource = 'explicit' | 'session' | 'ambient';

export type AuxiliaryLlmDecision =
  | { status: 'resolved'; source: AuxiliarySource; provider: DetectedProvider }
  | { status: 'blocked'; reason?: 'local-only' | 'no-key' | 'key-without-address'; baseURL?: string }
  | { status: 'absent' };

export interface ResolveAuxiliaryLlmOptions {
  role?: string;
  env?: EnvLike;
  /** Défaut : true. `false` laisse l'appelant appliquer son propre repli. */
  allowAmbient?: boolean;
  /** Modèle demandé par l'appelant, après le modèle explicite du rôle. */
  model?: string;
  /**
   * Le rôle fait le travail demandé (sous-agent, raisonnement) : le réglage
   * générique `CODEBUDDY_AUXILIARY_*`, choisi pour de petites tâches, ne
   * s'applique pas. Seul `CODEBUDDY_AUXILIARY_<ROLE>_*` change la cible.
   */
  ownRoleOnly?: boolean;
  /** Réglages propres à la fonction (« CODEBUDDY_VIDEO_ANALYSIS_* »), avant ceux du rôle. */
  settings?: RoleConfig;
  /** Session à suivre ; par défaut celle qui est en cours. */
  session?: SessionLlmRoute | null;
}

/** Clé, adresse et modèle d'un même fournisseur. */
export interface LlmEndpoint {
  provider: string;
  apiKey: string;
  baseURL: string;
  model: string;
  apiMode?: DetectedProvider['apiMode'];
}

export function resolveAuxiliaryLlm(options: ResolveAuxiliaryLlmOptions = {}): AuxiliaryLlmDecision {
  const env = options.env ?? process.env;
  const allowAmbient = options.allowAmbient !== false;
  const config = { ...readRoleConfig(options.role, env, options.ownRoleOnly === true), ...options.settings };
  const model = config.model || options.model?.trim() || undefined;
  const explicit = Boolean(config.provider || config.model || config.baseURL || config.apiKey);
  if (config.apiKey && !config.provider && !config.baseURL) return { status: 'blocked', reason: 'key-without-address' };

  if (config.provider) {
    const named = resolveNamedProvider(config.provider, config, env);
    if (!named) return { status: 'blocked' };
    const target = config.baseURL ? atAddress(config.baseURL, named, config.apiKey, model, env) : named;
    // The user names the protocol of this address: it is not guessed from it.
    return guard({ ...target, provider: named.provider, apiMode: named.apiMode, defaultModel: model || named.defaultModel }, 'explicit', env);
  }

  const session = options.session === undefined ? getSessionLlmRoute() : options.session;
  const current = session ? fromSession(session) : allowAmbient ? detectConfiguredProvider(env) : null;
  if (config.baseURL) return guard(atAddress(config.baseURL, current, config.apiKey, model, env), 'explicit', env);
  if (!current) return explicit ? { status: 'blocked' } : { status: 'absent' };
  return guard({ ...current, defaultModel: model || current.defaultModel }, explicit ? 'explicit' : session ? 'session' : 'ambient', env);
}

export interface RequireAuxiliaryOptions extends Omit<ResolveAuxiliaryLlmOptions, 'role' | 'allowAmbient'> {
  /** What the user asked for, in the error message (« the OCR tool »). */
  purpose?: string;
  /** Start of the settings to name in the message, when they are not those of the role. */
  settingPrefix?: string;
}

/** The endpoint of an auxiliary function, or an error that says what to set. */
export function requireAuxiliaryEndpoint(role: string, options: RequireAuxiliaryOptions = {}): LlmEndpoint {
  const { purpose, settingPrefix, ...request } = options;
  const decision = resolveAuxiliaryLlm({ role, ...request });
  if (decision.status === 'resolved') return endpointOf(decision.provider);
  const target = purpose ?? role;
  const prefix = settingPrefix ?? `CODEBUDDY_AUXILIARY_${roleToken(role)}`;
  const setting = `CODEBUDDY_AUXILIARY_${roleToken(role)}_PROVIDER`;
  if (decision.status === 'blocked') {
    if (decision.reason === 'local-only') throw new EndpointRefusedError(localOnlyMessage(decision.baseURL, target));
    if (decision.reason === 'no-key') {
      throw new EndpointRefusedError(missingKeyMessage(decision.baseURL ?? 'this address', target, `${prefix}_API_KEY`));
    }
    if (decision.reason === 'key-without-address') {
      throw new EndpointRefusedError(
        `${prefix}_API_KEY is set without its address, so ${target} sent nothing. Set ${prefix}_BASE_URL too.`,
      );
    }
    throw new EndpointRefusedError(
      `The provider set for ${target} is not usable. Check ${setting} and the matching _MODEL, _BASE_URL and _API_KEY.`,
    );
  }
  throw new EndpointRefusedError(
    `No AI provider is configured for ${target}. Run \`buddy onboard\` or \`buddy login\`, ` +
      `set an API key such as GROK_API_KEY, or set ${setting}.`,
  );
}

/** Endpoint of `/think` and of the `reason` tool: the one of the session. */
export function requireReasoningEndpoint(): LlmEndpoint {
  return requireAuxiliaryEndpoint('reasoning', { purpose: 'reasoning', ownRoleOnly: true });
}

/** Same as {@link requireAuxiliaryEndpoint}, ready to call and without cross-provider fallback. */
export function createRequiredAuxiliaryClient(role: string, options: RequireAuxiliaryOptions = {}): CodeBuddyClient {
  return createEndpointClient(requireAuxiliaryEndpoint(role, options));
}

/**
 * Client of a long-lived function: the same one while the endpoint stays the
 * same, a new one when the session moves to another model, address or key.
 */
export function createAuxiliaryClientKeeper(role: string): (options?: RequireAuxiliaryOptions) => CodeBuddyClient {
  let kept: { target: string; client: CodeBuddyClient } | undefined;
  return (options) => {
    const endpoint = requireAuxiliaryEndpoint(role, options);
    const target = endpointIdentity(endpoint);
    if (kept?.target !== target) kept = { target, client: createEndpointClient(endpoint) };
    return kept.client;
  };
}

/** Same value for the same address, key and model. Never logged: it holds the key. */
export function endpointIdentity(endpoint: { apiKey: string; baseURL?: string | undefined; model?: string | undefined }): string {
  return JSON.stringify([endpoint.apiKey, endpoint.baseURL ?? '', endpoint.model ?? '']);
}

/** Settings of a surface that only takes an xAI key (`--api-key`, editor setting): it goes to xAI. */
export function xaiKeySettings(apiKey: string): RoleConfig {
  return { provider: 'grok', baseURL: DEFAULT_BASE_URL, apiKey };
}

/** Client of an endpoint: it never moves to another provider by itself. */
export function createEndpointClient(endpoint: Pick<LlmEndpoint, 'apiKey' | 'model' | 'baseURL'>): CodeBuddyClient {
  return new CodeBuddyClient(endpoint.apiKey, endpoint.model, endpoint.baseURL, { enableFallbacks: false });
}

/**
 * Endpoint able to read an image: the current model when it can, else the vision
 * model of the SAME provider (`CODEBUDDY_AUXILIARY_VISION_MODEL`,
 * `CODEBUDDY_MODEL_VISION`, then the provider data).
 */
export function requireVisionEndpoint(purpose: string, env: NodeJS.ProcessEnv = process.env): LlmEndpoint {
  // The generic auxiliary model is a small text model: it does not read images.
  const endpoint = requireAuxiliaryEndpoint('vision', { purpose, ownRoleOnly: true, env });
  const choice = visionModel(endpoint, { env });
  if (choice) return { ...endpoint, model: choice.model };
  throw new EndpointRefusedError(
    `${endpoint.model} does not read images, so ${purpose} sent nothing. ` +
      `Set CODEBUDDY_MODEL_VISION to a vision model of ${endpoint.provider}, or CODEBUDDY_AUXILIARY_VISION_PROVIDER.`,
  );
}

/** Shared with the read-only role preview. No request or key is needed. */
export function visionModel(endpoint: Pick<LlmEndpoint, 'model' | 'provider' | 'baseURL'>, options: ModelRoleOptions) {
  const env = options.env ?? process.env;
  if (readRoleConfig('vision', env, true).model) return { model: endpoint.model, source: 'env' };
  if (getModelToolConfig(endpoint.model, undefined, endpoint.baseURL).supportsVision) return { model: endpoint.model, source: 'session' };
  const chosen = env.CODEBUDDY_MODEL_VISION?.trim()
    || (endpoint.provider === 'ollama' ? env.CODEBUDDY_VISION_MODEL?.trim() : undefined);
  if (chosen) return { model: chosen, source: 'env' };
  const role = resolveModelRole('vision', { ...options, provider: endpoint.provider, baseURL: endpoint.baseURL });
  return endpoint.provider === 'ollama' || getModelToolConfig(role.model, undefined, endpoint.baseURL).supportsVision ? role : null;
}

/** False when the model belongs to a vendor that this address certainly does not serve. */
export function isModelServedAt(model: string, baseURL: string | undefined): boolean {
  const provider = findRuntimeProviderByBaseURL(baseURL)?.id
    ?? (isOnThisComputer(undefined, baseURL) ? 'ollama' : undefined);
  return isModelCompatibleWithProvider(model, provider);
}

/** `GROK_MODEL`, only at the xAI address or at the one named by `GROK_BASE_URL` (historical override). */
export function grokModelForEndpoint(
  baseURL: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const xaiAddress = env.GROK_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const override = env.GROK_MODEL?.trim();
  return override && isSameDestination(baseURL?.trim() || xaiAddress, xaiAddress) ? override : undefined;
}

/**
 * Model that goes with an address (the default address is the one of
 * `CodeBuddyClient`): the one chosen in the session, then `GROK_MODEL` at the
 * xAI address or at the one named by `GROK_BASE_URL`, then the configured
 * provider and the default of the provider served there. `undefined` for an
 * unknown server.
 */
export function resolveModelForEndpoint(
  baseURL: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const address = baseURL?.trim() || env.GROK_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const session = getSessionLlmRoute();
  if (session && isSameDestination(session.baseURL, address)) return session.model;
  const grokModel = grokModelForEndpoint(address, env);
  if (grokModel) return grokModel;
  const configured = detectConfiguredProvider(env);
  if (configured && isSameDestination(configured.baseURL, address)) return configured.defaultModel;
  const entry = findRuntimeProviderByBaseURL(address, env);
  return entry ? resolveProviderFromCatalog({
    providerOverride: entry.id, env, hasChatGptOAuth: entry.id === 'chatgpt',
  })?.defaultModel : undefined;
}

/** {@link resolveModelForEndpoint}, or an error that says what to set. */
export function requireModelForEndpoint(baseURL: string | undefined, purpose: string): string {
  const model = resolveModelForEndpoint(baseURL);
  if (model) return model;
  throw new EndpointRefusedError(
    `No model is known for ${baseURL}, so ${purpose} sent nothing. Choose one: -m <model> on the command line, or the model option of this function.`,
  );
}

function endpointOf(provider: DetectedProvider): LlmEndpoint {
  return {
    provider: provider.provider,
    apiKey: provider.apiKey,
    baseURL: provider.baseURL,
    model: provider.defaultModel,
    ...(provider.apiMode ? { apiMode: provider.apiMode } : {}),
  };
}

export function createAuxiliaryClient(role: string, modelOverride?: string): CodeBuddyClient | null {
  const decision = resolveAuxiliaryLlm({
    role,
    ...(modelOverride ? { model: modelOverride } : {}),
  });
  return clientFromDecision(decision);
}

export function hasAuxiliaryLlm(role: string): boolean {
  return resolveAuxiliaryLlm({ role }).status === 'resolved';
}

export function clientFromDecision(decision: AuxiliaryLlmDecision): CodeBuddyClient | null {
  if (decision.status !== 'resolved') return null;
  const { apiKey, defaultModel, baseURL } = decision.provider;
  if (!apiKey || !defaultModel || !baseURL) return null;
  return createEndpointClient({ apiKey, model: defaultModel, baseURL });
}

/**
 * Choisit le client d'un appel auxiliaire.
 * Un client déjà construit (celui de la session, transmis au flush) ne gagne
 * ni contre un rôle explicite, ni contre `CODEBUDDY_LOCAL_ONLY`.
 * Un double de test sans URL reste utilisable : ce n'est pas un endpoint.
 */
export function selectAuxiliaryClient(
  role: string,
  injected?: CodeBuddyClient | null,
): CodeBuddyClient | null {
  const decision = resolveAuxiliaryLlm({ role });
  if (decision.status === 'blocked') return null;
  if (decision.status === 'resolved' && decision.source === 'explicit') {
    return clientFromDecision(decision);
  }
  if (injected) {
    if (isLocalOnly() && !injectedClientIsLocal(injected)) return null;
    return injected;
  }
  return clientFromDecision(decision);
}

function injectedClientIsLocal(client: CodeBuddyClient): boolean {
  const read = (client as { getBaseURL?: () => string }).getBaseURL;
  if (typeof read !== 'function') return true;
  try {
    return isOnThisComputer(undefined, read.call(client));
  } catch {
    return false;
  }
}

/**
 * Préfère le rôle explicite ou la session. `absent` : l'appelant garde son
 * résolveur historique. `blocked` : ne pas appeler un autre fournisseur.
 */
export function overrideAuxiliaryCommandProvider<T extends {
  apiKey: string;
  baseURL?: string;
  model?: string;
  providerLabel: string;
}>(role: string, fallback: T | null, explicitModel?: string): T | null {
  const decision = resolveAuxiliaryLlm({
    role,
    allowAmbient: false,
    ...(explicitModel ? { model: explicitModel } : {}),
  });
  if (decision.status === 'blocked') return null;
  if (decision.status === 'resolved') {
    return {
      ...fallback,
      apiKey: decision.provider.apiKey,
      baseURL: decision.provider.baseURL,
      model: decision.provider.defaultModel,
      providerLabel: decision.provider.provider,
    } as T;
  }
  if (!fallback) return null;
  if (isLocalOnly() && !isOnThisComputer(fallback.providerLabel, fallback.baseURL)) {
    return null;
  }
  return fallback;
}

export function sessionRouteAsRuntime(route: SessionLlmRoute): ResolvedRuntimeProvider {
  const entry = route.provider ? findRuntimeProvider(route.provider) : findRuntimeProviderByBaseURL(route.baseURL);
  const local = isOnThisComputer(entry?.id ?? route.provider, route.baseURL);
  const chatgpt = route.baseURL.includes('chatgpt.com/backend-api/codex');
  return {
    provider: entry?.id ?? 'custom',
    label: entry?.label ?? 'session',
    apiMode: entry?.apiMode ?? (chatgpt ? 'chatgpt-responses' : 'openai-compatible'),
    authMode: entry?.authMode ?? (local ? 'local' : 'api-key'),
    apiKey: route.apiKey,
    baseURL: stripSlash(route.baseURL),
    defaultModel: route.model,
    source: 'override',
  };
}

export interface RoleConfig {
  provider?: string;
  model?: string;
  baseURL?: string;
  apiKey?: string;
}

function roleToken(role: string | undefined): string {
  return (role ?? '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function readRoleConfig(role: string | undefined, env: EnvLike, ownRoleOnly = false): RoleConfig {
  const token = roleToken(role);
  const specific = (suffix: string): string[] => token
    ? [`CODEBUDDY_AUXILIARY_${token}_${suffix}`, `AUXILIARY_${token}_${suffix}`]
    : [];
  const keys = (suffix: string): string[] => ownRoleOnly
    ? specific(suffix)
    : [...specific(suffix), `CODEBUDDY_AUXILIARY_${suffix}`, `AUXILIARY_${suffix}`];
  const provider = readEnv(env, keys('PROVIDER'));
  const model = readEnv(env, keys('MODEL'));
  const baseURL = readEnv(env, keys('BASE_URL'));
  const apiKey = readEnv(env, keys('API_KEY'));
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

/** The named provider at its own address, with its own key or the one written for it. */
function resolveNamedProvider(providerName: string, config: RoleConfig, env: EnvLike): DetectedProvider | null {
  const entry = findRuntimeProvider(providerName);
  if (!entry || entry.runtimeSupport !== 'direct') return null;
  const own: EnvLike = { ...env };
  if (config.apiKey && entry.apiKeyEnvKeys[0]) own[entry.apiKeyEnvKeys[0]] = config.apiKey;
  const resolved = resolveProviderFromCatalog({
    providerOverride: providerName,
    env: own,
    hasChatGptOAuth: entry.id === 'chatgpt' && hasCodexCredentials(),
    // With another address, the key of that address decides, not this one.
    requireConfigured: !config.baseURL,
  });
  if (!resolved) return null;
  return {
    provider: resolved.provider,
    apiKey: resolved.apiKey,
    baseURL: resolved.baseURL,
    defaultModel: resolved.defaultModel,
    apiMode: resolved.apiMode,
    authMode: resolved.authMode,
    source: 'override',
  };
}

/** An address written by the user, with the key and the model that belong to it. */
function atAddress(
  address: string,
  current: DetectedProvider | null,
  apiKey: string | undefined,
  model: string | undefined,
  env: EnvLike,
): DetectedProvider {
  const baseURL = stripSlash(address);
  const key = keyForAddress(baseURL, { explicit: apiKey, found: current, env }) ?? '';
  if (current && isSameDestination(current.baseURL, baseURL)) {
    return { ...current, apiKey: key, baseURL, defaultModel: model || current.defaultModel };
  }
  const entry = findRuntimeProviderByBaseURL(baseURL, env);
  const service = entry && resolveProviderFromCatalog({ providerOverride: entry.id, env, hasChatGptOAuth: entry.id === 'chatgpt' });
  return {
    provider: entry?.id ?? 'custom',
    apiKey: key,
    baseURL,
    defaultModel: model || service?.defaultModel || current?.defaultModel || 'custom',
    source: 'override',
    authMode: entry?.authMode ?? (isOnThisComputer(undefined, baseURL) ? 'local' : 'api-key'),
    apiMode: entry?.apiMode ?? 'openai-compatible',
  };
}

function fromSession(route: SessionLlmRoute): DetectedProvider {
  const runtime = sessionRouteAsRuntime(route);
  return {
    provider: runtime.provider,
    apiKey: runtime.apiKey,
    baseURL: runtime.baseURL,
    defaultModel: runtime.defaultModel,
    apiMode: runtime.apiMode,
    authMode: runtime.authMode,
    source: 'override',
  };
}

function guard(provider: DetectedProvider, source: AuxiliarySource, env: EnvLike): AuxiliaryLlmDecision {
  const { baseURL } = provider;
  if (isLocalOnly(env) && !isOnThisComputer(provider.provider, baseURL)) {
    return { status: 'blocked', reason: 'local-only', baseURL };
  }
  if (!provider.apiKey) return { status: 'blocked', reason: 'no-key', baseURL };
  if (!provider.defaultModel || !baseURL) return { status: 'blocked' };
  return { status: 'resolved', source, provider };
}

function readEnv(env: EnvLike, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function stripSlash(value: string): string {
  return value.trim().replace(/\/+$/, '');
}
