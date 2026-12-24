/**
 * Exigences de migration des modèles OpenAI vers la famille GPT-6 (06/12/2026).
 *
 * Vérifie :
 * - nouveaux défauts et rôles OpenAI + onboarding OpenRouter ;
 * - tarifs officiels sourcés et vérifiés dans model-prices.json ;
 * - capacités, vision et `acceptsTemperature: false` pour gpt-5 / gpt-6 ;
 * - paramètres API OpenAI (`max_completion_tokens`, absence de `max_tokens`,
 *   absence de `temperature`, absence d'écriture de cache payante explicite) ;
 * - surcharge utilisateur intacte et Azure non modifié.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import azureModels from '../../src/config/data/azure-models.json' with { type: 'json' };
import supportedModelsData from '../../src/config/data/supported-models.json' with { type: 'json' };
import { SUPPORTED_MODELS } from '../../src/config/constants.js';
import { ENV_SCHEMA } from '../../src/config/env-schema.js';
import {
  MODEL_DEFAULTS,
  MODEL_ROLES,
  getProviderDefaultModel,
} from '../../src/config/model-defaults.js';
import { loadFallbackData } from '../../src/config/model-fallback-data.js';
import { fallbackData } from '../../src/config/model-fallbacks.js';
import { MODEL_PRICE_DATA } from '../../src/config/model-price-data.js';
import { getModelPricing } from '../../src/config/model-pricing.js';
import { getModelToolConfig } from '../../src/config/model-tools.js';
import { loadProviderModelData } from '../../src/config/provider-model-data.js';
import { OpenAICompatProvider } from '../../src/codebuddy/providers/provider-openai-compat.js';
import { OpenAIProvider } from '../../src/providers/openai-provider.js';
import { supportsVision } from '../../src/tools/image-input.js';
import { detectProviderFromEnv } from '../../src/utils/provider-detector.js';

const EXPECTED_PRICES = [
  ['gpt-6.2-sol', 2, 0.1, 10],
  ['gpt-6.1-terra', 1, 0.05, 5],
  ['gpt-6-luna', 0.1, 0.01, 0.5],
  ['gpt-5.6-luna', 0.2, 0.02, 1.2],
  ['gpt-5.4-mini', 0.75, 0.075, 4.5],
  ['gpt-5.4-nano', 0.2, 0.02, 1.25],
] as const;

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('OpenAI recent models (famille GPT-6, 06/12/2026)', () => {
  it('définit les nouveaux modèles OpenAI par défaut et rôles dans fallbacks.json et provider-models.json', () => {
    expect(fallbackData.defaults.openai).toBe('gpt-6.1-terra');
    expect(MODEL_DEFAULTS.openai).toBe('gpt-6.1-terra');
    expect(MODEL_ROLES.fast.openai).toBe('gpt-6-luna');
    expect(MODEL_ROLES.reasoning.openai).toBe('gpt-6.2-sol');
    expect(MODEL_ROLES.architect.openai).toBe('gpt-6.2-sol');
    expect(fallbackData.onboarding.openrouter).toBe('openai/gpt-6.1-terra');
    expect(fallbackData.peerChatDefaults.openai).toBe('gpt-6.1-terra');
    expect(fallbackData.fastMode.byPrefix.gpt).toBe('gpt-6-luna');

    const providers = loadProviderModelData();
    expect(providers.openai.defaultModel).toBe('gpt-6.1-terra');
    for (const [model] of EXPECTED_PRICES) {
      expect(providers.openai.models, `provider-models.openai.models -> ${model}`).toContain(model);
    }

    const openrouterSchema = ENV_SCHEMA.find((entry) => entry.name === 'OPENROUTER_MODEL');
    expect(openrouterSchema?.default).toBe(providers.openrouter.defaultModel); // what the runtime uses
  });

  it('sélectionne gpt-6.1-terra par défaut avec OPENAI_API_KEY seul et reste surchargeable', () => {
    vi.stubEnv('CODEBUDDY_PROVIDER', '');
    vi.stubEnv('GROK_API_KEY', '');
    vi.stubEnv('XAI_API_KEY', '');
    vi.stubEnv('GOOGLE_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('OLLAMA_HOST', '');
    vi.stubEnv('LMSTUDIO_HOST', '');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test-only');
    vi.stubEnv('OPENAI_MODEL', '');

    const detected = detectProviderFromEnv();
    expect(detected?.provider).toBe('openai');
    expect(detected?.defaultModel).toBe('gpt-6.1-terra');

    vi.stubEnv('OPENAI_MODEL', 'gpt-6-luna');
    expect(getProviderDefaultModel('openai')).toBe('gpt-6-luna');
    expect(detectProviderFromEnv()?.defaultModel).toBe('gpt-6-luna');

    const home = mkdtempSync(join(tmpdir(), 'openai-recent-override-'));
    tempDirs.push(home);
    mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
    writeFileSync(
      join(home, '.codebuddy', 'models', 'fallbacks.json'),
      JSON.stringify({ defaults: { openai: 'gpt-6.2-sol' } }),
    );
    expect(loadFallbackData({ HOME: home }).defaults.openai).toBe('gpt-6.2-sol');
  });

  it.each(EXPECTED_PRICES)(
    'renseigne le tarif officiel vérifié de %s dans model-prices.json',
    (model, input, cached, output) => {
      const row = MODEL_PRICE_DATA[model];
      expect(row, `model-prices.json[${model}]`).toMatchObject({
        inputPerMillion: input,
        cachedInputPerMillion: cached,
        outputPerMillion: output,
        verified: true,
        checkedAt: '2026-12-06',
        source: 'https://developers.openai.com/api/docs/pricing',
      });
      expect(getModelPricing(model)).toMatchObject({
        inputPerMillion: input,
        cachedInputPerMillion: cached,
        outputPerMillion: output,
      });
    },
  );

  it.each(EXPECTED_PRICES)(
    'déclare %s dans supported-models.json, model-capabilities.json et vision-input-patterns.json',
    (model) => {
      const supported = (SUPPORTED_MODELS as Record<string, { maxTokens: number; provider: string }>)[model];
      expect(supported?.provider).toBe('openai');
      expect(supported?.maxTokens).toBe(getModelToolConfig(model).contextWindow); // one value, the engine's

      const caps = getModelToolConfig(model);
      expect(caps.supportsToolCalls).toBe(true);
      expect(caps.supportsVision).toBe(true);
      expect(caps.supportsReasoning).toBe(true);
      expect(caps.acceptsTemperature).toBe(false);

      expect(supportsVision(model)).toBe(true);
    },
  );

  it('reconnaît gpt-5 et gpt-6 dans promptAlignment.wellAligned', () => {
    expect(supportedModelsData.promptAlignment.wellAligned).toContain('gpt-6');
    expect(supportedModelsData.promptAlignment.wellAligned).toContain('gpt-5');
  });

  it.each(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol'])(
    'OpenAICompatProvider envoie max_completion_tokens sans max_tokens, temperature ni cache write pour %s',
    async (model) => {
      const provider = new OpenAICompatProvider({
        apiKey: 'sk-test',
        baseURL: 'https://api.openai.com/v1',
        model,
        defaultMaxTokens: 512,
        getCircuitBreakerConfig: () => undefined,
      });
      const create = vi.fn().mockResolvedValue({
        id: 'resp-1',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      });
      (provider as unknown as { client: unknown }).client = {
        chat: { completions: { create } },
      };

      await provider.chat([{ role: 'user', content: 'ping' }], [], {
        maxTokens: 1024,
        temperature: 0.7,
      });

      const payload = create.mock.calls[0]![0] as Record<string, unknown>;
      expect(payload.model).toBe(model);
      expect(payload.max_completion_tokens).toBe(1024);
      expect(payload).not.toHaveProperty('max_tokens');
      expect(payload).not.toHaveProperty('temperature');
      expect(payload).not.toHaveProperty('prompt_cache_retention');
      expect(payload).not.toHaveProperty('cache_control');
    },
  );

  it('OpenAICompatProvider omet temperature via OpenRouter pour openai/gpt-6.1-terra', async () => {
    const provider = new OpenAICompatProvider({
      apiKey: 'sk-or-test',
      baseURL: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-6.1-terra',
      defaultMaxTokens: 512,
      getCircuitBreakerConfig: () => undefined,
    });
    const create = vi.fn().mockResolvedValue({
      id: 'resp-or-1',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
    (provider as unknown as { client: unknown }).client = {
      chat: { completions: { create } },
    };

    await provider.chat([{ role: 'user', content: 'ping' }], [], {
      maxTokens: 1024,
      temperature: 0.7,
    });

    const payload = create.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('temperature');
  });

  it.each(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-5.6-luna'])(
    'OpenAICompatProvider route %s avec outils vers OpenAI /v1/responses sans temperature ni écriture de cache',
    async (model) => {
      const ssePayload = [
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'call_test_1',
            name: 'view_file',
            arguments: '{"path":"preuve.txt"}',
          },
        })}\n\n`,
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            model,
            usage: {
              input_tokens: 120,
              output_tokens: 15,
              total_tokens: 135,
              input_tokens_details: { cached_tokens: 80 },
            },
          },
        })}\n\n`,
      ].join('');

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(ssePayload));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      });

      const provider = new OpenAICompatProvider({
        apiKey: 'sk-test-responses',
        baseURL: 'https://api.openai.com/v1',
        model,
        defaultMaxTokens: 512,
        getCircuitBreakerConfig: () => undefined,
      });

      const tools = [
        {
          type: 'function' as const,
          function: {
            name: 'view_file',
            description: 'Read a file',
            parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        },
      ];

      const response = await provider.chat([{ role: 'user', content: 'Read preuve.txt' }], tools, {
        maxTokens: 1024,
        temperature: 0.7,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(calledUrl).toBe('https://api.openai.com/v1/responses');
      const body = JSON.parse(String(calledInit?.body)) as Record<string, unknown>;
      expect(body.model).toBe(model);
      expect(body.store).toBe(false);
      expect(body.max_output_tokens).toBe(1024);
      expect(body).not.toHaveProperty('max_tokens');
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('prompt_cache_retention');
      expect(body).not.toHaveProperty('cache_control');

      expect(response.model).toBe(model);
      expect(response.choices[0]?.finish_reason).toBe('tool_calls');
      expect(response.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('view_file');
      expect(response.usage).toEqual({
        prompt_tokens: 120,
        completion_tokens: 15,
        total_tokens: 135,
        cached_tokens: 80,
      });
    },
  );

  it.each(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol'])(
    'OpenAIProvider envoie max_completion_tokens sans max_tokens ni temperature pour %s (complete et stream)',
    async (model) => {
      const provider = new OpenAIProvider();
      await provider.initialize({ apiKey: 'sk-test', model });
      const create = vi.fn().mockResolvedValue({
        id: 'resp-openai-1',
        choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        model,
      });
      (provider as unknown as { client: unknown }).client = {
        chat: { completions: { create } },
      };

      await provider.complete({
        messages: [{ role: 'user', content: 'ping' }],
        temperature: 0.7,
        maxTokens: 1024,
      });

      const completePayload = create.mock.calls[0]![0] as Record<string, unknown>;
      expect(completePayload.model).toBe(model);
      expect(completePayload.max_completion_tokens).toBe(1024);
      expect(completePayload).not.toHaveProperty('max_tokens');
      expect(completePayload).not.toHaveProperty('temperature');
      expect(completePayload).not.toHaveProperty('prompt_cache_retention');

      create.mockResolvedValueOnce({
        async *[Symbol.asyncIterator]() {
          yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
        },
      });
      for await (const _chunk of provider.stream({
        messages: [{ role: 'user', content: 'ping' }],
        temperature: 0.7,
        maxTokens: 512,
      })) {
        // drain
      }

      const streamPayload = create.mock.calls[1]![0] as Record<string, unknown>;
      expect(streamPayload.max_completion_tokens).toBe(512);
      expect(streamPayload).not.toHaveProperty('max_tokens');
      expect(streamPayload).not.toHaveProperty('temperature');
      expect(streamPayload).not.toHaveProperty('prompt_cache_retention');
      provider.dispose();
    },
  );

  it('ne modifie pas azure-models.json sans preuve Azure', () => {
    expect(azureModels.preferred).toBe('gpt-4o');
  });
});
