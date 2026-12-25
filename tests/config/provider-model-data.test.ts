import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import bundled from '../../src/config/data/provider-models.json' with { type: 'json' };
import { loadProviderModelData } from '../../src/config/provider-model-data.js';
import { logger } from '../../src/utils/logger.js';

const homes: string[] = [];
function fixture(content: string): string {
  const home = mkdtempSync(join(tmpdir(), 'provider-models-'));
  homes.push(home);
  const dir = join(home, '.codebuddy', 'models');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'provider-models.json'), content);
  return home;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
it('merges partial user overrides without losing other providers or fields', () => {
  const home = fixture(JSON.stringify({ openai: { defaultModel: 'mon-modele', models: ['mon-modele'] }, grok: { defaultModel: 'autre' } }));
  const result = loadProviderModelData({ HOME: home });
  expect(result.openai).toEqual({ defaultModel: 'mon-modele', models: ['mon-modele'] });
  expect(result.grok.models).toEqual(bundled.grok.models);
  expect(result.anthropic).toEqual(bundled.anthropic);
});
it.each([
  '{', '[]', '{"__proto__":{"defaultModel":"x"}}', '{"openai":{"constructor":"x"}}',
  '{"openai":{"defaultModel":""}}', '{"openai":{"models":[]}}',
  '{"openai":{"models":["x",1]}}', '{"openai":{"defaultModel":"ok"},"grok":{"models":[]}}',
])('ignores the entire invalid overlay and warns once: %s', (content) => {
  const home = fixture(content);
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  expect(loadProviderModelData({ HOME: home })).toEqual(bundled);
  expect(warn).toHaveBeenCalledTimes(1);
});
it('applies the override to the runtime provider catalogue', async () => {
  const home = fixture(JSON.stringify({ openai: { defaultModel: 'mon-modele', models: ['mon-modele'] } }));
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.resetModules();
  try {
    const { findRuntimeProvider } = await import('../../src/providers/provider-catalog.js');
    expect(findRuntimeProvider('openai')?.defaultModel).toBe('mon-modele');
    expect(findRuntimeProvider('openai')?.models).toEqual(['mon-modele']);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it('shares one validated startup read between runtime, help and onboarding', async () => {
  const home = fixture(JSON.stringify({ grok: { defaultModel: 'partial' }, openai: { models: [] } }));
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.resetModules();
  try {
    const { logger: startupLogger } = await import('../../src/utils/logger.js');
    const warn = vi.spyOn(startupLogger, 'warn').mockImplementation(() => undefined);
    const { findRuntimeProvider } = await import('../../src/providers/provider-catalog.js');
    const { getEnvDef } = await import('../../src/config/env-schema.js');
    const { getProviderGuide } = await import('../../src/wizard/onboarding.js');
    expect(findRuntimeProvider('grok')?.defaultModel).toBe(bundled.grok.defaultModel);
    expect(getEnvDef('GROK_MODEL')?.default).toBe(bundled.grok.defaultModel);
    expect(getProviderGuide('openai').defaultModel).toBe(bundled.openai.defaultModel);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('Provider models overlay ignored'))).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
