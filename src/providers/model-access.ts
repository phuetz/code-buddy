/**
 * The one place that decides which key goes to which address.
 *
 * A key belongs to a service. It is used, in this order: when the user gives it
 * (`-k`), when the user writes its provider next to the address, when the address
 * is the one of its service, when it was saved with that address. A server of the
 * user needs none and gets a placeholder. Otherwise there is no key: nothing is
 * sent, and `refusal` says why when the user can do something about it.
 *
 * The callers collect what they know (`launch-connection.ts`); this decides.
 */
import type { SavedKey } from '../config/saved-key.js';
import { chatGptLoginFor, isSameDestination, placeholderFor, serviceKeyAt } from './key-destination.js';
import { findRuntimeProvider, resolveProviderFromCatalog } from './provider-catalog.js';

export interface ModelAccess {
  provider?: string;
  model?: string;
  baseURL?: string;
  /** Absent when no key may go to this address. */
  apiKey?: string;
  source: 'command-line' | 'declared' | 'service' | 'saved' | 'local' | 'none';
  /** What to tell the user who named an address or a provider without a key. */
  refusal?: string;
}

/** A key or a login with the address it is for. */
export interface FoundConnection {
  provider?: string;
  apiKey: string;
  baseURL?: string;
}

export interface ModelAccessRequest {
  /** A model someone chose. A default inherited from another service is not one. */
  model?: string;
  /** `-k` and `--base-url`. */
  flags?: { apiKey?: string; baseURL?: string };
  /** What an alias, a profile or the configuration file of the user writes. */
  named?: { provider?: string; baseURL?: string };
  /** The connection found first on the machine. */
  found?: FoundConnection | null;
  /** A subscription of the provider the user names, when another connection is found first. */
  login?: FoundConnection;
  saved?: SavedKey;
  env?: NodeJS.ProcessEnv;
}

export function resolveModelAccess(request: ModelAccessRequest): ModelAccess {
  const { model, flags = {}, named = {}, found, login, saved = {}, env = process.env } = request;
  const declared = named.provider ? declaredProvider(named.provider, named.baseURL, env) : undefined;
  const asked = flags.baseURL || declared?.baseURL || named.baseURL;
  const baseURL = asked || found?.baseURL || env.GROK_BASE_URL?.trim() || saved.baseURL;
  const access = (source: ModelAccess['source'], apiKey?: string, provider?: string): ModelAccess => ({
    source,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(apiKey ? { apiKey } : {}),
  });

  const isDeclared = declared !== undefined && (!flags.baseURL || isSameDestination(flags.baseURL, declared.baseURL));
  const isHere = (known: FoundConnection | null | undefined): known is FoundConnection => Boolean(known?.apiKey)
    && (!asked || isSameDestination(known?.baseURL, asked))
    && (!isDeclared || (declared.id !== undefined && findRuntimeProvider(known?.provider)?.id === declared.id));
  if (flags.apiKey) return access('command-line', flags.apiKey, isDeclared ? named.provider : isHere(found) ? found.provider : undefined);
  if (isDeclared && declared.apiKey) return access('declared', declared.apiKey, named.provider);
  const known = [found, login].find(isHere);
  if (known) return access('service', known.apiKey, known.provider);
  if (baseURL && !isDeclared) {
    const chatgpt = chatGptLoginFor(baseURL);
    if (chatgpt) return access('service', chatgpt, 'chatgpt');
    const owner = serviceKeyAt(baseURL, env);
    if (owner) return access('service', owner.apiKey, owner.provider);
  }
  if (saved.apiKey && isSameDestination(saved.keyBaseURL, baseURL)) {
    return access('saved', saved.apiKey, isDeclared ? named.provider : undefined);
  }
  if (baseURL && !isDeclared && model) {
    const placeholder = placeholderFor(baseURL, env);
    if (placeholder) return access('local', placeholder);
  }
  // Without an address, only a key that stays behind has something to explain.
  if (!asked && !isDeclared && !saved.apiKey) return access('none');
  return {
    ...access('none', undefined, isDeclared ? named.provider : undefined),
    refusal: missingKeyMessage(baseURL, saved, isDeclared ? named : {}),
  };
}

/**
 * The provider a user writes, with its address and its key. A subscription has no
 * key, only a marker that sends the request to its own service: it has nothing to
 * give to another address.
 */
function declaredProvider(name: string, writtenURL: string | undefined, env: NodeJS.ProcessEnv): { id?: string; baseURL?: string; apiKey?: string } {
  const provider = resolveProviderFromCatalog({ env, providerOverride: name, hasChatGptOAuth: false });
  const entry = findRuntimeProvider(name);
  const ownURL = provider?.baseURL ?? entry?.defaultBaseURL;
  const baseURL = writtenURL || ownURL;
  let apiKey = provider?.apiKey.trim();
  if (isSubscription(name)) {
    apiKey = isSameDestination(ownURL, baseURL) ? apiKey || (baseURL && chatGptLoginFor(baseURL)) : undefined;
  }
  return { ...(entry ? { id: entry.id } : {}), baseURL, ...(apiKey ? { apiKey } : {}) };
}

function isSubscription(provider: string): boolean {
  return ['oauth', 'none'].includes(findRuntimeProvider(provider)?.authMode ?? '');
}

function missingKeyMessage(baseURL: string | undefined, saved: SavedKey, named: { provider?: string; baseURL?: string }): string {
  const { provider } = named;
  const target = provider ? `the provider "${provider}"${named.baseURL ? ` at ${named.baseURL}` : ''}` : baseURL;
  if (provider && isSubscription(provider)) {
    return [
      `No login for ${target}, so nothing was sent.`,
      'This provider is a subscription: it has no key, and it only works at its own address.',
      named.baseURL ? 'Remove `baseURL` from the profile, or name the provider of that address.' : 'Run `buddy login`, then try again.',
    ].join('\n');
  }
  return [
    `No key for ${target}, so nothing was sent.`,
    'A key or a login found on this machine is only used with its own service.',
    ...(saved.apiKey && !saved.keyBaseURL
      ? ['A key is saved on this machine without the address it was saved for, so it is not sent. Type it once more: `buddy onboard` for a known provider, or --save-settings with --base-url and -k.']
      : []),
    'Add -k <key>. Only a local or private address (localhost, a private IP, .local, .lan) needs none, with a model named by -m; for another server of yours without a key, use -k local.',
    'An alias or a profile can write `provider` next to its address, to use the key of that provider there.',
    'Without an address, `buddy onboard` configures a provider.',
  ].join('\n');
}
