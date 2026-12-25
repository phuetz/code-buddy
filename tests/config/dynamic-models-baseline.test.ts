import { afterEach, expect, it, vi } from 'vitest';
import { getProviderDefaultModel } from '../../src/config/model-defaults.js';
import { parseCatalogueConfig } from '../../src/config/model-catalogue.js';

afterEach(() => vi.unstubAllEnvs());

it('provider default follows the configured principal role when enabled', () => {
  vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'true');
  vi.stubEnv('CODEBUDDY_MODEL_PRIMARY', 'configured-future-model');
  vi.stubEnv('GROK_MODEL', '');
  expect(getProviderDefaultModel('xai')).toBe('configured-future-model');
});

it('accepts TOML model roles beyond primary', () => {
  expect(parseCatalogueConfig('[model_roles]\nfast = "future-fast"\n').roles).toMatchObject({ fast: 'future-fast' });
});
