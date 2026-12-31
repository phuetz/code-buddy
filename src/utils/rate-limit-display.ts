/**
 * Rate Limit / Quota Display
 *
 * Parses standard rate limit headers from API responses,
 * stores last known limits per provider, and provides formatted display.
 */

export interface RateLimitInfo {
  provider: string;
  remainingRequests?: number;
  remainingTokens?: number;
  resetAt?: Date;
  limitRequests?: number;
  limitTokens?: number;
}

/** In-memory store of last known rate limit info per provider */
const rateLimitStore = new Map<string, RateLimitInfo>();

/**
 * Parse standard rate limit headers from an API response.
 *
 * Recognizes:
 *   x-ratelimit-remaining-requests
 *   x-ratelimit-remaining-tokens
 *   x-ratelimit-limit-requests
 *   x-ratelimit-limit-tokens
 *   x-ratelimit-reset-requests  (seconds, duration, or ISO timestamp)
 *   x-ratelimit-reset-tokens    (same formats as reset-requests)
 */
export function parseRateLimitHeaders(
  headers: Record<string, string>,
  provider = 'unknown'
): RateLimitInfo {
  const info: RateLimitInfo = { provider };

  const norm: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    norm[key.toLowerCase()] = value;
  }

  const remainReq = norm['x-ratelimit-remaining-requests'];
  if (remainReq !== undefined) {
    const n = Number(remainReq);
    if (Number.isFinite(n)) info.remainingRequests = n;
  }

  const remainTok = norm['x-ratelimit-remaining-tokens'];
  if (remainTok !== undefined) {
    const n = Number(remainTok);
    if (Number.isFinite(n)) info.remainingTokens = n;
  }

  const limitReq = norm['x-ratelimit-limit-requests'];
  if (limitReq !== undefined) {
    const n = Number(limitReq);
    if (Number.isFinite(n)) info.limitRequests = n;
  }

  const limitTok = norm['x-ratelimit-limit-tokens'];
  if (limitTok !== undefined) {
    const n = Number(limitTok);
    if (Number.isFinite(n)) info.limitTokens = n;
  }

  const now = Date.now();
  const resetReq = parseResetValue(norm['x-ratelimit-reset-requests'], now);
  const resetTok = parseResetValue(norm['x-ratelimit-reset-tokens'], now);
  let resetAt = resetReq ?? resetTok;
  if (info.remainingRequests === 0 || info.remainingTokens === 0) {
    // When quota is exhausted, use the latest known reset of the exhausted quotas.
    const exhaustedReq = info.remainingRequests === 0 ? resetReq : undefined;
    const exhaustedTok = info.remainingTokens === 0 ? resetTok : undefined;
    if (exhaustedReq && exhaustedTok) {
      resetAt = exhaustedReq.getTime() >= exhaustedTok.getTime() ? exhaustedReq : exhaustedTok;
    } else {
      resetAt = exhaustedReq ?? exhaustedTok;
    }
  }
  if (resetAt) info.resetAt = resetAt;

  return info;
}

/**
 * Parse a reset value that can be seconds, an ISO timestamp, or a duration string like "6m0s".
 */
function parseResetValue(value: string | undefined, now: number): Date | undefined {
  const input = value?.trim();
  if (!input) return undefined;

  const numeric = Number(input);
  const duration = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(input);
  let timestamp: number;
  if (Number.isFinite(numeric)) {
    if (numeric < 0) return undefined;
    // Values above 1e9 are interpreted as Unix epoch seconds.
    timestamp = (numeric > 1e9 ? 0 : now) + numeric * 1000;
  } else if (duration) {
    const [, hours = '0', minutes = '0', seconds = '0', milliseconds = '0'] = duration;
    timestamp = now + Number(hours) * 3_600_000 + Number(minutes) * 60_000
      + Number(seconds) * 1000 + Number(milliseconds);
  } else {
    timestamp = Date.parse(input);
  }

  const reset = new Date(timestamp);
  return Number.isNaN(reset.getTime()) ? undefined : reset;
}

/**
 * Store rate limit info for a provider.
 */
export function storeRateLimitInfo(info: RateLimitInfo): void {
  rateLimitStore.set(info.provider, info);
}

/**
 * Format a single provider's rate limit info for display.
 */
export function formatRateLimitInfo(info: RateLimitInfo): string {
  const parts: string[] = [`Provider: ${info.provider}`];

  if (info.remainingRequests !== undefined && info.limitRequests !== undefined) {
    parts.push(`  Requests: ${info.remainingRequests}/${info.limitRequests} remaining`);
  } else if (info.remainingRequests !== undefined) {
    parts.push(`  Requests: ${info.remainingRequests} remaining`);
  }

  if (info.remainingTokens !== undefined && info.limitTokens !== undefined) {
    parts.push(`  Tokens: ${info.remainingTokens}/${info.limitTokens} remaining`);
  } else if (info.remainingTokens !== undefined) {
    parts.push(`  Tokens: ${info.remainingTokens} remaining`);
  }

  if (info.resetAt) {
    const now = Date.now();
    const resetMs = info.resetAt.getTime() - now;
    if (resetMs > 0) {
      const resetMin = Math.ceil(resetMs / 60000);
      parts.push(`  Resets in: ${resetMin}m`);
    } else {
      parts.push(`  Reset: already elapsed`);
    }
  }

  if (parts.length === 1) {
    parts.push('  No rate limit data available');
  }

  return parts.join('\n');
}

/**
 * Get all known rate limit statuses.
 */
export function getRateLimitStatus(): RateLimitInfo[] {
  return Array.from(rateLimitStore.values());
}

/**
 * Clear all stored rate limit info (for testing).
 */
export function clearRateLimitStore(): void {
  rateLimitStore.clear();
}

/**
 * Format all known rate limits for the /quota command.
 */
export function formatAllRateLimits(): string {
  const infos = getRateLimitStatus();
  if (infos.length === 0) {
    return 'No rate limit data available yet. Make an API call first.';
  }
  return infos.map(formatRateLimitInfo).join('\n\n');
}
