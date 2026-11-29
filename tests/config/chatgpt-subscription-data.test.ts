import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadChatGptSubscriptionData, parseChatGptSubscriptionData } from '../../src/config/chatgpt-subscription-data.js';
import { logger } from '../../src/utils/logger.js';

const rules = { exact: [], prefixes: [], contains: [] };
const policy = { include: { ...rules, exact: ['future-model'] }, exclude: rules };
afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

describe('subscription JSON policy', () => {
  it.each([
    null, [], {}, { ...policy, typo: true },
    { ...policy, note: 1 }, { ...policy, include: { ...rules, regex: '.*' } },
    { ...policy, include: { ...rules, prefixes: [' '] } },
    { ...policy, exclude: { ...rules, contains: [42] } },
    { ...policy, exclude: { exact: [] } },
  ])('rejects malformed policy atomically: %j', value => {
    expect(() => parseChatGptSubscriptionData(value)).toThrow();
  });

  it('normalizes rules without modifying the input', () => {
    const input = { ...policy, include: { ...rules, exact: [' FUTURE '] } };
    expect(parseChatGptSubscriptionData(input).include.exact).toEqual(['future']);
    expect(input.include.exact).toEqual([' FUTURE ']);
  });

  it('warns once and ignores every field of an invalid overlay', () => {
    const home = process.env.HOME!;
    const dir = join(home, '.codebuddy', 'models');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'chatgpt-subscription.json'), JSON.stringify({ ...policy, typo: true }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const data = loadChatGptSubscriptionData({ HOME: home });
    expect(data.include.exact).toContain('gpt-5.5');
    expect(data.include.exact).not.toContain('future-model');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('replaces the policy from CODEBUDDY_HOME for routing and costs', async () => {
    const home = join(process.env.HOME!, 'override');
    const dir = join(home, '.codebuddy', 'models');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'chatgpt-subscription.json'), JSON.stringify({
      include: { exact: ['future-model'], prefixes: ['future-'], contains: ['-subscription'] },
      exclude: { exact: ['future-denied'], prefixes: ['future-private'], contains: [':', '/'] },
    }));
    vi.stubEnv('CODEBUDDY_HOME', home);
    vi.resetModules();
    try {
      const { isChatGptSubscriptionModel: classify } = await import('../../src/providers/chatgpt-subscription-model.js');
      const { isModelCompatibleWithProvider } = await import('../../src/providers/model-provider-compat.js');
      const { resolveCostBilling } = await import('../../src/utils/cost-tracker.js');
      expect(classify('future-model')).toBe(true);
      expect(isModelCompatibleWithProvider('future-model', 'chatgpt')).toBe(true);
      expect(isModelCompatibleWithProvider('gpt-5.5', 'chatgpt')).toBe(false);
      expect(classify(' FUTURE-V2 ')).toBe(true);
      expect(classify('vendor-subscription')).toBe(true);
      for (const model of ['gpt-5.5', 'future-denied', 'future-private-v1', 'host/future-model', 'future-model:q4']) {
        expect(classify(model), model).toBe(false);
      }
      expect(resolveCostBilling('future-model').billing).toBe('subscription');
      expect(resolveCostBilling('gpt-5.5').billing).toBe('pay-per-use');
    } finally { vi.unstubAllEnvs(); }
  });
});
