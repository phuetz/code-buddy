import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadXaiSubscriptionData, parseXaiSubscriptionData } from '../../src/config/xai-subscription-data.js';
import { logger } from '../../src/utils/logger.js';

const shipped = { baseUrl: 'https://api.x.ai/v1' };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('xAI subscription JSON policy', () => {
  it.each([
    null,
    [],
    {},
    { ...shipped, typo: true },
    { ...shipped, note: 1 },
    { baseUrl: 'http://api.x.ai/v1' },
    { baseUrl: 'https://user:secret@api.x.ai/v1' },
    { baseUrl: 'https://api.x.ai/v1?q=1' },
    { baseUrl: 'not a url' },
  ])('rejects malformed policy atomically: %j', value => {
    expect(() => parseXaiSubscriptionData(value)).toThrow();
  });

  it('strips a trailing slash', () => {
    expect(parseXaiSubscriptionData({ baseUrl: 'https://api.x.ai/v1/' }).baseUrl).toBe('https://api.x.ai/v1');
  });

  it('warns once and ignores an invalid overlay', () => {
    const home = process.env.HOME!;
    const dir = join(home, '.codebuddy', 'models');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'xai-subscription.json'), JSON.stringify({ baseUrl: 'http://api.x.ai/v1' }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const data = loadXaiSubscriptionData({ HOME: home });
    expect(data.baseUrl).toBe('https://api.x.ai/v1');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('replaces the host from a valid overlay', () => {
    const home = process.env.HOME!;
    const dir = join(home, '.codebuddy', 'models');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'xai-subscription.json'), JSON.stringify({ baseUrl: 'https://example.test/v1/' }));
    const data = loadXaiSubscriptionData({ HOME: home });
    expect(data.baseUrl).toBe('https://example.test/v1');
  });
});
