import { describe, expect, it } from 'vitest';
import { localModelPurpose } from '../../src/wizard/environment-detection.js';
import { chooseOllamaModel } from '../../src/commands/try.js';

describe('local setup model purpose', () => {
  it('separates embeddings and image describers from conversational models', () => {
    expect(localModelPurpose({ name: 'nomic-embed-text:latest' })).toBe('embeddings (search indexing)');
    expect(localModelPurpose({ name: 'moondream:latest' })).toBe('vision (image descriptions)');
    expect(localModelPurpose({ name: 'my-vector-model', capabilities: ['embedding'] })).toBe('embeddings (search indexing)');
    expect(localModelPurpose({ name: 'qwen3.5:4b', capabilities: ['completion', 'tools', 'vision'] })).toBeNull();
    expect(chooseOllamaModel(['nomic-embed-text:latest', 'moondream:latest', 'qwen3:4b-instruct'])).toBe('qwen3:4b-instruct');
  });
});
