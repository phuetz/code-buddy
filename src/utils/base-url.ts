export const DEFAULT_BASE_URL = 'https://api.x.ai/v1';

export function normalizeBaseURL(input: string): string {
  if (typeof input !== 'string') {
    throw new Error('Base URL must be a string');
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new Error('Base URL cannot be empty or whitespace only');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Base URL must be a valid URL');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Base URL must start with http:// or https://');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not contain credentials');
  }

  if (parsed.search || parsed.hash) {
    throw new Error('Base URL must not include query parameters or fragments');
  }

  return parsed.toString().replace(/\/$/, '');
}

export function normalizeLocalV1BaseURL(value: string): string {
  const base = value.trim().replace(/\/+$/, '');
  const url = /^https?:\/\//i.test(base) ? base : `http://${base}`;
  return /\/v1$/i.test(url) ? url : `${url}/v1`;
}

export function parseRuntimeURL(url: string | undefined): URL | null {
  const raw = url?.trim();
  if (!raw) return null;
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  } catch {
    return null;
  }
}

/** `localhost`, `127.x.x.x` and `::1` name this machine. */
function hostName(url: URL): string {
  const name = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return /^(?:localhost|127(?:\.\d+){3}|::1|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(name) ? 'localhost' : name;
}

/** End of a path that only selects a version of the same API: `/v1`, `/v1beta`, `/v4`. */
const API_VERSION = /\/v\d+(?:alpha|beta)?$/;
/** Hosts that serve one account under other ends of path too. */
const OTHER_ENDS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  // The same API in the OpenAI format.
  [/^generativelanguage\.googleapis\.com$|^api\.deepinfra\.com$/, /\/openai$/],
  [/^api\.deepseek\.com$/, /\/beta$/],
  // The name of an Azure resource is in its host.
  [/\.openai\.azure\.com$/, /\/openai(?:\/deployments\/[^/]+)?$/],
];

/** The path that names a service on its host: two services of a gateway have their own keys. */
function servicePath(url: URL): string {
  const withoutVersion = url.pathname.replace(/\/+$/, '').replace(API_VERSION, '');
  const host = hostName(url);
  const end = OTHER_ENDS.find(([hosts]) => hosts.test(host))?.[1]
    // Ollama and Lemonade answer under `/api` and beside it.
    ?? (isLocalRuntimeURL(url.href) ? /^\/api$/ : undefined);
  return end ? withoutVersion.replace(end, '').replace(API_VERSION, '') : withoutVersion;
}

/** Same scheme, host, port and service. */
export function isSameDestination(a: string | undefined, b: string | undefined): boolean {
  const left = parseRuntimeURL(a);
  const right = parseRuntimeURL(b);
  return Boolean(left && right && left.protocol === right.protocol && left.port === right.port
    && hostName(left) === hostName(right) && servicePath(left) === servicePath(right));
}

function isPrivateIPv4(hostname: string): boolean {
  const parts = hostname.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 10
    || a === 127
    || (a === 172 && b !== undefined && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b !== undefined && b >= 64 && b <= 127);
}

function configuredLocalHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const name of [
    'OLLAMA_HOST',
    'LMSTUDIO_BASE_URL',
    'LM_STUDIO_BASE_URL',
    'CODEBUDDY_LMSTUDIO_BASE_URL',
    'VLLM_BASE_URL',
  ]) {
    const parsed = parseRuntimeURL(typeof process === 'undefined' ? undefined : process.env[name]);
    if (parsed) hosts.add(parsed.host.toLowerCase());
  }
  return hosts;
}

/** Limit probing to loopback/LAN/Tailscale hosts or explicitly configured runtimes. */
export function isLocalRuntimeURL(baseURL: string | undefined): boolean {
  const url = parseRuntimeURL(baseURL);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return false;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return configuredLocalHosts().has(url.host.toLowerCase())
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.lan')
    || !/[.:]/.test(hostname)
    || isPrivateIPv4(hostname)
    || hostname === '::1'
    || /^f[cd][0-9a-f]{0,2}:/.test(hostname);
}

/** Only an explicit pair or a matching stored service can supply this credential. */
export function pairedKey(
  address: string | undefined, stored: { apiKey?: string; baseURL?: string }, explicit?: string,
): string | undefined {
  return explicit?.trim() || (isSameDestination(stored.baseURL, address) ? stored.apiKey?.trim() : undefined);
}
