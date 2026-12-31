/** An Ollama tag names a local model, whatever cloud family its name resembles. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCommandProvider } from '../../src/commands/llm-provider-resolution.js';
import { getSettingsManager } from '../../src/utils/settings-manager.js';
import { getDirectRuntimeProviderCatalog } from '../../src/providers/provider-catalog.js';

const label = (explicitModel: string) => resolveCommandProvider({ explicitModel })?.providerLabel;

const save = (provider: string | undefined) => {
  vi.spyOn(getSettingsManager(), 'loadUserSettings').mockReturnValue({ provider } as never);
};

describe('explicit local models', () => {
  beforeEach(() => {
    for (const entry of getDirectRuntimeProviderCatalog()) {
      for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) vi.stubEnv(name, undefined);
    }
    vi.stubEnv('CODEBUDDY_PROVIDER', undefined);
    vi.stubEnv('GROK_API_KEY', 'fake-grok');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(['qwen3:8b', 'deepseek-r1:8b', 'mistral:7b', 'codellama:7b', 'gpt-oss:20b', 'mixtral:8x7b', 'gemma3n:e4b',
    'granite3:latest', 'hf.co/someone/model-gguf:Q4_K_M', 'codellama'])('%s goes to the configured Ollama', (model) => {
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
    expect(resolveCommandProvider({ explicitModel: model })).toMatchObject({
      providerLabel: 'ollama', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'ollama', model,
    });
  });

  it('recognizes a size tag even without OLLAMA_HOST', () => {
    expect(label('deepseek-r1:8b')).toBe('ollama');
  });

  it.each([
    ['ollama-cloud', 'OLLAMA_API_KEY', ['qwen3-coder:480b-cloud', 'deepseek-v3.1:671b-cloud', 'gpt-oss:cloud']],
    ['openrouter', 'OPENROUTER_API_KEY', ['deepseek/deepseek-r1:8b', 'openai/gpt-4o:custom', 'qwen/qwen3:8b', 'mistral:7b']],
  ])('respects the saved provider %s', (provider, key, models) => {
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
    vi.stubEnv(key, 'fake-hosted');
    save(provider);
    for (const model of models) expect(label(model), model).toBe(provider);
  });

  it('leaves org/model:tag to OpenRouter when only its key is set', () => {
    vi.stubEnv('GROK_API_KEY', undefined);
    vi.stubEnv('OPENROUTER_API_KEY', 'fake-router');
    expect(label('org/model:8b')).toBe('openrouter');
    expect(label('org/model:custom')).toBe('openrouter');
  });

  it('still keeps a local tag away from a first-party cloud provider', () => {
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
    for (const provider of ['grok', 'mistral', 'ollama']) {
      save(provider);
      expect(label('mistral:7b'), provider).toBe('ollama');
    }
    save(undefined);
    expect(label('someone/model:7b')).toBe('ollama');
    expect(label('qwen3-coder:480b-cloud')).toBe('ollama');
  });

  // Saved provider (or none) x model name. `keys`: what the environment holds besides Ollama.
  const openNames = ['qwen3:8b', 'llama3.3:70b', 'gemma3:27b', 'phi4', 'command-r-plus', 'qwen3', 'Qwen3.6-35B-A3B-MTP-GGUF', 'devstral-small-2'];
  const vendorNames = ['qwen/qwen3-coder', 'meta-llama/llama-3.3-70b-instruct', 'google/gemma-3-27b-it'];
  it.each<[string | undefined, Record<string, string>, string[], string]>([
    ['openrouter', { OPENROUTER_API_KEY: 'fake' }, [...openNames, ...vendorNames], 'openrouter'],
    ['lmstudio', {}, [...openNames, ...vendorNames], 'lmstudio'],
    ['lemonade', {}, [...openNames, ...vendorNames], 'lemonade'],
    ['vllm', {}, [...openNames, ...vendorNames], 'vllm'],
    ['ollama-cloud', { OLLAMA_API_KEY: 'fake' }, openNames, 'ollama-cloud'],
    // Several families without Ollama size tags: `llama-3.3-70b-versatile` is theirs, `llama3.3:70b` is not.
    ['groq', { GROQ_API_KEY: 'fake' }, ['llama-3.3-70b-versatile', 'qwen/qwen3-32b'], 'groq'],
    ['groq', { GROQ_API_KEY: 'fake' }, ['llama3.3:70b', 'qwen3:8b'], 'ollama'],
    ['cerebras', { CEREBRAS_API_KEY: 'fake' }, ['llama-3.3-70b', 'qwen-3-32b'], 'cerebras'],
    ['nvidia', { NVIDIA_API_KEY: 'fake' }, ['meta/llama-3.1-8b-instruct'], 'nvidia'],
    ['ollama', {}, [...openNames, 'someone/model', 'someone/model:7b', 'hf.co/someone/model-gguf'], 'ollama'],
    ['grok', {}, openNames, 'ollama'],
    ['mistral', { MISTRAL_API_KEY: 'fake' }, openNames, 'ollama'],
    [undefined, {}, [...openNames, 'hf.co/someone/model-gguf:Q4_K_M'], 'ollama'],
    [undefined, { GROK_API_KEY: '', OLLAMA_HOST: '', OPENROUTER_API_KEY: 'fake' }, vendorNames, 'openrouter'],
    [undefined, { GROK_API_KEY: '', OPENROUTER_API_KEY: 'fake' }, openNames, 'ollama'],
    [undefined, { GROK_API_KEY: '' }, [...openNames, ...vendorNames], 'ollama'],
  ])('with the saved provider %s and %j, %j go to %s', (provider, keys, models, expected) => {
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
    for (const [name, value] of Object.entries(keys)) vi.stubEnv(name, value || undefined);
    save(provider);
    expect(Object.fromEntries(models.map((model) => [model, label(model)])))
      .toEqual(Object.fromEntries(models.map((model) => [model, expected])));
  });

  it('keeps hosted ids on their provider', () => {
    vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
    for (const model of ['grok-4', 'deepseek-chat', 'gpt-4o', 'claude-sonnet-5-5', 'ft:gpt-4o:org::id', 'anthropic.claude-3-v1:0']) {
      expect(label(model), model).toBe('grok');
    }
  });

  it('keeps OpenRouter variants on OpenRouter', () => {
    vi.stubEnv('GROK_API_KEY', undefined);
    vi.stubEnv('OPENROUTER_API_KEY', 'fake-router');
    for (const model of ['z-ai/glm-5.2:free', 'deepseek/deepseek-r1:free', 'qwen/qwen3-coder:free']) {
      expect(label(model), model).toBe('openrouter');
    }
  });
});
