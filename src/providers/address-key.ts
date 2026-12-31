/**
 * The one place that decides which key goes to which address, and whether an
 * address may be used in local-only mode.
 *
 * A key belongs to a service. It is used, in this order: when the user writes it
 * next to the address, when the address is the one of the service it was found
 * with, when the address is the one of a service configured on this machine. A
 * server of the user (this computer or its private network) needs none and gets a
 * placeholder. Otherwise there is no key, and nothing is sent.
 *
 * In local-only mode the ADDRESS decides, never the name of the provider: this
 * computer only. A `.local` name or a private address leaves the machine.
 */
import { resolveKeyForDestination, isLocalDestination } from './key-destination.js';
import { BeforeSendError, isLocalOnly, isOnDeviceAddress, type EnvLike } from './model-egress.js';
export { EndpointRefusedError, guardedModelFetch, isLocalOnly, isTruthyEnv, type EnvLike } from './model-egress.js';

export interface AddressKeySources {
  /** Key written by the user for this very address. */
  explicit?: string | undefined;
  /** Key found with a service, and the address of that service. */
  found?: { apiKey?: string | undefined; baseURL?: string | undefined } | null;
  env?: EnvLike;
}

/** Key to send to this address, or `undefined`: never the key of another service. */
export function keyForAddress(baseURL: string, sources: AddressKeySources = {}): string | undefined {
  const { explicit, found, env = process.env } = sources;
  return explicit?.trim() || resolveKeyForDestination(baseURL, found ? [found] : [], env);
}

/** {@link keyForAddress}, or an error naming the setting that gives this address its key. */
export function requireKeyForAddress(
  baseURL: string,
  purpose: string,
  setting: string,
  sources: AddressKeySources = {},
): string {
  assertAddressAllowed(undefined, baseURL, purpose, sources.env);
  const key = keyForAddress(baseURL, sources);
  if (key) return key;
  throw new BeforeSendError(missingKeyMessage(baseURL, purpose, setting));
}

export function missingKeyMessage(baseURL: string, purpose: string, setting: string): string {
  return `No key for ${baseURL}, so ${purpose} sent nothing. A key is only used with its own service: ` +
    `set ${setting} for this address.`;
}

/** True when the request stays on this computer. The provider only matters for a local relay to a cloud. */
export function isOnThisComputer(provider: string | undefined, baseURL: string | undefined): boolean {
  return !!baseURL && isOnDeviceAddress(baseURL, provider) && isLocalDestination(baseURL);
}

export function localOnlyMessage(baseURL: string | undefined, purpose: string): string {
  return `Local-only mode is on and ${baseURL ?? 'this service'} is not on this computer, so ${purpose} sent nothing. ` +
    'Only localhost, 127.0.0.0/8 and ::1 are accepted: a .local name or a private address leaves the machine. ' +
    'Use a model served on this computer (for example Ollama), or unset CODEBUDDY_LOCAL_ONLY.';
}

/** Local-only mode: throws unless the address is on this computer. */
export function assertAddressAllowed(
  provider: string | undefined,
  baseURL: string | undefined,
  purpose: string,
  env: EnvLike = process.env,
): void {
  if ((isLocalOnly(env) || isLocalOnly()) && !isOnThisComputer(provider, baseURL)) {
    throw new BeforeSendError(localOnlyMessage(baseURL, purpose));
  }
}
