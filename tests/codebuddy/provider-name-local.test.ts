/**
 * Banc de la première heure v2 (19/10, F9) : après onboard sur un Ollama
 * d'une autre machine du réseau, le pied de page du chat affichait
 * « API · qwen3.8:27b » : seul localhost/127.0.0.1 était reconnu comme local.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { CostTracker } from '../../src/utils/cost-tracker.js';

// RFC 6598 network base, used only as a synthetic fixture.
const meshNetworkUrl = `http://${[100, 64, 0, 0].join('.')}:11434/v1`;

describe('CodeBuddyClient.getProviderName for local runtimes', () => {
  beforeEach(() => {
    for (const key of ['CODEBUDDY_PROVIDER', 'OLLAMA_HOST', 'VLLM_BASE_URL', 'LMSTUDIO_BASE_URL',
      'LM_STUDIO_BASE_URL', 'CODEBUDDY_LMSTUDIO_BASE_URL', 'CODEBUDDY_PROVIDER_FALLBACK', 'CODEBUDDY_LLM_FAILOVER']) {
      vi.stubEnv(key, '');
    }
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    'http://ollama-distant.example:11434/v1',
    'http://studio-distant.example:1234/v1',
  ])('labels a remote Ollama / LM Studio endpoint as Local: %s', (baseURL) => {
    expect(new CodeBuddyClient('ollama', 'qwen3.8:27b', baseURL).getProviderName()).toBe('Local');
  });

  it('identifies the remote Ollama endpoint as local for billing', () => {
    const client = new CodeBuddyClient('local-ollama', 'llama3.1:8b', meshNetworkUrl);
    expect(client.isEffectiveTargetLocal()).toBe(true);
    const tracker = new CostTracker({ trackHistory: false, useSQLite: false });
    tracker.setBillingContext({ local: client.isEffectiveTargetLocal(), subscription: false });
    tracker.recordUsage(1248, 5, 'llama3.1:8b');
    expect(tracker.getReport().sessionCost).toBe(0);
  });

  it('does not infer free billing from a public or explicitly paid endpoint', () => {
    expect(new CodeBuddyClient('k', 'model', 'https://gateway.example:11434/v1').isEffectiveTargetLocal()).toBe(false);
    vi.stubEnv('CODEBUDDY_PROVIDER', 'openai');
    expect(new CodeBuddyClient('k', 'model', meshNetworkUrl).isEffectiveTargetLocal()).toBe(false);
  });

  it('keeps localhost and hosted APIs as before', () => {
    expect(new CodeBuddyClient('k', 'qwen3.8:27b', 'http://127.0.0.1:11434/v1').getProviderName()).toBe('Local');
    expect(new CodeBuddyClient('k', 'grok-code-fast-1', 'https://api.x.ai/v1').getProviderName()).toBe('xAI');
    expect(new CodeBuddyClient('k', 'some-model', 'https://gateway.example/v1').getProviderName()).toBe('API');
  });
});
