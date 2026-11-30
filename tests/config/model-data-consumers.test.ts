import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise shipped-only data through alternate catalogues, independently of
// the real user-overlay path exercised below.
vi.mock('../../src/config/data/supported-models.json', async importOriginal => {
  const { default: original } = await importOriginal<typeof import('../../src/config/data/supported-models.json')>();
  return { default: {
    ...original,
    architectures: { fixture: { nLayers: 5, nEmbed: 24, nHead: 3, nKVHead: 1 } },
    autoCompactBuffers: { fixture: 123, default: 456 },
    palette: { grok: [{ model: 'fixture', description: 'Fixture' }], other: [] },
    promptAlignment: { wellAligned: ['fixture-a'], extraSecurity: ['fixture-b'] },
  } };
});

vi.mock('../../src/config/model-price-data.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/config/model-price-data.js')>();
  const entries = Object.values(original.OPTIMIZATION_MODEL_DATA).map(row => [`fixture-${row.tier}`, row]);
  return { ...original, OPTIMIZATION_MODEL_DATA: Object.fromEntries(entries) };
});

let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'buddy-model-config-'));
  const dir = join(home, '.codebuddy', 'models');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'provider-models.json'), JSON.stringify({ ollama: { defaultModel: 'fixture-local' }, grok: { defaultModel: 'fixture-cloud' } }));
  writeFileSync(join(dir, 'fallbacks.json'), JSON.stringify({
    onboarding: { grok: 'fixture-guide' },
    oauthProfileModels: { openai: ['fixture-a', 'fixture-*'] },
    offlineProviderModels: { grok: ['first', 'second'], gemini: ['second'], openai: ['third'] },
    mixtureReferences: { balanced: ['seat-a', 'seat-b'] },
  }));
  vi.stubEnv('CODEBUDDY_HOME', home);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('reads documented env defaults and onboarding selections from their respective catalogues', async () => {
  const { getEnvDef } = await import('../../src/config/env-schema.js');
  const { getProviderGuide } = await import('../../src/wizard/onboarding.js');
  expect.soft(getEnvDef('GROK_MODEL')?.default).toBe('fixture-cloud');
  expect.soft(getProviderGuide('grok').defaultModel).toBe('fixture-guide');
  expect.soft(getProviderGuide('ollama').help).toContain('ollama pull fixture-local');
});

it('preserves the order and wildcard in OAuth profiles', async () => {
  const { ModelProfileManager } = await import('../../src/auth/oauth/model-profiles.js');
  expect(new ModelProfileManager().getProfile('openai-default')?.models).toEqual(['fixture-a', 'fixture-*']);
});

it('takes each offline provider list from its own configuration', async () => {
  const { GrokProvider } = await import('../../src/providers/grok-provider.js');
  const { GeminiProvider } = await import('../../src/providers/gemini-provider.js');
  const { OpenAIProvider } = await import('../../src/providers/openai-provider.js');
  expect.soft(await new GrokProvider().getModels()).toEqual(['first', 'second']);
  expect.soft(await new GeminiProvider().getModels()).toEqual(['second']);
  expect.soft(await new OpenAIProvider().getModels()).toEqual(['third']);
});

it('sends the configured mixture seats before the aggregator', async () => {
  const { executeMixtureOfAgents } = await import('../../src/tools/mixture-of-agents-tool.js');
  const models: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    models.push(JSON.parse(String(init.body)).model);
    return Response.json({ choices: [{ message: { content: 'answer' } }] });
  });
  try {
    const result = await executeMixtureOfAgents({ user_prompt: 'Question' }, { apiKey: 'fixture', aggregatorModel: 'judge' });
    expect(result.success).toBe(true);
    expect(models).toEqual(['seat-a', 'seat-b', 'judge']);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('uses the family buffer and architecture from supported model data', async () => {
  const { pickBufferTokens } = await import('../../src/context/auto-compact-threshold.js');
  const { MODEL_ARCHITECTURES } = await import('../../src/inference/kv-cache-config.js');
  expect.soft(pickBufferTokens('prefix-FIXTURE')).toBe(123);
  expect.soft(pickBufferTokens('unknown')).toBe(456);
  expect(MODEL_ARCHITECTURES.fixture?.nLayers).toBe(5);
});

it('uses the configured palette label and prompt alignment families', async () => {
  const { buildPaletteItems } = await import('../../src/ui/components/CommandPalette.js');
  const { isWellAlignedModel, needsExtraSecurity } = await import('../../src/prompts/prompt-manager.js');
  expect.soft(buildPaletteItems([])).toContainEqual(expect.objectContaining({ value: 'fixture', description: 'Fixture' }));
  expect.soft(isWellAlignedModel('model/FIXTURE-a')).toBe(true);
  expect(needsExtraSecurity('model/FIXTURE-b')).toBe(true);
});

it('agrees on model tiers in the router and the slash command', async () => {
  const { selectModel, classifyTaskComplexity } = await import('../../src/optimization/model-routing.js');
  const { handleChangeModel } = await import('../../src/commands/handlers/missing-handlers.js');
  const available = ['fixture-standard', 'fixture-mini'];
  expect.soft(selectModel(classifyTaskComplexity('hi'), undefined, available).recommendedModel).toBe('fixture-mini');
  const response = await handleChangeModel(['auto']);
  expect(response.entry?.content).toContain('simple          -> fixture-mini');
});
