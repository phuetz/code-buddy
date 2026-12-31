/**
 * Unit tests for Rate Limit / Quota Display
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  parseRateLimitHeaders,
  formatRateLimitInfo,
  getRateLimitStatus,
  storeRateLimitInfo,
  clearRateLimitStore,
  formatAllRateLimits,
} from '../../src/utils/rate-limit-display';

describe('Rate Limit Display', () => {
  beforeEach(() => {
    clearRateLimitStore();
  });

  it('should parse standard rate limit headers', () => {
    const headers: Record<string, string> = {
      'x-ratelimit-remaining-requests': '95',
      'x-ratelimit-remaining-tokens': '150000',
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-limit-tokens': '200000',
    };

    const info = parseRateLimitHeaders(headers, 'OpenAI');

    expect(info.provider).toBe('OpenAI');
    expect(info.remainingRequests).toBe(95);
    expect(info.remainingTokens).toBe(150000);
    expect(info.limitRequests).toBe(100);
    expect(info.limitTokens).toBe(200000);
  });

  it('should handle case-insensitive headers', () => {
    const headers: Record<string, string> = {
      'X-RateLimit-Remaining-Requests': '42',
      'X-RATELIMIT-LIMIT-REQUESTS': '100',
    };

    const info = parseRateLimitHeaders(headers, 'xAI');

    expect(info.remainingRequests).toBe(42);
    expect(info.limitRequests).toBe(100);
  });

  it('should parse reset time as seconds from now', () => {
    const headers: Record<string, string> = {
      'x-ratelimit-reset-requests': '300',
    };

    const before = Date.now();
    const info = parseRateLimitHeaders(headers, 'test');
    const after = Date.now();

    expect(info.resetAt).toBeDefined();
    const resetMs = info.resetAt!.getTime();
    // Should be approximately 300 seconds from now
    expect(resetMs).toBeGreaterThanOrEqual(before + 300000 - 100);
    expect(resetMs).toBeLessThanOrEqual(after + 300000 + 100);
  });

  it('should parse reset time as duration string', () => {
    const headers: Record<string, string> = {
      'x-ratelimit-reset-requests': '6m0s',
    };

    const before = Date.now();
    const info = parseRateLimitHeaders(headers, 'test');

    expect(info.resetAt).toBeDefined();
    const expectedMs = before + 360000;
    expect(Math.abs(info.resetAt!.getTime() - expectedMs)).toBeLessThan(500);
  });

  describe('reset values with a fixed clock', () => {
    const now = Date.UTC(2026, 10, 18, 12);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['250ms', 250],
      ['20ms', 20],
      ['1m30.5s', 90_500],
      ['1.5s', 1500],
      ['1h2m3s', 3_723_000],
      ['1.5h2.5m3.5s', 5_553_500],
      ['2s250ms', 2250],
      ['0s', 0],
    ])('parses %s as a reset offset of %d milliseconds', (value, offset) => {
      const info = parseRateLimitHeaders({ 'x-ratelimit-reset-requests': value });
      expect(info.resetAt?.getTime()).toBe(now + offset);
    });

    it.each(['', '  ', 'invalid', '250ms extra', '1m30sXYZ', '-1', '1e300'])(
      'ignores an invalid reset value %j', (value) => {
        const info = parseRateLimitHeaders({ 'x-ratelimit-reset-requests': value });
        expect(info.resetAt).toBeUndefined();
      },
    );

    it.each(['2026-11-18T12:05:00.000Z', String(now / 1000 + 300)])(
      'keeps parsing the absolute reset time %s', (value) => {
        const info = parseRateLimitHeaders({ 'x-ratelimit-reset-requests': value });
        expect(info.resetAt?.getTime()).toBe(now + 300_000);
      },
    );

    it('displays the token reset when only the token quota is exhausted', () => {
      const info = parseRateLimitHeaders({
        'x-ratelimit-remaining-requests': '42',
        'x-ratelimit-reset-requests': '1s',
        'x-ratelimit-remaining-tokens': '0',
        'x-ratelimit-reset-tokens': '6m0s',
      });
      expect(info.resetAt?.getTime()).toBe(now + 360_000);
      expect(formatRateLimitInfo(info)).toContain('Resets in: 6m');
    });

    it.each([
      ['only requests are exhausted', '0', '42', '1s', '6m0s', 1000],
      ['only tokens are exhausted', '42', '0', '6m0s', '1s', 1000],
      ['both are exhausted and tokens reset later', '0', '0', '1s', '6m0s', 360_000],
      ['both are exhausted and requests reset later', '0', '0', '6m0s', '1s', 360_000],
      ['both quotas are available', '42', '42', '1s', '6m0s', 1000],
      ['the requests reset is invalid and both quotas are available', '42', '42', 'invalid', '6m0s', 360_000],
      ['only the exhausted quota lacks a usable reset', '42', '0', '1s', 'invalid', undefined],
    ])('selects the reset time when %s', (_case, requests, tokens, requestReset, tokenReset, offset) => {
      const info = parseRateLimitHeaders({
        'x-ratelimit-remaining-requests': requests,
        'x-ratelimit-reset-requests': requestReset,
        'x-ratelimit-remaining-tokens': tokens,
        'x-ratelimit-reset-tokens': tokenReset,
      });
      expect(info.resetAt?.getTime()).toBe(offset === undefined ? undefined : now + offset);
    });
  });

  it('should return empty info for headers without rate limit data', () => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'date': 'Thu, 01 Jan 2026 00:00:00 GMT',
    };

    const info = parseRateLimitHeaders(headers, 'test');

    expect(info.provider).toBe('test');
    expect(info.remainingRequests).toBeUndefined();
    expect(info.remainingTokens).toBeUndefined();
  });

  it('should format rate limit info with requests and tokens', () => {
    const info = {
      provider: 'OpenAI',
      remainingRequests: 85,
      limitRequests: 100,
      remainingTokens: 150000,
      limitTokens: 200000,
    };

    const formatted = formatRateLimitInfo(info);

    expect(formatted).toContain('OpenAI');
    expect(formatted).toContain('85/100');
    expect(formatted).toContain('150000/200000');
  });

  it('should store and retrieve rate limit info per provider', () => {
    storeRateLimitInfo({ provider: 'OpenAI', remainingRequests: 90, limitRequests: 100 });
    storeRateLimitInfo({ provider: 'xAI', remainingRequests: 45, limitRequests: 60 });

    const statuses = getRateLimitStatus();

    expect(statuses).toHaveLength(2);
    expect(statuses.find(s => s.provider === 'OpenAI')?.remainingRequests).toBe(90);
    expect(statuses.find(s => s.provider === 'xAI')?.remainingRequests).toBe(45);
  });

  it('should format all rate limits for /quota display', () => {
    storeRateLimitInfo({ provider: 'OpenAI', remainingRequests: 90, limitRequests: 100 });

    const output = formatAllRateLimits();

    expect(output).toContain('OpenAI');
    expect(output).toContain('90/100');

    // Empty store
    clearRateLimitStore();
    const empty = formatAllRateLimits();
    expect(empty).toContain('No rate limit data available');
  });
});
