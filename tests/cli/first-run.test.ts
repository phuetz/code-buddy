import { describe, expect, it, vi } from 'vitest';
import {
  FIRST_RUN_LOGIN_PROMPT,
  NO_PROVIDER_GUIDANCE,
  acceptsRecommendedLogin,
  missingProviderGuidance,
  recoverFirstRunWithChatGpt,
} from '../../src/cli/first-run.js';

describe('first-run provider recovery', () => {
  it('puts buddy login first, Ollama second, and API keys last', () => {
    const login = NO_PROVIDER_GUIDANCE.indexOf('buddy login');
    const ollama = NO_PROVIDER_GUIDANCE.indexOf('Ollama');
    const grokKey = NO_PROVIDER_GUIDANCE.indexOf('GROK_API_KEY');

    expect(login).toBeGreaterThanOrEqual(0);
    expect(login).toBeLessThan(ollama);
    expect(ollama).toBeLessThan(grokKey);
    expect(NO_PROVIDER_GUIDANCE).toContain('buddy try');
    expect(NO_PROVIDER_GUIDANCE).toContain('$0 marginal cost');
    expect(NO_PROVIDER_GUIDANCE).toContain('ollama pull qwen3:8b');
    expect(NO_PROVIDER_GUIDANCE).toContain('CODEBUDDY_PROVIDER=ollama');
    expect(NO_PROVIDER_GUIDANCE).not.toContain('ollama pull qwen2.5');
  });

  it('names an expired xAI login before the generic provider steps', () => {
    expect(missingProviderGuidance()).toBe(NO_PROVIDER_GUIDANCE);
    const expired = missingProviderGuidance({ xaiLoginExpired: true });
    expect(expired.startsWith('xAI connection expired. Run `buddy login xai` to sign in again.')).toBe(true);
    expect(expired).toContain(NO_PROVIDER_GUIDANCE);
    expect(expired.indexOf('buddy login xai')).toBeLessThan(expired.indexOf('No AI provider configured'));
  });

  it('offers installed local models before asking for an account', async () => {
    const ask = vi.fn(async () => 'n');
    const setupLocal = vi.fn(async () => {});
    const login = vi.fn(async () => {});
    const recovered = await recoverFirstRunWithChatGpt({
      interactive: true, ask, login,
      probeLocal: async () => true,
      setupLocal,
      reloadProvider: async () => ({ provider: 'ollama' }),
    });
    expect(recovered).toEqual({ provider: 'ollama' });
    expect(setupLocal).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
  });

  it('defaults the interactive recommendation to yes', () => {
    expect(acceptsRecommendedLogin('')).toBe(true);
    expect(acceptsRecommendedLogin('yes')).toBe(true);
    expect(acceptsRecommendedLogin('n')).toBe(false);
    expect(FIRST_RUN_LOGIN_PROMPT).toContain('ChatGPT');
  });

  it('logs in and reloads provider state in the same first-run process', async () => {
    const login = vi.fn(async () => {});
    const reloadProvider = vi.fn(async () => ({ apiKey: 'oauth-chatgpt' }));

    const recovered = await recoverFirstRunWithChatGpt({
      interactive: true,
      ask: async () => '',
      login,
      reloadProvider,
    });

    expect(recovered).toEqual({ apiKey: 'oauth-chatgpt' });
    expect(login).toHaveBeenCalledOnce();
    expect(reloadProvider).toHaveBeenCalledOnce();
  });

  it('does not launch OAuth when the user declines or the terminal is non-interactive', async () => {
    const login = vi.fn(async () => {});
    const reloadProvider = vi.fn(async () => ({ apiKey: 'oauth-chatgpt' }));

    expect(await recoverFirstRunWithChatGpt({
      interactive: true,
      ask: async () => 'n',
      login,
      reloadProvider,
    })).toBeNull();
    expect(await recoverFirstRunWithChatGpt({
      interactive: false,
      ask: async () => 'yes',
      login,
      reloadProvider,
    })).toBeNull();
    expect(login).not.toHaveBeenCalled();
    expect(reloadProvider).not.toHaveBeenCalled();
  });
});


it('puts the next command first when local Ollama is already available', async () => {
  const { formatNoProviderGuidance } = await import('../../src/cli/first-run.js');
  expect(formatNoProviderGuidance(true).split('\n')[0]).toBe('Run buddy doctor --fix to select an installed local model.');
  expect(formatNoProviderGuidance(true)).toContain('Ollama is running');
  expect(formatNoProviderGuidance(false).split('\n')[0]).toContain('buddy onboard');
});
