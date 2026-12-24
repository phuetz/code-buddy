import { describe, expect, it } from 'vitest';

import {
  isOllamaSelectionCurrent,
  resolveOllamaModel,
  selectOllamaModel,
} from '../../src/doctor/index.js';

describe('doctor Ollama selection', () => {
  it('chooses a small tool-calling instruct model instead of a larger rag model', () => {
    const gibibyte = 1024 ** 3;
    const selection = selectOllamaModel(
      [
        { name: 'gemma4-moe-rag:latest', sizeBytes: 15 * gibibyte },
        { name: 'qwen3:4b-instruct', sizeBytes: 4 * gibibyte },
      ],
      20 * gibibyte,
    );

    expect(selection.model).toBe('qwen3:4b-instruct');
    expect(selection.reason).toContain('tool-calling');
    expect(selection.reason).toContain('4.0 GiB < 20.0 GiB');
  });

  // Relecture « première heure » (16/10/2026) : `doctor --fix` doit choisir le
  // même modèle que l'assistant, le plus capable qui tient en mémoire, et non
  // le plus petit dont le nom contient « instruct ».
  it('prefers a medium tool-calling model for the first run', () => {
    const gibibyte = 1024 ** 3;
    const selection = selectOllamaModel(
      [
        { name: 'qwen3.5-4b-ctx32k:latest', sizeBytes: 3389983751, parameterSize: '4.7B' },
        { name: 'qwen3:4b-instruct', sizeBytes: 2497293819, parameterSize: '4.0B' },
        { name: 'nomic-embed-text:latest', sizeBytes: 274302450, parameterSize: '137M' },
        { name: 'qwen3.8-ctx32k:latest', sizeBytes: 17741861244, parameterSize: '27.3B' },
        { name: 'gemma4:12b', sizeBytes: 7556508396, parameterSize: '11.9B' },
        { name: 'qwen2.5:7b-instruct', sizeBytes: 4683087332, parameterSize: '7.6B' },
      ],
      45 * gibibyte,
    );

    expect(selection.model).toBe('gemma4:12b');
    expect(selection.reason).toContain('tool-calling');
  });

  it('returns no choice when every installed model is unsuitable or too large', () => {
    const gibibyte = 1024 ** 3;
    const selection = selectOllamaModel(
      [
        { name: 'nomic-embed-text:latest', sizeBytes: 1 * gibibyte },
        { name: 'qwen3:32b-instruct', sizeBytes: 24 * gibibyte },
      ],
      20 * gibibyte,
    );

    expect(selection.model).toBeNull();
    expect(selection.reason).toContain('no installed model meets');
  });

  it('rejects a stale default model and selects an advertised tag', () => {
    const models = ['qwen3:4b-instruct', 'qwen2.5:1.5b-instruct'];
    const settings = { provider: 'ollama', defaultModel: 'grok-code-fast-1' };

    expect(isOllamaSelectionCurrent(models, settings)).toBe(false);
    expect(resolveOllamaModel(models, settings)).toBe('qwen3:4b-instruct');
  });

  it('keeps a current model and refuses to select when none is reachable', () => {
    const models = ['qwen3:4b-instruct'];
    const settings = { provider: 'ollama', model: 'qwen3:4b-instruct', defaultModel: 'qwen3:4b-instruct' };

    expect(isOllamaSelectionCurrent(models, settings)).toBe(true);
    expect(resolveOllamaModel([], settings)).toBeUndefined();
  });
});

// Banc v2 rejoué (19/10) : sur un Ollama d'une autre machine, doctor jugeait
// « ce qui tient » avec la RAM libre de cette machine-ci (« 22.3 GiB < 51.1 GiB
// free RAM ») : un modèle plus gros que la RAM locale était écarté à tort.
describe('doctor Ollama selection on a remote server', () => {
  const gibibyte = 1024 ** 3;
  const candidates = [
    { name: 'qwen3.6:35b-a3b-q4_K_M', sizeBytes: 22 * gibibyte, parameterSize: '36B' },
    { name: 'qwen3.8:27b', sizeBytes: 17 * gibibyte, parameterSize: '27.3B' },
  ];

  it('does not filter by local RAM and does not quote it', () => {
    const selection = selectOllamaModel(candidates, 8 * gibibyte, { remote: true });
    expect(selection.model).toBe('qwen3.6:35b-a3b-q4_K_M');
    expect(selection.reason).not.toContain('free RAM');
    expect(selection.reason).toContain('remote');
  });

  it('keeps the local RAM rule for a local server', () => {
    expect(selectOllamaModel(candidates, 20 * gibibyte).model).toBe('qwen3.8:27b');
  });
});

it('does not adopt a tag stored for a different server', () => {
  const versions = ['first', 'second'];
  const settings = { provider: 'vllm', model: 'second', defaultModel: 'second' };
  expect(isOllamaSelectionCurrent(versions, settings)).toBe(false);
  expect(resolveOllamaModel(versions, settings)).toBe('first');
});

it('accepts the Ollama tag kept next to another saved provider', () => {
  const settings = { provider: 'grok', defaultModel: 'grok-4-latest', providerModels: { ollama: 'qwen3:4b-instruct' } };
  expect(isOllamaSelectionCurrent(['qwen3:4b-instruct'], settings)).toBe(true);
  expect(isOllamaSelectionCurrent(['other:8b'], settings)).toBe(false);
  expect(isOllamaSelectionCurrent(['qwen3:4b-instruct'], { providerModels: settings.providerModels })).toBe(true);
  expect(resolveOllamaModel(['other:8b', 'qwen3:4b-instruct'], { providerModels: settings.providerModels })).toBe('qwen3:4b-instruct');
});
