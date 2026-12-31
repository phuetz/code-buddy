/** The default model of a provider is written once, and one user file changes it everywhere. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import shippedFallbacks from '../../src/config/data/fallbacks.json' with { type: 'json' };
import prices from '../../src/config/data/model-prices.json' with { type: 'json' };
import shippedModels from '../../src/config/data/provider-models.json' with { type: 'json' };
import supported from '../../src/config/data/supported-models.json' with { type: 'json' };
import { getModelToolConfig } from '../../src/config/model-tools.js';
import { loadFallbackData } from '../../src/config/model-fallback-data.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let home: string;
const overlay = (name: string, value: unknown) => {
  mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
  writeFileSync(join(home, '.codebuddy', 'models', name), JSON.stringify(value));
};
beforeEach(() => { home = makeTmpDir('defaut-unique-'); });
afterEach(() => { vi.unstubAllEnvs(); removeTestDir(home); });

/** Every name under which the code reads the default of a provider. */
const VIEWS: Array<[keyof typeof shippedModels, (data: ReturnType<typeof loadFallbackData>) => string[]]> = [
  ['grok', d => [d.defaults.xai, d.onboarding.grok, d.peerChatDefaults.grok]],
  ['openai', d => [d.defaults.openai, d.peerChatDefaults.openai]],
  ['anthropic', d => [d.defaults.anthropic]],
  ['gemini', d => [d.defaults.google, d.onboarding.gemini, d.peerChatDefaults.gemini]],
  ['ollama', d => [d.defaults.ollama, d.ollamaPluginDefault, d.serverModels.ollama, d.peerChatDefaults.ollama]],
  ['mistral', d => [d.defaults.mistral, d.peerChatDefaults.mistral, d.additionalProviderModels.mistral.defaultModel]],
  ['chatgpt', d => [d.peerChatDefaults['chatgpt-oauth']]],
  ['openrouter', d => [d.onboarding.openrouter, d.peerChatDefaults.openrouter]],
];

/** Functions whose default has always been another model than the one of their provider. */
const KEPT = {
  defaults: ['ollama', 'mistral'],
  onboarding: ['grok', 'openrouter'],
  peerChatDefaults: ['ollama', 'chatgpt-oauth', 'grok', 'mistral', 'gemini-cli'],
};

describe('default model of a provider', () => {
  it.each(VIEWS)('%s: the user sets it once, and it applies everywhere', (provider, read) => {
    overlay('provider-models.json', { [provider]: { defaultModel: 'choix-de-l-utilisateur' } });
    expect(new Set(read(loadFallbackData({ HOME: home })))).toEqual(new Set(['choix-de-l-utilisateur']));
  });

  it('is written a second time only for the functions that never used it', () => {
    for (const [section, names] of Object.entries(KEPT)) {
      expect(Object.keys(shippedFallbacks[section as keyof typeof KEPT]).sort()).toEqual([...names].sort());
    }
    const data = loadFallbackData({ HOME: home });
    expect(data.defaults).toMatchObject({ xai: shippedModels.grok.defaultModel, google: shippedModels.gemini.defaultModel, ollama: 'llama3.2' });
    expect(data.onboarding.gemini).toBe(shippedModels.gemini.defaultModel);
  });

  it('an older fallbacks.json of the user is still read, and wins for the names it sets', () => {
    overlay('provider-models.json', { ollama: { defaultModel: 'nouveau' } });
    overlay('fallbacks.json', { defaults: { ollama: 'ancien-reglage' }, additionalProviderModels: { mistral: { defaultModel: 'mistral-choisi' } } });
    const data = loadFallbackData({ HOME: home });
    expect(data.defaults.ollama).toBe('ancien-reglage');
    expect(data.peerChatDefaults.ollama).toBe('nouveau');
    expect(data.additionalProviderModels.mistral.defaultModel).toBe('mistral-choisi');
  });
});

describe('context window of a model', () => {
  it('has one value: every data file agrees with the table of the engine', () => {
    const rows: Array<[string, string, number]> = [
      ...Object.entries(supported.models).map(([id, row]) => ['supported-models', id, row.maxTokens] as [string, string, number]),
      ...Object.entries(shippedModels.ollama.contextWindows).map(([id, value]) => ['ollama.contextWindows', id, value] as [string, string, number]),
      ...Object.entries(prices.routerModels).map(([id, row]) => ['routerModels', id, row.contextWindow] as [string, string, number]),
      ...Object.values(prices.tomlModels).map(row => ['tomlModels', row.model_id, row.max_context_tokens] as [string, string, number]),
    ];
    expect(rows.length).toBeGreaterThan(90);
    expect(rows.filter(([, id, value]) => getModelToolConfig(id).contextWindow !== value)).toEqual([]);
  });
});
