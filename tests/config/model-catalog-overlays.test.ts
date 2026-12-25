import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let home: string;

function writeOverlay(catalogue: string, data: unknown): void {
  writeFileSync(join(home, '.codebuddy', 'models', catalogue), JSON.stringify(data));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'buddy-b-overlays-'));
  mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('Batch B.1 config overlays', () => {
  it('applies groq knownModels and defaultModel overlay and rejects malformed groq metadata', async () => {
    writeOverlay('provider-models.json', {
      groq: {
        defaultModel: 'custom/groq-fast',
        knownModels: {
          'custom/groq-fast': { name: 'Custom Groq Fast', contextWindow: 65536 },
        },
      },
    });
    vi.stubEnv('GROQ_API_KEY', 'fixture-groq-key');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'custom/groq-fast', owned_by: 'custom' }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'pong' } }] }));
    vi.stubGlobal('fetch', fetchMock);

    const { createGroqProvider } = await import('../../src/plugins/bundled/groq-provider.js');
    const provider = createGroqProvider()!;
    const discovered = await provider.onboarding!['discovery.run']!();
    expect(discovered[0]).toMatchObject({
      id: 'custom/groq-fast',
      name: 'Custom Groq Fast',
      contextWindow: 65536,
    });
    expect(await provider.onboarding!['wizard.modelPicker']!(discovered)).toBe('custom/groq-fast');
    expect(await provider.chat!([{ role: 'user', content: 'ping' }])).toBe('pong');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).model).toBe('custom/groq-fast');

    const { logger } = await import('../../src/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { loadProviderModelData } = await import('../../src/config/provider-model-data.js');
    writeOverlay('provider-models.json', {
      groq: { knownModels: { broken: { name: 'Broken', contextWindow: 0 } } },
    });
    const fallback = loadProviderModelData({ CODEBUDDY_HOME: home });
    expect(fallback.groq.defaultModel).toBe('qwen/qwen3.8-27b');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('applies fastMode, routerTaskModels, and additionalProviderModels overlays from fallbacks.json', async () => {
    writeOverlay('fallbacks.json', {
      fastMode: {
        default: 'custom-fast-default',
        byPrefix: { grok: 'custom-grok-fast', gpt: 'custom-gpt-fast' },
      },
      routerTaskModels: {
        search: 'custom-search-model',
        coding: 'custom-coding-model',
      },
      additionalProviderModels: {
        mistral: { defaultModel: 'custom-mistral', models: ['custom-mistral'] },
      },
    });

    const fast = await import('../../src/commands/handlers/fast-mode-handler.js');
    expect(fast.getFastModeState().fastModel).toBe('custom-fast-default');
    fast.enableFastMode('gpt-5');
    expect(fast.getFastModeModel()).toBe('custom-gpt-fast');
    fast.disableFastMode();

    const core = await import('../../src/commands/handlers/core-handlers.js');
    const routerResult = core.handleModelRouter(['status']);
    expect(routerResult.entry?.content).toContain('custom-search-model');
    expect(routerResult.entry?.content).toContain('custom-coding-model');

    const additional = await import('../../src/providers/additional-providers.js');
    expect(additional.getAdditionalProvider('mistral')?.defaultModel).toBe('custom-mistral');
    expect(additional.getAdditionalProvider('mistral')?.models).toEqual(['custom-mistral']);
  });

  it('applies tokenizerModel, operatingModes, interpreterProfiles, and smartRouterDefaults overlays', async () => {
    writeOverlay('fallbacks.json', {
      tokenizerModel: 'custom-tokenizer-model',
      operatingModes: {
        quality: { preferred: 'custom-quality-model', fallback: 'custom-quality-fallback' },
        fast: { preferred: 'custom-fast-mode-model' },
      },
      interpreterProfiles: {
        default: 'custom-interp-default',
        research: 'custom-interp-research',
      },
      smartRouterDefaults: {
        grok: ['custom-mini', 'custom-standard', 'custom-reasoning'],
      },
      httpUiModels: ['custom-ui-model-1', 'custom-ui-model-2'],
    });

    const fallbacks = await import('../../src/config/model-fallbacks.js');
    expect(fallbacks.DEFAULT_TOKENIZER_MODEL).toBe('custom-tokenizer-model');
    expect(fallbacks.fallbackData.httpUiModels).toEqual(['custom-ui-model-1', 'custom-ui-model-2']);

    const { OperatingModeManager } = await import('../../src/agent/operating-modes.js');
    const modes = new OperatingModeManager();
    modes.setMode('quality');
    expect(modes.getRecommendedModel()).toBe('custom-quality-model');
    modes.setMode('fast');
    expect(modes.getRecommendedModel()).toBe('custom-fast-mode-model');

    const profiles = await import('../../src/interpreter/profiles.js');
    expect(profiles.DEFAULT_PROFILE.model).toBe('custom-interp-default');
    expect(profiles.RESEARCH_PROFILE.model).toBe('custom-interp-research');

    const { SmartModelRouter } = await import('../../src/providers/smart-router.js');
    const router = new SmartModelRouter();
    expect(router.getConfig().models.grok).toEqual(['custom-mini', 'custom-standard', 'custom-reasoning']);
  });

  it('applies speculativeDecoding, knownModelSpecs, and webLlmModels overlays from local-model-policy.json', async () => {
    writeOverlay('local-model-policy.json', {
      ollamaLocalDefault: 'custom-ollama-local',
      webLlmModels: ['Custom-MLC-7B'],
      speculativeDecoding: {
        defaultDraftModel: 'custom-draft-1b',
        defaultTargetModel: 'custom-target-14b',
        recommendedPairs: [
          {
            draft: 'custom-draft-1b',
            target: 'custom-target-14b',
            description: 'Custom pair',
            expectedSpeedup: 2.3,
          },
        ],
      },
      knownModelSpecs: {
        'custom-14b': {
          name: 'Custom-14B',
          paramsBillions: 14,
          numLayers: 40,
          numKvHeads: 8,
          headDim: 128,
          defaultContext: 16384,
          maxContext: 65536,
        },
      },
    });

    const spec = await import('../../src/inference/speculative-decoding.js');
    expect(spec.DEFAULT_SPECULATIVE_CONFIG.draftModel).toBe('custom-draft-1b');
    expect(spec.DEFAULT_SPECULATIVE_CONFIG.targetModel).toBe('custom-target-14b');
    expect(spec.RECOMMENDED_PAIRS).toHaveLength(1);

    const opt = await import('../../src/inference/inference-optimizer.js');
    expect(opt.KNOWN_MODEL_SPECS['custom-14b']?.name).toBe('Custom-14B');

    const { WebLLMProvider } = await import('../../src/providers/local-llm-provider.js');
    expect(await new WebLLMProvider().getModels()).toEqual(['Custom-MLC-7B']);

    // Invalid overlay must be ignored cleanly with a single warning
    const { logger } = await import('../../src/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { loadLocalModelCatalogue } = await import('../../src/config/local-model-policy.js');
    writeOverlay('local-model-policy.json', {
      speculativeDecoding: {
        defaultDraftModel: 'ok',
        defaultTargetModel: 'ok',
        recommendedPairs: [],
      },
    });
    const fallback = loadLocalModelCatalogue({ CODEBUDDY_HOME: home });
    expect(fallback.speculativeDecoding.defaultDraftModel).toBe('qwen2.5-0.5b');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
