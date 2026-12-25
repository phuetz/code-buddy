/**
 * Models offered by the menus: the real list of the provider in use, from the
 * discovery cache, refreshed in the background when a menu opens.
 *
 * The request only goes to the address of the session, with its own key. The
 * chosen model never changes by itself: a refresh only changes what is offered.
 * `CODEBUDDY_MODEL_DISCOVERY=off` stops the automatic requests, and
 * `CODEBUDDY_NEW_MODELS_NOTICE=off` hides the line about new models.
 */
import { fallbackData } from './model-fallbacks.js';
import { isLocalOnly, isOnThisComputer } from '../providers/address-key.js';
import { isLocalRuntimeURL } from '../utils/base-url.js';
import { findRuntimeProviderByBaseURL } from '../providers/provider-catalog.js';
import { isModelCompatibleWithProvider } from '../providers/model-provider-compat.js';
import { chooseInstalledOllamaModel } from '../providers/local-model-resolver.js';
import { getSessionLlmRoute, type SessionLlmRoute } from '../providers/session-llm-route.js';
import { isConversationalModel, readModelsCache, refreshModels, type DiscoveredModel } from './model-discovery-cache.js';
import { refreshPublicCatalog } from './public-model-catalog.js';

export interface ModelChoicesUpdate {
  models: string[];
  /** One short line for the user: new models, or why the list may be old. */
  notice?: string;
}

const isOff = (value: string | undefined): boolean => ['off', 'false', '0', 'no'].includes(value?.trim().toLowerCase() ?? '');

export function isModelDiscoveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isOff(env.CODEBUDDY_MODEL_DISCOVERY);
}

function providerOf(route: SessionLlmRoute, env: NodeJS.ProcessEnv): string {
  return findRuntimeProviderByBaseURL(route.baseURL, env)?.id ?? route.provider ?? 'custom';
}

const conversational = (models: readonly DiscoveredModel[]): string[] => models.filter(isConversationalModel).map(model => model.id);

/** Known now, without any network: the cached list, else the shipped one for a hosted provider. */
export function knownModelChoices(route: SessionLlmRoute | null = getSessionLlmRoute(), env: NodeJS.ProcessEnv = process.env): string[] {
  if (!route) return [];
  const provider = providerOf(route, env);
  let cached: string[] = [];
  try {
    cached = conversational(readModelsCache(provider, route.baseURL, env, { warnStale: false })?.models ?? []);
  } catch { /* an address without a catalogue (subscription CLI) */ }
  const entry = findRuntimeProviderByBaseURL(route.baseURL, env);
  const listed = cached.length > 0 || !entry || entry.authMode === 'local' ? cached : entry.models;
  return [...new Set([route.model, ...listed])];
}

/** Models of the user settings. The list shipped there names xAI models: it is only offered at xAI. */
export function configuredModelChoices<T extends { model: string }>(configured: readonly T[], provider: string | undefined): T[] {
  return configured.filter(({ model }) => provider === 'grok' || !fallbackData.userSettingsModels.includes(model));
}

/**
 * What the menu of a session offers: its model, the list of its provider, then the one
 * of the user settings. The provider's own list is offered whole, new names too; the
 * user settings may name models of other providers.
 */
export function menuModels(current: string | undefined, offered: readonly string[], configured: ReadonlyArray<{ model: string }>, provider: string | undefined): Array<{ model: string }> {
  const others = configuredModelChoices(configured, provider).filter(({ model }) => isModelCompatibleWithProvider(model, provider));
  return [...new Set([...(current ? [current] : []), ...offered, ...others.map(({ model }) => model)])].map(model => ({ model }));
}

/**
 * Default model of a local server: the wanted one when it is installed there, else
 * one that is. Without a known list, the wanted name is kept.
 */
export function installedLocalModel(baseURL: string, wanted: string, env: NodeJS.ProcessEnv = process.env): string {
  const provider = findRuntimeProviderByBaseURL(baseURL, env)?.id ?? 'custom';
  let installed: string[] = [];
  try {
    installed = conversational(readModelsCache(provider, baseURL, env, { warnStale: false })?.models ?? []);
  } catch { /* no list for this address */ }
  if (installed.length === 0 || installed.includes(`${wanted}:latest`)) return wanted;
  return chooseInstalledOllamaModel(installed, wanted) ?? wanted;
}

/** Ask the provider of the session for its list. Never throws, never blocks the menu. */
export async function refreshModelChoices(
  route: SessionLlmRoute | null = getSessionLlmRoute(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelChoicesUpdate> {
  const before = knownModelChoices(route, env);
  const entry = route ? findRuntimeProviderByBaseURL(route.baseURL, env) : undefined;
  // By its address, not its name: `OPENAI_BASE_URL` may be a server of this network. A session
  // reads the list of such a server when it opens, and only a menu may ask the public catalogue.
  const hosted = entry?.authMode !== 'local' && !isLocalRuntimeURL(route?.baseURL);
  if (!route || !isModelDiscoveryEnabled(env) || !/^https?:/i.test(route.baseURL)
    || (isLocalOnly(env) && !isOnThisComputer(providerOf(route, env), route.baseURL))) return { models: before };

  const provider = providerOf(route, env);
  const previous = readModelsCache(provider, route.baseURL, env, { warnStale: false });
  const [result] = await Promise.all([
    refreshModels({ provider, baseURL: route.baseURL, apiKey: route.apiKey, env }),
    hosted ? refreshPublicCatalog({ env }) : undefined,
  ]);
  const models = knownModelChoices(route, env);
  if (result.source === 'stale-cache' || result.source === 'snapshot') {
    return { models, notice: `${entry?.label ?? 'The provider'} did not answer: this is the last known list.` };
  }
  const old = new Set(previous ? conversational(previous.models) : []);
  const added = previous && result.source === 'network' && !isOff(env.CODEBUDDY_NEW_MODELS_NOTICE)
    ? conversational(result.models).filter(id => !old.has(id))
    : [];
  if (added.length === 0) return { models };
  const shown = added.slice(0, 3).join(', ');
  return { models, notice: `New models available: ${shown}${added.length > 3 ? ` and ${added.length - 3} more` : ''}.` };
}
