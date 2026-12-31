/**
 * One rule for provider keys: a key is only sent to the address it was
 * resolved for. When the address changes (`--base-url`, `--profile`, a model
 * alias, an auxiliary override), the key must be resolved again for the new
 * address. A local runtime gets a placeholder; anything else is refused.
 */
import { LOCAL_RUNTIME_KEY, isLocalOnly, isLoopbackHostOrAddress, isRelayPort } from './model-egress.js';
import { pairedKey, isLocalRuntimeURL, parseRuntimeURL as parse, isSameDestination } from '../utils/base-url.js';
export { isSameDestination } from '../utils/base-url.js';
import { hasCodexCredentials } from './codex-oauth.js';
import {
  findRuntimeProvider,
  getDirectRuntimeProviderCatalog,
  resolveProviderFromCatalog,
  type RuntimeProviderCatalogEntry,
} from './provider-catalog.js';

type EnvLike = Record<string, string | undefined>;

export { LOCAL_RUNTIME_KEY };

const LOCAL_RUNTIME_PORTS = new Set(['11434', '1234']);

export interface KeyWithAddress {
  apiKey?: string;
  baseURL?: string;
}

function resolveEntry(entry: RuntimeProviderCatalogEntry, env: EnvLike) {
  return resolveProviderFromCatalog({ providerOverride: entry.id, env, hasChatGptOAuth: false });
}

function envKeys(entry: RuntimeProviderCatalogEntry, env: EnvLike): string[] {
  return entry.apiKeyEnvKeys.map((name) => env[name]?.trim()).filter((value): value is string => Boolean(value));
}

/**
 * True when inference stays on the user's machines: loopback, private network,
 * or a runtime the user declared (`OLLAMA_HOST`, `LMSTUDIO_BASE_URL`, …).
 * OmniRoute listens locally but forwards to cloud providers.
 */
export function isLocalDestination(baseURL: string | undefined, env: EnvLike = process.env): boolean {
  const url = parse(baseURL);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return false;
  if (isLocalOnly(env) && isLoopbackHostOrAddress(url.hostname) && isRelayPort(Number(url.port || (url.protocol === 'https:' ? 443 : 80)), env)) return false;
  const locals = getDirectRuntimeProviderCatalog().filter((entry) => entry.authMode === 'local');
  const address = (entry: RuntimeProviderCatalogEntry) => resolveEntry(entry, env)?.baseURL;
  if (locals.some((entry) => entry.id === 'omniroute' && isSameDestination(address(entry), baseURL))) return false;
  return isLocalRuntimeURL(baseURL) || locals.some((entry) => entry.id !== 'omniroute'
    && entry.baseUrlEnvKeys.some((name) => env[name]?.trim()) && isSameDestination(address(entry), baseURL));
}

/** The ChatGPT login has no key: its marker is valid for the exact ChatGPT address only. */
export function chatGptLoginFor(baseURL: string): string | undefined {
  const entry = findRuntimeProvider('chatgpt');
  const path = (url: string | undefined) => parse(url)?.pathname.replace(/\/+$/, '');
  return entry && isSameDestination(entry.defaultBaseURL, baseURL) && path(entry.defaultBaseURL) === path(baseURL)
    && hasCodexCredentials() ? entry.apiKeyPlaceholder : undefined;
}

/**
 * Key allowed for `baseURL`, or undefined when none was resolved for it.
 * `known` lists keys already resolved, each with its own address.
 */
export function resolveKeyForDestination(
  baseURL: string,
  known: readonly KeyWithAddress[] = [],
  env: EnvLike = process.env,
): string | undefined {
  for (const stored of known) {
    const key = pairedKey(baseURL, stored);
    if (key) return key;
  }
  return chatGptLoginFor(baseURL) ?? serviceKeyAt(baseURL, env)?.apiKey ?? placeholderFor(baseURL, env);
}

function entriesAt(baseURL: string, env: EnvLike): RuntimeProviderCatalogEntry[] {
  return getDirectRuntimeProviderCatalog()
    .filter((entry) => isSameDestination(resolveEntry(entry, env)?.baseURL, baseURL));
}

/** The environment key of the service at this address, whatever provider is found first. */
export function serviceKeyAt(baseURL: string, env: EnvLike = process.env): { provider: string; apiKey: string } | undefined {
  for (const entry of entriesAt(baseURL, env)) {
    const apiKey = envKeys(entry, env)[0];
    if (apiKey) return { provider: entry.id, apiKey };
  }
  return undefined;
}

/** What a server of the user gets instead of a key; undefined for any other address. */
export function placeholderFor(baseURL: string, env: EnvLike = process.env): string | undefined {
  if (!isLocalDestination(baseURL, env) && !LOCAL_RUNTIME_PORTS.has(parse(baseURL)?.port ?? '')) return undefined;
  return entriesAt(baseURL, env).find((entry) => entry.authMode === 'local')?.apiKeyPlaceholder || LOCAL_RUNTIME_KEY;
}

/** Address a provider key of the environment belongs to, when one is known. */
export function addressOfKey(apiKey: string, env: EnvLike = process.env): string | undefined {
  const key = apiKey.trim();
  const entry = getDirectRuntimeProviderCatalog().find((item) => envKeys(item, env).includes(key));
  return entry ? resolveEntry(entry, env)?.baseURL : undefined;
}
