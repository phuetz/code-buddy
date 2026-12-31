import { isLocalOnly, isLoopbackHostOrAddress } from '../providers/model-egress.js';
/**
 * HTTP Proxy Support
 *
 * Configures HTTP/HTTPS proxy for all outbound requests.
 * Reads standard environment variables: HTTP_PROXY, HTTPS_PROXY, NO_PROXY.
 *
 * Installs an undici dispatcher that routes proxy exceptions directly.
 */

import { Agent, ProxyAgent, setGlobalDispatcher } from 'undici';
import { logger } from './logger.js';

// ============================================================================
// Types
// ============================================================================

interface ProxyConfig {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy: string[];
}

// ============================================================================
// State
// ============================================================================

let proxyConfigured = false;
let currentConfig: ProxyConfig = { noProxy: [] };

// ============================================================================
// Public API
// ============================================================================

/**
 * Configure global HTTP proxy from environment variables.
 * Should be called early in the application lifecycle (e.g., in src/index.ts).
 *
 * Supported env vars:
 * - HTTP_PROXY / http_proxy
 * - HTTPS_PROXY / https_proxy
 * - NO_PROXY / no_proxy (comma-separated hostnames/domains)
 */
export function configureProxy(): void {
  if (isLocalOnly() || proxyConfigured) return;
  proxyConfigured = true;

  const httpProxy = process.env.HTTP_PROXY || process.env.http_proxy;
  const httpsProxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const noProxyRaw = process.env.NO_PROXY || process.env.no_proxy || '';

  const noProxy = noProxyRaw
    .split(',')
    .map(h => h.trim().toLowerCase())
    .filter(h => h.length > 0);

  currentConfig = { httpProxy, httpsProxy, noProxy };

  const proxyUrl = httpsProxy || httpProxy;
  if (!proxyUrl) {
    return;
  }

  try {
    const proxy = new ProxyAgent(proxyUrl);
    const direct = new Agent();
    setGlobalDispatcher(proxy.compose(dispatch => (options, handler) => {
      const { origin } = options;
      return origin && shouldBypassProxy(new URL(origin).hostname)
        ? direct.dispatch(options, handler)
        : dispatch(options, handler);
    }));
  } catch {
    logger.warn('Could not configure HTTP proxy', { source: 'Proxy' });
    return;
  }

  logger.info('Proxy configured', { source: 'Proxy' });
  if (noProxy.length > 0) {
    logger.debug(`NO_PROXY: ${noProxy.join(', ')}`, { source: 'Proxy' });
  }
}

/**
 * Get the currently configured proxy URL (HTTPS preferred over HTTP).
 * Returns undefined if no proxy is configured.
 */
export function getProxyUrl(): string | undefined {
  return currentConfig.httpsProxy || currentConfig.httpProxy;
}

/**
 * Check whether a hostname should bypass the proxy.
 * Matches against NO_PROXY entries. Supports:
 * - Exact hostname match: "api.example.com"
 * - Domain suffix match: ".example.com" matches "sub.example.com"
 * - Wildcard: "*" bypasses all
 * - localhost/127.0.0.1 always bypass
 */
export function shouldBypassProxy(hostname: string): boolean {
  const lower = hostname.toLowerCase();

  // Always bypass localhost
  if (isLoopbackHostOrAddress(lower)) {
    return true;
  }

  for (const entry of currentConfig.noProxy) {
    if (entry === '*') {
      return true;
    }
    if (entry === lower) {
      return true;
    }
    // Domain suffix match: ".example.com" matches "sub.example.com"
    if (entry.startsWith('.') && lower.endsWith(entry)) {
      return true;
    }
    // Also match without leading dot: "example.com" matches "sub.example.com"
    if (!entry.startsWith('.') && (lower === entry || lower.endsWith('.' + entry))) {
      return true;
    }
  }

  return false;
}

/**
 * Get the full proxy configuration.
 */
export function getProxyConfig(): ProxyConfig {
  return { ...currentConfig };
}
