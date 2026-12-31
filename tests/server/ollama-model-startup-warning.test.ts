import { describe, expect, it } from 'vitest';
import { checkServerOllamaModel } from '../../src/server/ollama-model-startup-warning.js';

// Essai réel du 21/11, point 7 : OLLAMA_HOST posé sans OLLAMA_MODEL → modèle
// du catalogue, parfois absent de l'Ollama visé, sans aucun avertissement.
function tagsFetch(names: string[] | null): typeof fetch {
  return (async () => {
    if (names === null) throw new Error('ECONNREFUSED');
    return new Response(JSON.stringify({ models: names.map((name) => ({ name })) }), { status: 200 });
  }) as unknown as typeof fetch;
}

const BASE = 'http://127.0.0.1:11434/v1';

describe('checkServerOllamaModel', () => {
  it('warns when the catalogue default model is not installed and OLLAMA_MODEL is unset', async () => {
    const warning = await checkServerOllamaModel({
      provider: 'ollama', baseURL: BASE, model: 'qwen3:8b', env: {},
      fetchImpl: tagsFetch(['qwen3:4b-instruct', 'nomic-embed-text:latest']),
    });
    expect(warning).toContain('"qwen3:8b"');
    expect(warning).toContain('OLLAMA_MODEL is not set');
    expect(warning).toContain('qwen3:4b-instruct');
    expect(warning).toContain('ollama pull qwen3:8b');
  });

  it('says "configured" when OLLAMA_MODEL names a missing model', async () => {
    const warning = await checkServerOllamaModel({
      provider: 'ollama', baseURL: BASE, model: 'absent:1b', env: { OLLAMA_MODEL: 'absent:1b' },
      fetchImpl: tagsFetch(['qwen3:4b-instruct']),
    });
    expect(warning).toContain('(configured)');
  });

  it('does not take GROK_MODEL for a choice made for Ollama', async () => {
    const warning = await checkServerOllamaModel({
      provider: 'ollama', baseURL: BASE, model: 'qwen3:8b', env: { GROK_MODEL: 'grok-4-latest' },
      fetchImpl: tagsFetch(['qwen3:4b-instruct']),
    });
    expect(warning).toContain('OLLAMA_MODEL is not set');
  });

  it('stays silent when the model is installed, including the implicit :latest tag', async () => {
    expect(await checkServerOllamaModel({
      provider: 'ollama', baseURL: BASE, model: 'qwen3:8b', env: {}, fetchImpl: tagsFetch(['qwen3:8b']),
    })).toBeNull();
    expect(await checkServerOllamaModel({
      provider: 'ollama', baseURL: BASE, model: 'llama3.2', env: {}, fetchImpl: tagsFetch(['llama3.2:latest']),
    })).toBeNull();
  });

  it('stays silent when Ollama is unreachable or the provider is not Ollama', async () => {
    expect(await checkServerOllamaModel({
      provider: 'ollama', baseURL: BASE, model: 'qwen3:8b', env: {}, fetchImpl: tagsFetch(null),
    })).toBeNull();
    expect(await checkServerOllamaModel({
      provider: 'grok', baseURL: 'https://api.x.ai/v1', model: 'grok-code-fast-1', env: {},
      fetchImpl: tagsFetch([]),
    })).toBeNull();
  });
});
