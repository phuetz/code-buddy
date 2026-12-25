import { expect, it, vi } from 'vitest';
import { applyPiModelRuntimeOverrides, buildSyntheticPiModel } from '../src/main/claude/pi-model-resolution';

vi.mock('@mariozechner/pi-ai', () => ({ getModel: vi.fn() }));

it.each(['anthropic', 'gemini', 'grok', 'mistral'])('keeps the configured %s proxy on a registry model', rawProvider => {
  const model = buildSyntheticPiModel('spring', rawProvider, 'openai', 'https://registry.invalid/v1');
  const customBaseUrl = 'https://proxy.invalid/v1';
  const actual = applyPiModelRuntimeOverrides(model, { rawProvider, customBaseUrl });
  expect(actual.baseUrl).toBe(customBaseUrl);
  expect(actual.id).toBe(model.id);
  expect(model.baseUrl).toBe('https://registry.invalid/v1');
});
