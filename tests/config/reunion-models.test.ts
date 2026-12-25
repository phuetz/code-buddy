import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderModelShow } from '../../src/commands/models-command.js';
import { modelSettingsPath } from '../../src/config/model-capability-data.js';
import { rememberModelFacts, resetModelFacts } from '../../src/config/model-facts.js';
import { findNearestRelative } from '../../src/config/model-family.js';
import { explainModelToolConfig, installModelCatalogueOverlays, resetModelToolConfigData } from '../../src/config/model-tools.js';
import { getModelPricing, installCataloguePriceOverlays } from '../../src/config/model-pricing.js';
import { OPERATOR_ONLY_ENV } from '../../src/security/operator-env-snapshot.js';

const url = 'https://api.x.ai/v1';
const name = 'sun-new';
const price = { inputPerMillion: 7, outputPerMillion: 8 };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelFacts();
  installModelCatalogueOverlays(null);
  installCataloguePriceOverlays(null);
  resetModelToolConfigData();
});

it.each(['CODEBUDDY_CONFIG', 'CODEBUDDY_MODEL_CATALOG_URL', 'CODEBUDDY_MAX_CONTEXT'])('reserves %s for the operator', key => {
  expect(OPERATOR_ONLY_ENV).toContain(key);
});

it.each(['xai', 'grok'])('honours personal limits and rates before TOML for %s', provider => {
  const home = join(process.env.HOME!, provider);
  vi.stubEnv('CODEBUDDY_HOME', home);
  mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
  writeFileSync(modelSettingsPath(), JSON.stringify([{ model: name, provider, contextWindow: 50000, price }]));
  resetModelToolConfigData();
  installModelCatalogueOverlays({ [name]: { contextWindow: 2048 } });
  installCataloguePriceOverlays({ [name]: { inputPerMillion: 0, outputPerMillion: 0 } });
  expect.soft(explainModelToolConfig(name, url).config.contextWindow).toBe(50000);
  expect.soft(renderModelShow(name, { baseURL: url, configText: '' })).toContain('7 $ / 8 $');
});

it('prefers a personal price even without a session', () => {
  const home = join(process.env.HOME!, 'rates');
  vi.stubEnv('CODEBUDDY_HOME', home);
  mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
  writeFileSync(modelSettingsPath(), JSON.stringify([{ model: name, price }]));
  resetModelToolConfigData();
  installCataloguePriceOverlays({ [name]: { inputPerMillion: 0, outputPerMillion: 0 } });
  expect(getModelPricing(name)).toEqual(price);
});

it('shows only rates from the address requested', () => {
  rememberModelFacts('custom', 'https://other.invalid', [{ id: name, facts: { contextWindow: 2048, price } }]);
  expect(renderModelShow(name, { baseURL: url, configText: '' })).toContain('price: unknown');
});

it('uses smaller served limits over a family pattern', () => {
  const id = 'qwen3.5-32b';
  const baseURL = 'https://host.invalid/v1';
  const facts = { contextWindow: 16384, maxOutputTokens: 2048 };
  rememberModelFacts('vllm', baseURL, [{ id, facts }]);
  expect(explainModelToolConfig(id, baseURL).config).toMatchObject(facts);
});

it('never estimates an older generation from a newer one', () => {
  expect(findNearestRelative('sun-2', [{ id: 'sun-3' }])).toBeUndefined();
});
