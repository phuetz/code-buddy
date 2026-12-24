/**
 * Which provider a saved model is for: one rule for every reader and writer. A
 * model chosen for a provider serves that provider only; a model named alone goes
 * where its family fits. A model named for the launch or the command never comes
 * here: it is always accepted.
 */
import {
  FIRST_PARTY_PROVIDERS, isModelCompatibleWithProvider, mayBeChatGptModel, modelVendor, OLLAMA_SIZE_TAG, OPEN_MODEL_HOSTS,
} from '../providers/model-provider-compat.js';
import { findRuntimeProvider, findRuntimeProviderByBaseURL, savedProviderAddress } from '../providers/provider-catalog.js';
import { DEFAULT_BASE_URL, isSameDestination } from '../utils/base-url.js';
import { FALLBACK_MODEL } from './model-fallbacks.js';

type Env = Record<string, string | undefined>;

export interface OwnedModel {
  model: string;
  /** The provider it was chosen for, when one is known. */
  provider?: string;
  /** That provider is written next to it: a choice, never what an older version left there. */
  isChoice?: boolean;
}

/** The models of the user settings, with the connection they were saved with. */
export interface SavedModels {
  provider?: string;
  baseURL?: string;
  model?: string;
  defaultModel?: string;
  providerModels?: Record<string, string>;
}

/** The provider of a server that nobody knows: its models are for no other one. */
export const UNKNOWN_SERVER = 'custom';

const idOf = (provider: string | undefined) => findRuntimeProvider(provider)?.id ?? provider;

/** Aliases (`lm-studio`, `claude`) name the same provider. */
export function isSameProvider(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b) && idOf(a) === idOf(b);
}

export function servesProvider({ model, provider: owner, isChoice }: OwnedModel, provider: string | undefined, env: Env = process.env): boolean {
  const id = idOf(provider);
  if (!id) return true; // Sent to nobody.
  if (!owner) return fitsAlone(model, id, env);
  if (!isSameProvider(owner, id)) return false;
  if (isChoice) return true;
  // Older versions wrote the model of any session next to the saved provider: only a name that fits
  // is trusted. Any tag may exist on a local server, except the default they wrote there.
  if (findRuntimeProvider(id)?.authMode === 'local') return model !== FALLBACK_MODEL;
  return isBareClaude(model, id) || fitsAlone(model, id, env);
}

/** The program knows the names of its vendor without their prefix. */
const isBareClaude = (model: string, id: string) => id === 'claude-cli' && !OLLAMA_SIZE_TAG.test(model)
  && [undefined, 'anthropic'].includes(modelVendor(model));

const fits = (model: string, id: string) => id === 'chatgpt' ? mayBeChatGptModel(model) : isModelCompatibleWithProvider(model, id);

/** Its own API, without a proxy in its place: at `address`, or else set by the environment. */
function isVendorItself(id: string, env: Env, address?: string): boolean {
  const entry = findRuntimeProvider(id);
  // A program (`agy-cli://local`) has no address that a proxy could take.
  const used = /^https?:/i.test(address ?? '') ? address : undefined;
  const isElsewhere = entry && (used ? [used] : entry.baseUrlEnvKeys.map(key => env[key]))
    .some(url => url?.trim() && !isSameDestination(url, entry.defaultBaseURL));
  return !isElsewhere && (id === 'agy-cli' || (FIRST_PARTY_PROVIDERS.has(id) && !OPEN_MODEL_HOSTS.has(id)));
}

/** A name without an owner: its family, or an Ollama tag, says where it goes. */
function fitsAlone(model: string, id: string, env: Env, address?: string): boolean {
  if (isVendorItself(id, env, address) && OLLAMA_SIZE_TAG.test(model)) return false;
  if (id === 'agy-cli' && ['openai', 'grok'].includes(modelVendor(model) ?? '')) return false;
  return fits(model, id);
}

/**
 * What to say to someone who chooses `model` for `provider`, when its name is the
 * one of another family or is not in the list known here. It is never a refusal:
 * a model that comes out tomorrow works without any file to edit.
 */
export function choiceWarning(
  model: string,
  provider: string | undefined,
  listed: readonly string[] = [],
  env: Env = process.env,
  address?: string,
): string | undefined {
  const entry = findRuntimeProvider(provider);
  if (!entry || entry.id === UNKNOWN_SERVER) return undefined;
  const isListed = listed.some(id => id.toLowerCase() === model.toLowerCase());
  const vendor = modelVendor(model);
  const isLocal = entry.authMode === 'local';
  const isForeign = !isListed && (isLocal || isVendorItself(entry.id, env, address) || entry.id === 'claude-cli') && (vendor
    ? !isBareClaude(model, entry.id) && !fitsAlone(model, entry.id, env, address)
    : !isLocal && OLLAMA_SIZE_TAG.test(model));
  if (isForeign) {
    const owner = vendor ? findRuntimeProvider(vendor)?.label ?? vendor : 'Ollama';
    return `${model} looks like a model of ${owner}, not of ${entry.label}. It is sent as it is, and ${entry.label} may refuse it.`;
  }
  return !isLocal && listed.length > 0 && !isListed
    ? `${model} is not in the list of ${entry.label} known here. It is sent as it is, and ${entry.label} may refuse it.` : undefined;
}

/** Named alone, it still has a home: the vendor of its family, or an Ollama. */
const hasFamily = (model: string) => modelVendor(model) !== undefined || OLLAMA_SIZE_TAG.test(model);

/**
 * Whether a choice made for `provider` takes the place of `current`: it does when
 * `current` would answer there in its stead. For a server that nobody knows, only
 * its own model or one that belongs to nobody is replaced.
 */
export function isReplaceable(current: OwnedModel | undefined, provider: string | undefined): boolean {
  if (!current) return true;
  const isKnown = Boolean(provider) && idOf(provider) !== UNKNOWN_SERVER;
  if (!isKnown && !current.provider) return !hasFamily(current.model);
  return Boolean(provider) && servesProvider(current, provider);
}

/**
 * The owner of the saved model: the provider written with it, else the one of the
 * address it was typed with. Older versions wrote the xAI address by default: alone,
 * it says nothing.
 */
export function savedOwner(saved: SavedModels | undefined): string | undefined {
  if (saved?.provider) return saved.provider;
  return isSameDestination(saved?.baseURL, DEFAULT_BASE_URL) ? undefined : savedConnection(saved);
}

/**
 * The saved model with its owner. A name that cannot be the one of its owner was left
 * there by a session on another provider (before 2.4.0): it belongs to nobody. An
 * entry kept for this provider, or an address that is not the one of the vendor, says
 * that it was chosen.
 */
export function savedUserModel(saved: SavedModels | undefined, env: Env = process.env): OwnedModel | undefined {
  const model = saved?.model || saved?.defaultModel;
  if (!model) return undefined;
  const owner = savedOwner(saved);
  const entry = findRuntimeProvider(owner);
  const address = savedProviderAddress(owner, saved?.baseURL);
  const isProxy = entry !== undefined && entry.authMode !== 'local' && address !== undefined
    && ![entry.defaultBaseURL, DEFAULT_BASE_URL].some(known => isSameDestination(address, known));
  const user: OwnedModel = { model, provider: owner, isChoice: isProxy || (entry !== undefined && saved?.providerModels?.[entry.id] === model) };
  return owner && !servesProvider(user, owner, env) ? { model } : user;
}

/** The provider of the saved connection: the one written, else the one its address names. */
export function savedConnection(saved: SavedModels | undefined): string | undefined {
  if (saved?.provider) return saved.provider;
  return saved?.baseURL ? findRuntimeProviderByBaseURL(saved.baseURL)?.id ?? UNKNOWN_SERVER : undefined;
}

/**
 * The provider that answers at an address: the one this terminal sets there, the one
 * the user saved with it, the one whose address it is by default, else an unknown server.
 */
export function providerAt(address: string | undefined, saved: SavedModels | undefined, env: Env = process.env): string {
  const known = findRuntimeProviderByBaseURL(address, env);
  const isSetHere = known?.baseUrlEnvKeys.some(key => env[key]?.trim());
  // Older versions wrote the xAI address next to any provider.
  const isSaved = !isSetHere && isSameDestination(address, saved?.baseURL) && !isSameDestination(address, DEFAULT_BASE_URL);
  return (isSaved && savedOwner(saved)) || known?.id || UNKNOWN_SERVER;
}

/**
 * The entry of `model` among the ones kept by provider: always next to another
 * provider, else to replace an old entry, which would come back later, or for a name
 * that would pass for one left by a session on another provider.
 */
export function keepModel(saved: SavedModels | undefined, provider: string, model: string, isOther = false): Pick<SavedModels, 'providerModels'> {
  const id = idOf(provider) ?? provider;
  return isOther || saved?.providerModels?.[id] !== undefined || !servesProvider({ model, provider: id }, id)
    ? { providerModels: { ...saved?.providerModels, [id]: model } } : {};
}

/** What the user settings become when `model` is chosen for `provider`: the saved model when it is its own, else an entry. */
export function withModel(saved: SavedModels | undefined, provider: string, model: string): Pick<SavedModels, 'model' | 'providerModels'> {
  const isOwn = isSameProvider(savedOwner(saved), provider);
  return { ...(isOwn ? { model } : {}), ...keepModel(saved, provider, model, !isOwn) };
}

/**
 * The saved model that may answer on `active`: the one of the approved project,
 * then the one of the user for this provider. Without `active`, on the saved connection.
 * A server that nobody knows gets a model of a known family, named alone by the
 * project, only when none was chosen for it.
 */
export function chooseSavedModel(project: OwnedModel | undefined, saved: SavedModels | undefined, active?: string, env: Env = process.env): OwnedModel | undefined {
  const target = active ?? savedConnection(saved);
  const id = idOf(target);
  const user = savedUserModel(saved, env);
  const own = id ? saved?.providerModels?.[id] : undefined;
  const kept = own ? { model: own, provider: id, isChoice: true } : undefined;
  const choices: Array<OwnedModel | undefined> = [project, ...(isSameProvider(user?.provider, id) ? [user, kept] : [kept, user])];
  const serving = choices.filter((choice): choice is OwnedModel => choice !== undefined && servesProvider(choice, target, env));
  const isGuest = id === UNKNOWN_SERVER && project && !project.provider && hasFamily(project.model);
  return (isGuest && serving.find(choice => choice.provider)) || serving[0];
}
