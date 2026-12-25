import { resolveStartupModel, selectableProfile, type StartupModelRequest } from './model-catalogue.js';
import { modelProviderEndpoint, resolveModelRole, type ModelRoleOptions } from './model-role-resolver.js';
import { fallbackData } from './model-fallbacks.js';
import { readModelsCache } from './model-discovery-cache.js';
import { rememberNamedModel } from './named-models.js';
import { canonicalModelProvider } from './model-provider-key.js';
import { choiceWarning, chooseSavedModel, providerAt, savedConnection, servesProvider, UNKNOWN_SERVER } from './model-owner.js';
import { isChatGptSubscriptionModel } from '../providers/chatgpt-subscription-model.js';
import { FIRST_PARTY_PROVIDERS } from '../providers/model-provider-compat.js';
import { configuredConnection } from '../providers/launch-connection.js';
import { isSameDestination } from '../utils/base-url.js';
import { findRuntimeProvider, savedProviderAddress } from '../providers/provider-catalog.js';
import { detectConfiguredProvider, savedLocalAddress } from '../utils/configured-provider.js';
import { getSettingsManager } from '../utils/settings-manager.js';

/**
 * The saved model that may answer on `active`, without repairing a file during a
 * preview: the approved project, then the one of the user for this provider.
 * Without `active`, the one of the saved connection.
 */
export function savedSessionModel(active?: string, env: NodeJS.ProcessEnv = process.env) {
  const settings = getSettingsManager();
  const saved = settings.readUserSettingsIfPresent({ preserveMissingModelFields: true });
  const choice = chooseSavedModel(settings.getProjectModel(), saved, active, env);
  if (choice?.isChoice) rememberNamedModel(choice.model);
  return { settingsModel: choice?.model ?? null, savedProvider: choice?.provider, isSavedChoice: choice?.isChoice, saved };
}

/** The provider that answers at an address, with what the user saved for it. */
export function connectionAt(address: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return providerAt(address, getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true }), env);
}

/**
 * The provider of a launch and its saved model: `named` by the user, by name or by
 * address, else `found` on this machine. A server that nobody knows, and for which
 * nothing was chosen, stays with the connection found: it needs a name of model.
 */
export function launchModel(named: string | undefined, found: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  const choice = savedSessionModel(named ?? found, env);
  if (named !== UNKNOWN_SERVER || choice.settingsModel) return { provider: named ?? found, ...choice };
  return { provider: found, ...savedSessionModel(found, env) };
}

/** The model variable of a provider (`OPENAI_MODEL`, `OLLAMA_MODEL`…); `GROK_MODEL` belongs to xAI only. */
export function modelVariable(provider: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const entry = findRuntimeProvider(provider);
  return entry?.modelEnvKeys.filter(key => entry.id === 'grok' || key !== 'GROK_MODEL')
    .map(key => env[key]?.trim()).find(Boolean);
}

interface SessionClient { getCurrentProvider?: () => string; getBaseURL?: () => string }

/**
 * The provider of a running session, to save its model: the one a profile names with
 * this address, else the one of the address, as the next launch will find it. The
 * transports of ChatGPT and Gemini name themselves.
 */
export function sessionProvider(client: SessionClient | null | undefined): string | undefined {
  const provider = client?.getCurrentProvider?.();
  const address = client?.getBaseURL?.();
  if (!provider || provider === 'chatgpt' || provider === 'gemini' || (provider !== UNKNOWN_SERVER && !/^https?:/i.test(address ?? ''))) return provider;
  const written = configuredConnection();
  return written.provider && isSameDestination(address, written.baseURL) ? written.provider : connectionAt(address);
}

/** The warning about a model someone names for this provider, with the list that the provider gave last or that is shipped. */
export function namedModelWarning(model: string, provider: string | undefined, baseURL?: string): string | undefined {
  const entry = findRuntimeProvider(provider);
  if (!entry || (entry.id === 'chatgpt' && isChatGptSubscriptionModel(model))) return undefined;
  const address = baseURL ?? modelProviderEndpoint(entry.id) ?? entry.defaultBaseURL;
  let listed: string[] = [];
  try {
    listed = readModelsCache(entry.id, address, process.env, { warnStale: false })?.models.map(item => item.id) ?? [];
  } catch { /* an address without a catalogue */ }
  // The shipped list is the one of the vendor itself: not of a proxy, nor of a gateway with hundreds of models.
  if (listed.length === 0 && FIRST_PARTY_PROVIDERS.has(entry.id) && isSameDestination(address, entry.defaultBaseURL)) listed = entry.models;
  return choiceWarning(model, provider, listed, process.env, address);
}

/** The same warning for the model of a session. */
export function sessionModelWarning(model: string, client: SessionClient | null | undefined): string | undefined {
  return namedModelWarning(model, sessionProvider(client), client?.getBaseURL?.());
}

/** The synchronous part of startup. Only a real session probes installed Ollama tags. */
export function resolveSessionModel(request: StartupModelRequest & { baseURL?: string; profile?: string; savedProvider?: string; isSavedChoice?: boolean }) {
  const env = request.env ?? process.env;
  const provider = request.detected?.provider;
  const compatible = (model: string, key?: string) => servesProvider({ model, provider: request.savedProvider, isChoice: request.isSavedChoice }, key, env);
  const ownModel = modelVariable(provider, env);
  const written = resolveStartupModel({ ...request, isCompatible: compatible });
  // The variable of the provider sets its default: it comes after what a launch, a
  // profile or the configuration file names, and before the saved model.
  const isWritten = Boolean(written.model) && written.source !== 'settings' && written.source !== 'detected';
  const choice = ownModel && !isWritten
    ? resolveStartupModel({ ...request, isCompatible: compatible, env: { ...env, CODEBUDDY_MODEL: ownModel } })
    : written;
  if (provider === 'ollama' && ownModel && !isWritten) return { ...choice, probe: true };
  if (choice.model && choice.source !== 'detected') {
    if (env.CODEBUDDY_DYNAMIC_MODELS === 'true') resolveModelRole('primary', {
      env, explicit: choice.model, provider: choice.provider ?? provider, baseURL: choice.baseUrl ?? request.baseURL,
    });
    return choice;
  }
  if (provider === 'ollama' && request.settingsModel && compatible(request.settingsModel, provider)) {
    return { ...choice, model: request.settingsModel, source: 'settings', probe: true };
  }
  if (env.CODEBUDDY_DYNAMIC_MODELS === 'true') {
    const role = resolveModelRole('primary', {
      env, provider, baseURL: request.baseURL, profile: request.profile, document: request.document,
    });
    if (role.source !== 'fallback') return { ...choice, model: role.model, source: role.source };
  }
  return choice;
}

/** Read-only preview for commands outside a running session. */
export function previewSessionModel(options: ModelRoleOptions) {
  const env = options.env ?? process.env;
  const found = detectConfiguredProvider(env);
  const profile = options.profile ? selectableProfile(options.document, options.profile) : undefined;
  const address = options.baseURL ?? profile?.baseURL ?? (options.provider ? undefined : options.document?.baseURL);
  const known = options.provider ?? profile?.provider ?? (address ? connectionAt(address, env) : undefined);
  const { provider: target, settingsModel, savedProvider, isSavedChoice, saved } = launchModel(known, found?.provider, env);
  const provider = canonicalModelProvider(target ?? savedConnection(saved) ?? 'unknown');
  const same = provider === found?.provider;
  const savedAddress = target ? undefined : savedProviderAddress(saved?.provider, saved?.baseURL);
  const baseURL = address ?? (same ? found.baseURL : savedAddress ?? savedLocalAddress(provider, env) ?? modelProviderEndpoint(provider, env));
  const decision = resolveSessionModel({
    env, document: options.document, allowUserHome: true, baseURL, profile: options.profile,
    argv: options.profile ? ['--profile', options.profile] : [],
    settingsModel, savedProvider, isSavedChoice,
    detected: { provider, defaultModel: same ? found.defaultModel : provider === UNKNOWN_SERVER ? '' : findRuntimeProvider(provider)?.defaultModel ?? '' },
  });
  const selected = decision.provider ?? provider;
  return {
    provider: selected, baseURL: decision.baseUrl ?? (selected === provider ? baseURL : savedLocalAddress(selected, env) ?? modelProviderEndpoint(selected, env)),
    model: decision.model, source: !same && decision.source === 'detected' ? 'fallback' : decision.source,
  };
}

export function fastSessionModel(options: ModelRoleOptions, session = previewSessionModel(options)) {
  const provider = session.provider;
  const decision = resolveModelRole('fast', { ...options, provider, baseURL: session.baseURL, configuredOnly: true });
  if (decision.source !== 'fallback') return decision;
  const key = provider === 'grok' ? 'xai' : provider === 'gemini' ? 'google' : provider;
  const fast = fallbackData.roles.fast;
  if (Object.hasOwn(fast, key)) return { ...decision, model: fast[key as keyof typeof fast] };
  return { provider, model: session.model, source: session.model ? 'session' : 'none' };
}
