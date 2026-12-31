export type EnvLike = Record<string, string | undefined>;

export function isTruthyEnv(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

export function isLocalOnly(env: EnvLike = process.env): boolean {
  return isTruthyEnv(env.CODEBUDDY_LOCAL_ONLY) || isTruthyEnv(env.CODEBUDDY_LLM_LOCAL_ONLY);
}

/** Placeholder accepted by local runtimes that require a nonempty key. */
export const LOCAL_RUNTIME_KEY = 'local';

export type ModelEgress = 'local' | 'lan' | 'cloud';

/**
 * Providers whose PROCESS/endpoint is local but whose inference is not: the
 * subscription CLIs (child process on the box, model in the cloud) and the
 * OmniRoute gateway (loopback proxy that fans out to cloud free tiers).
 */
const CLOUD_SUBPROCESS_PROVIDERS = new Set([
  'agy-cli',
  'claude-cli',
  'gemini-cli',
  'chatgpt',
  'chatgpt-oauth',
  'grok-oauth',
  'omniroute',
]);

/** Loopback only. A private network address still leaves the computer. */
export function isLoopbackHostOrAddress(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(host);
}

/** The relay can listen on any loopback alias and serve multiple paths. */
export function isRelayPort(port: number, env: EnvLike = process.env): boolean {
  if (port === 20128) return true;
  const configured = env.OMNIROUTE_BASE_URL?.trim();
  if (!configured) return false;
  try {
    const url = new URL(configured.includes('://') ? configured : 'http://' + configured);
    return isLoopbackHostOrAddress(url.hostname) && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === port;
  } catch { return false; }
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254);
}

/**
 * Classify the real inference destination. A cloud subscription CLI remains
 * cloud even though its child process runs on the local machine.
 */
export function classifyModelEgress(
  baseURL: string | undefined,
  providerIsLocal: boolean,
): ModelEgress {
  if (!providerIsLocal) return 'cloud';
  if (!baseURL) return 'local';
  try {
    const hostname = new URL(baseURL).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (isLoopbackHostOrAddress(hostname)) {
      return 'local';
    }
    if (
      isPrivateIpv4(hostname) ||
      /^(?:f[cd]|fe80)[\da-f]*:/.test(hostname) ||
      hostname.endsWith('.local') ||
      hostname === 'host.docker.internal' ||
      !/[.:]/.test(hostname)
    ) {
      return 'lan';
    }
    return 'cloud';
  } catch {
    return 'cloud';
  }
}

/** Provider-aware guard for CLIs whose process is local but inference is not. */
export function classifyProviderModelEgress(
  provider: string | undefined,
  baseURL: string | undefined,
  providerIsLocal: boolean,
): ModelEgress {
  const normalized = provider?.trim().toLowerCase().replace(/_/g, '-');
  if (normalized && CLOUD_SUBPROCESS_PROVIDERS.has(normalized)) return 'cloud';
  return classifyModelEgress(baseURL, providerIsLocal);
}

/** Nothing may be sent: the message says what to set. */
export class EndpointRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointRefusedError';
  }
}

/** Refused before dispatch. A redirect refusal, in contrast, follows a request. */
export class BeforeSendError extends EndpointRefusedError {}

export function isOnDeviceAddress(address: string, provider?: string, env: EnvLike = process.env): boolean {
  if (!/^(?:https?|wss?):\/\//i.test(address) || classifyProviderModelEgress(provider, address, true) !== 'local') return false;
  const url = new URL(address);
  const port = Number(url.port || (/^(https|wss):$/.test(url.protocol) ? 443 : 80));
  return !isRelayPort(port) && (env === process.env || !isRelayPort(port, env));
}

// Only for product-selected operations, never for a user/agent shell command.
export function checkAutomaticNetwork(operation: string, env?: EnvLike): void {
  if (isLocalOnly() || (env && isLocalOnly(env))) throw new EndpointRefusedError(`Local-only mode refuses ${operation}`);
}

export function checkRequestAddress(address: string, provider?: string): void {
  if (!isLocalOnly()) return;
  if (!isOnDeviceAddress(address, provider)) {
    throw new BeforeSendError('Local-only mode requires a service on this computer');
  }
}

/** All model HTTP transports, including injected SDK transports, check the final URL. */
/* eslint-disable no-redeclare -- preserve the signatures of injected transports */
export function guardedModelFetch(transport?: typeof fetch): typeof fetch;
export function guardedModelFetch<T extends { status?: number }, I>(transport: (url: string, init: I) => Promise<T>): (url: string, init: I) => Promise<T>;
export function guardedModelFetch(transport: unknown = globalThis.fetch): unknown {
  /* eslint-enable no-redeclare */
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    checkRequestAddress(typeof input === 'string' ? input : 'url' in input ? input.url : input.href);
    requestScope?.getStore()?.();
    // Node's 'error' mode hides the status behind a generic network failure.
    // Never let fetch follow Location, even on the same origin or for an SDK.
    const response = await (transport as typeof fetch)(input, { ...init, redirect: 'manual' });
    if (response.type === 'opaqueredirect') {
      throw new EndpointRefusedError('Model endpoint redirect refused');
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      try { await response.body?.cancel(); } catch { /* The HTTP status is still known. */ }
      // Only explicit manual probes get a non-OK response. Strip the body,
      // Location and all other server-controlled metadata before returning it.
      if (init?.redirect === 'manual') return new Response(null, { status: response.status });
      throw new EndpointRefusedError(`Model endpoint redirect refused (HTTP ${response.status})`);
    }
    return response;
  };
}

/** Keep integration redirect behaviour unchanged outside local-only mode. */
export function integrationFetch(transport: typeof fetch): typeof fetch {
  return isLocalOnly() ? guardedModelFetch(transport) : transport;
}

// The shared address helpers also run in the browser. Load Node's request
// scope only for an explicitly budgeted comparison, never patch global fetch.
let requestScope: import('node:async_hooks').AsyncLocalStorage<() => void> | undefined;
export function inSingleModelRequest(): boolean {
  return requestScope?.getStore() !== undefined;
}

export async function withSingleModelRequest<T>(onSend: () => void, run: () => Promise<T>): Promise<T> {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  requestScope ??= new AsyncLocalStorage<() => void>();
  let sent = false;
  return requestScope.run(() => {
    if (sent) throw new BeforeSendError('Comparison request already sent');
    sent = true;
    onSend();
  }, run);
}

export const modelFetch: typeof fetch = (input, init) => guardedModelFetch()(input, init);
