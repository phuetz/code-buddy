import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMultiAgentModel } from '../../../src/agent/multi-agent/base-agent.js';
import { setSessionLlmRoute } from '../../../src/providers/session-llm-route.js';

const XAI = 'https://api.x.ai/v1';
const LOCAL = 'http://127.0.0.1:9/v1';

describe('resolveMultiAgentModel', () => {
  beforeEach(() => {
    vi.stubEnv('GROK_BASE_URL', undefined);
    vi.stubEnv('GROK_MODEL', 'qwen3.8:27b');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setSessionLlmRoute(null);
  });

  it('uses GROK_MODEL at the xAI address or the one of GROK_BASE_URL, after a model written for the agent', () => {
    expect(resolveMultiAgentModel(undefined, undefined, undefined)).toBe('qwen3.8:27b');
    expect(resolveMultiAgentModel(undefined, undefined, XAI)).toBe('qwen3.8:27b');
    vi.stubEnv('GROK_BASE_URL', LOCAL);
    expect(resolveMultiAgentModel(undefined, undefined, LOCAL)).toBe('qwen3.8:27b');
    expect(resolveMultiAgentModel('grok-3-latest', undefined, LOCAL)).toBe('grok-3-latest');
  });

  it('keeps an explicit per-agent override', () => {
    expect(resolveMultiAgentModel('grok-3-latest', 'claude-opus', undefined)).toBe('claude-opus');
  });

  it('follows the session at its address, whatever GROK_MODEL says', () => {
    setSessionLlmRoute({ apiKey: 'ollama', model: 'modele-local:8b', baseURL: LOCAL });
    expect(resolveMultiAgentModel(undefined, undefined, LOCAL)).toBe('modele-local:8b');
  });

  it('uses the default model of the provider served at the address, else says what to set', () => {
    vi.stubEnv('GROK_MODEL', undefined);
    expect(resolveMultiAgentModel(undefined, undefined, XAI)).toBe('grok-code-fast-1');
    expect(() => resolveMultiAgentModel(undefined, undefined, 'https://inconnu.invalid/v1')).toThrow(/-m <model>/);
  });
});
