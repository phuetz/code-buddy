/**
 * SuperGrok / xAI OAuth is a flat fee, like ChatGPT OAuth.
 * The same host also serves API keys, which stay pay-per-use.
 * A session under the subscription must not be stopped by MAX_COST
 * on the catalogue price of those tokens.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CostLimitMiddleware } from '../../src/agent/middleware/cost-limit.js';
import type { MiddlewareContext } from '../../src/agent/middleware/types.js';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { getXaiAuthFilePath } from '../../src/providers/xai-oauth.js';
import { CostTracker } from '../../src/utils/cost-tracker.js';

const SUBSCRIPTION_TOKEN = 'synthetic-xai-oauth-access-token';
const API_KEY = 'synthetic-xai-api-key';
const XAI_BASE_URL = 'https://api.x.ai/v1';
const MODEL = 'grok-4-latest';

function writeSubscriptionLogin(accessToken: string): void {
  const file = getXaiAuthFilePath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({
    tokens: { access_token: accessToken, token_type: 'Bearer' },
    last_refresh: '2026-11-11T12:00:00.000Z',
  }), { mode: 0o600 });
}

function client(apiKey: string, baseURL = XAI_BASE_URL): CodeBuddyClient {
  return new CodeBuddyClient(apiKey, MODEL, baseURL, { enableFallbacks: false });
}

function quoted(source: CodeBuddyClient) {
  const tracker = new CostTracker({ trackHistory: false, useSQLite: false });
  return tracker.calculateCostExtended(8_000, 2_000, MODEL, 0, {
    promptTokens: 8_000,
    completionTokens: 2_000,
  }, {
    subscriptionAuth: source.isSubscriptionAuth(),
    localTarget: source.isEffectiveTargetLocal(),
  });
}

function middlewareContext(sessionCost: number, sessionCostLimit: number): MiddlewareContext {
  return {
    toolRound: 1,
    maxToolRounds: 6,
    sessionCost,
    sessionCostLimit,
    inputTokens: 8_000,
    outputTokens: 2_000,
    history: [],
    messages: [],
    isStreaming: false,
  };
}

describe('xAI OAuth subscription cost', () => {
  afterEach(() => {
    writeFileSync(getXaiAuthFilePath(), '{}\n');
  });

  it('bills the stored OAuth token as a subscription with a zero marginal cost', () => {
    writeSubscriptionLogin(SUBSCRIPTION_TOKEN);
    const subscription = client(SUBSCRIPTION_TOKEN);
    const quote = quoted(subscription);
    expect({
      subscription: subscription.isSubscriptionAuth(),
      billing: quote.billing,
      pricing: quote.pricing,
      total: quote.total,
    }).toEqual({
      subscription: true,
      billing: 'subscription',
      pricing: 'subscription',
      total: 0,
    });
    expect(quote.apiEquivalentUsd).toBeGreaterThan(0);
    expect(quote.estimated).toBe(false);
  });

  it('does not treat the stored token on another host as a subscription', () => {
    writeSubscriptionLogin(SUBSCRIPTION_TOKEN);
    const loopback = client(SUBSCRIPTION_TOKEN, 'http://127.0.0.1:9/v1');
    expect(loopback.isSubscriptionAuth()).toBe(false);
    const quote = quoted(loopback);
    expect(quote.billing).toBe('pay-per-use');
    expect(quote.total).toBeGreaterThan(0);
  });

  it('keeps an API key on the same host on the pay-per-use tariff', () => {
    writeSubscriptionLogin(SUBSCRIPTION_TOKEN);
    const paid = client(API_KEY);
    const quote = quoted(paid);
    expect(paid.isSubscriptionAuth()).toBe(false);
    expect(quote.billing).toBe('pay-per-use');
    expect(quote.pricing).toBe('known');
    expect(quote.total).toBeGreaterThan(0);
    expect(quote.apiEquivalentUsd).toBeUndefined();
  });

  it('does not let MAX_COST stop a subscription session on the catalogue price', () => {
    writeSubscriptionLogin(SUBSCRIPTION_TOKEN);
    const subscription = client(SUBSCRIPTION_TOKEN);
    const tracker = new CostTracker({ trackHistory: false, useSQLite: false });
    tracker.setBillingContext({
      local: subscription.isEffectiveTargetLocal(),
      subscription: subscription.isSubscriptionAuth(),
    });
    const usage = tracker.recordUsage(8_000, 2_000, MODEL, {
      promptTokens: 8_000,
      completionTokens: 2_000,
    });
    const sessionCost = tracker.getReport().sessionCost;
    const sessionCostLimit = 0.0005;
    const decision = new CostLimitMiddleware({
      isSessionCostLimitReached: () => sessionCost >= sessionCostLimit,
    }).afterTurn(middlewareContext(sessionCost, sessionCostLimit));

    expect(usage.billing).toBe('subscription');
    expect(usage.cost).toBe(0);
    expect(sessionCost).toBe(0);
    expect(decision.action).toBe('continue');
  });
});
