/**
 * The key saved on this machine and the address it was saved for: one pair,
 * read and written in one place. The environment (`GROK_BASE_URL`,
 * `GROK_API_KEY`) never replaces half of it; its own key and address are
 * another pair.
 */
import { isSameDestination } from '../providers/key-destination.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';
import { getCredentialManager } from '../security/credential-manager.js';
import { DEFAULT_BASE_URL, normalizeBaseURL } from '../utils/base-url.js';
import { logger } from '../utils/logger.js';
import { getSettingsManager, type UserSettings } from '../utils/settings-manager.js';
import { serviceOfKey } from './key-prefix.js';
import { isSameProvider, keepModel, savedConnection, savedOwner, savedUserModel, servesProvider } from './model-owner.js';

export interface SavedKey {
  /** The saved address. */
  baseURL?: string;
  apiKey?: string;
  /** The address the key was saved for; absent when nothing says it. */
  keyBaseURL?: string;
}

export function readSavedKey(): SavedKey {
  const settings = getSettingsManager();
  const credentials = getCredentialManager();
  const baseURL = settings.getSavedBaseURL();
  const stored = credentials.getStoredApiKey();
  const apiKey = stored || settings.getUserSetting('apiKey');
  if (!apiKey) return { baseURL };
  const keyBaseURL = (stored && credentials.getStoredApiKeyAddress())
    || addressOfOldKey(apiKey, baseURL, settings.getSavedProvider());
  return { baseURL, apiKey, ...(keyBaseURL ? { keyBaseURL } : {}) };
}

/**
 * The saved connection, when someone chose it: a provider, an address of their own,
 * or a key. The xAI address that older versions wrote by default is no choice.
 */
export function chosenConnection(): string | undefined {
  const saved = getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true });
  const owner = savedOwner(saved);
  if (owner) return owner;
  const { apiKey, baseURL } = readSavedKey();
  return apiKey ? savedConnection({ baseURL }) : undefined;
}

/**
 * Before 2.4.0 a key was saved without its address. Without a saved provider,
 * the address was typed with the key: they are a pair. The commands that save a
 * provider changed the address and left the key: then only a key whose prefix
 * names its service is still known to belong somewhere.
 */
function addressOfOldKey(apiKey: string, baseURL: string | undefined, provider: string | undefined): string | undefined {
  const service = serviceOfKey(apiKey);
  if (service && (provider || isSameDestination(baseURL, DEFAULT_BASE_URL))) return findRuntimeProvider(service)?.defaultBaseURL;
  return provider ? undefined : baseURL;
}

/**
 * The only way to save a key, an address, or the settings of a provider that
 * come with one: together or not at all. An error leaves what was there. The
 * previous key stays tied to its own address, and never stays in clear.
 * `isDefaultModel`: nobody asked for the model of `choice`, so what it replaces is said.
 */
export function saveProvider(choice: Partial<UserSettings>, apiKey?: string, isDefaultModel = false): void {
  const settings = getSettingsManager();
  const credentials = getCredentialManager();
  // A provider run as a program (`claude-cli://local`) has no address to save.
  const { baseURL: address, ...rest } = choice;
  const baseURL = address && !/^[a-z]+-cli:\/\//.test(address) ? normalizeBaseURL(address) : undefined;
  credentials.clearCache(); // Another process may have saved one.
  const connection = chosenConnection(); // Before the new key: it may be what chose it.
  const previous = { key: credentials.getStoredApiKey(), address: credentials.getStoredApiKeyAddress() };
  const clearKey = settings.getUserSetting('apiKey');
  const saved = readSavedKey();

  const isTied = Boolean(previous.key && previous.address);
  const key = apiKey || (isTied ? undefined : saved.apiKey);
  if (key) credentials.setApiKey(key, apiKey ? baseURL || saved.baseURL : saved.keyBaseURL);
  const update = { ...rest, ...(baseURL ? { baseURL } : {}), ...(clearKey ? { apiKey: undefined } : {}) };
  // Without a provider, an address replaces the previous named runtime unless it is its own,
  // and so does a key when that runtime is a program: it has no use for one.
  const isElsewhere = baseURL ? !isSameDestination(baseURL, saved.baseURL) : Boolean(apiKey) && !saved.baseURL;
  if (isElsewhere) update.provider = choice.provider;
  const before = settings.readUserSettingsIfPresent({ preserveMissingModelFields: true });
  const { models, removed } = modelsAfter(before, update, choice, connection, isDefaultModel);
  Object.assign(update, models);
  if (Object.keys(update).length === 0) return;
  try {
    settings.saveUserSettings(update);
  } catch (error) {
    if (key) restoreKey(key, previous);
    throw error;
  }
  if (removed) {
    logger.warn(`The saved model ${removed} is removed: no provider was chosen for it, and another provider or address does not inherit a model. `
      + `Name it with -m ${removed}, or with "buddy provider use <provider> -m ${removed}".`);
  }
}

/**
 * The models when the connection changes: the new one takes its entry with it, and
 * the previous provider keeps its own. A new address does not inherit its model.
 * A model saved for nobody is kept for the connection the user had chosen, when
 * that one serves it; else it is removed, and `removed` names it.
 */
function modelsAfter(
  before: UserSettings | undefined,
  update: Partial<UserSettings>,
  choice: Partial<UserSettings>,
  connection: string | undefined,
  isDefaultModel: boolean,
): { models: Partial<UserSettings>; removed?: string } {
  const after = { ...before, ...update };
  const target = savedConnection(after);
  let kept = choice.providerModels ? {} : update.model && target ? keepModel(before, target, update.model) : {};
  const previous = savedUserModel(before);
  if (!previous) return { models: kept };
  const next = savedOwner(after);
  let owner = previous.provider;
  if (owner) {
    if (isSameProvider(owner, next)) return { models: kept };
  } else {
    // Without a new owner, nothing sends it anywhere it did not already go.
    if (!next || isSameProvider(savedOwner(before) ?? connection, next)) return { models: kept };
    if (connection && servesProvider(previous, connection)) owner = connection;
  }
  // A default was never chosen.
  if (owner && previous.model !== findRuntimeProvider(owner)?.defaultModel) {
    kept = keepModel({ ...after, ...kept }, owner, previous.model, true);
  }
  if (update.model) {
    const isLost = isDefaultModel && !owner && update.model !== previous.model;
    return { models: kept, ...(isLost ? { removed: previous.model } : {}) };
  }
  return { models: { ...kept, model: undefined, defaultModel: undefined }, ...(owner ? {} : { removed: previous.model }) };
}

/** Best effort, and only over the key just written: another process may have saved its own since. */
function restoreKey(written: string, previous: { key?: string; address?: string }): void {
  const credentials = getCredentialManager();
  try {
    credentials.clearCache();
    if (credentials.getStoredApiKey() !== written) return;
    if (previous.key) credentials.setApiKey(previous.key, previous.address);
    else credentials.deleteCredential('apiKey');
  } catch (error) {
    logger.warn('The previous API key could not be put back; save it again.', { error: String(error) });
  }
}

/**
 * Save what the command line gave. `address`: the one it names; `usedAddress`: the
 * one of this run (profile, environment). Returns why nothing was saved, if so.
 */
export function saveKeyAndAddress(apiKey: string | undefined, address: string | undefined, usedAddress = address): string | undefined {
  const saved = readSavedKey();
  if (!address) {
    const isEmpty = !saved.apiKey && !getSettingsManager().getSavedProvider() && isSameDestination(saved.baseURL, DEFAULT_BASE_URL);
    if (!usedAddress || (!isEmpty && !isSameDestination(usedAddress, saved.baseURL))) {
      return `API key not saved: it is used at ${usedAddress}, and ${saved.baseURL ? `the saved address is ${saved.baseURL}` : 'no address is saved'}. Pass --base-url with --api-key to save both.`;
    }
    address = usedAddress;
  }
  if (!apiKey && saved.apiKey && !isSameDestination(saved.keyBaseURL, address)) {
    return 'Base URL not saved: the saved API key belongs to another address. Pass --api-key with --base-url to save both.';
  }
  saveProvider({ baseURL: address }, apiKey);
  return undefined;
}
