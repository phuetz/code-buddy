import { describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import { verifyWebhookSignature } from '../../src/triggers/webhook-trigger.js';

vi.mock('crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

describe('webhook shared secrets use constant-time comparison', () => {
  it.each([
    ['gitlab', 'x-gitlab-token', 'qa-secret'],
    ['generic', 'x-webhook-secret', 'qa-secret'],
    ['generic', 'authorization', 'Bearer qa-secret'],
    ['generic', 'authorization', 'qa-secret'],
  ] as const)('%s %s', (source, header, value) => {
    vi.mocked(crypto.timingSafeEqual).mockClear();
    expect(verifyWebhookSignature(source, { [header]: value }, '{}', 'qa-secret')).toBe(true);
    expect(crypto.timingSafeEqual).toHaveBeenCalled();
    expect(verifyWebhookSignature(source, { [header]: `${value}x` }, '{}', 'qa-secret')).toBe(false);
    expect(verifyWebhookSignature(source, {}, '{}', 'qa-secret')).toBe(false);
  });
});
