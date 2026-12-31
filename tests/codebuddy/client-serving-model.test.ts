import { expect, it } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';

it('names the failover model while it answers, then the configured one', () => {
  const client = new CodeBuddyClient('clé-de-test', 'grok-code-fast-1', 'https://api.x.ai/v1');
  const internals = client as unknown as { activeFallback?: { model: string; baseURL: string; provider: string } };
  expect(client.getServingModel()).toBe('grok-code-fast-1');
  internals.activeFallback = { model: 'qwen3:8b', baseURL: 'http://127.0.0.1:11434/v1', provider: 'ollama' };
  expect(client.getServingModel()).toBe('qwen3:8b');
  expect(client.getCurrentModel()).toBe('grok-code-fast-1');
  internals.activeFallback = undefined;
  expect(client.getServingModel()).toBe('grok-code-fast-1');
});
