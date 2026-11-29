import { expect, it } from 'vitest';
import { findModelToolConfig, getModelStrengths, getModelToolConfig } from '../../src/config/model-tools.js';
import { getModelPricing } from '../../src/config/model-pricing.js';
import { resolveModelRole } from '../../src/config/model-role-resolver.js';

// Captured from tranche 1 before the data migration. Keep the IDs in tests only.
// The Anthropic provider default intentionally follows the reunited 5.5 catalogue;
// historical model capabilities and prices below remain unchanged.
const models = [
  'grok-code-fast-1', 'grok-3', 'grok-4-latest', 'gpt-4o', 'gpt-4o-mini',
  'o4-mini', 'gpt-5.6-sol', 'claude-sonnet-4-20250514', 'claude-opus-4-20250514',
  'claude-haiku-4-5-20251001', 'gemini-2.5-flash', 'gemini-2.5-pro',
  'gemini-2.5-flash-lite', 'llama3.2', 'llama3.1:8b', 'qwen3:4b',
  'qwen3.8:27b', 'moondream', 'deepseek-chat', 'deepseek-r1:32b',
  'devstral-latest', 'mistral-small-latest', 'mistral-large-latest',
  'local-model', 'gemma4:12b', 'phi4', 'unknown-future-model',
  'openai/gpt-4o', 'anthropic/claude-sonnet-4-20250514', 'qwen2.5:1.5b-instruct',
];

// Capability resolution paths, captured before model-tools.ts moved to JSON:
// gateway family (bare name), `:free` tag, unknown name falling back to 32 768,
// case-insensitive full name, escaped dot, rich/lite profiles, tool limits.
const capabilityModels = [
  'moonshotai/kimi-k3', 'nvidia/nemotron-3-super-120b-a12b:free', 'fournisseur-inconnu/modele-x:free',
  'MiniMaxAI/MiniMax-M3', 'claude-opus-5-5', 'gpt-5.5', 'gpt-6.1-terra', 'moondream:1.8b',
  'qwen2.5:7b', 'lmstudio/qwen3-8b',
];

it('preserves tranche 1 capability resolution for families, tags and the 32 768 fallback', () => {
  expect(Object.fromEntries(capabilityModels.map(model => [model, {
    pattern: findModelToolConfig(model)?.model ?? null,
    capabilities: getModelToolConfig(model),
    strengths: getModelStrengths(model),
  }]))).toMatchSnapshot();
});

it('preserves tranche 1 capabilities, prices and provider defaults', () => {
  const env = { CODEBUDDY_DYNAMIC_MODELS: 'false' };
  const providers = ['xai', 'openai', 'anthropic', 'google', 'ollama', 'lmstudio', 'deepseek', 'mistral'];
  expect({
    models: Object.fromEntries(models.map(model => [model, {
      capabilities: getModelToolConfig(model),
      price: getModelPricing(model),
    }])),
    defaults: Object.fromEntries(providers.map(provider => [provider,
      resolveModelRole('primary', { provider, env }),
    ])),
  }).toMatchSnapshot();
});
