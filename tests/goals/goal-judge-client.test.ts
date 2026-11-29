import { describe, expect, it, vi } from 'vitest';
import { hasCodexCredentials } from '../../src/providers/codex-oauth.js';
import {
  isChatGptProvider,
  resolveGoalJudgeClient,
  resolveGoalJudgeClientFailOpen,
  shouldUseStandaloneChatGptJudge,
} from '../../src/goals/goal-judge-client.js';
import { isChatGptSubscriptionModel } from '../../src/providers/chatgpt-subscription-model.js';

vi.mock('../../src/providers/codex-oauth.js', () => ({
  hasCodexCredentials: vi.fn(() => true),
}));

describe('goal judge client routing', () => {
  it.each(['gpt-5.6-luna', 'gpt-6.1-sol', 'o1', 'codex-mini-latest'])(
    'creates an OAuth judge for %s from a local agent', async (model) => {
      const localClient = { getCurrentModel: () => 'qwen3:4b' };
      const provider = { apiKey: 'ollama', baseURL: 'http://127.0.0.1:11434/v1' };
      expect(shouldUseStandaloneChatGptJudge(model, provider, localClient)).toBe(true);
      const judge = await resolveGoalJudgeClient(localClient, model, provider);
      expect(judge).not.toBe(localClient);
      expect(judge.getCurrentModel?.()).toBe(model);
      expect(shouldUseStandaloneChatGptJudge(model, undefined, judge)).toBe(false);
    },
  );

  it('recognizes ChatGPT judge models and providers', () => {
    expect(isChatGptSubscriptionModel('gpt-5.5')).toBe(true);
    expect(isChatGptSubscriptionModel('gpt-5.5-thinking')).toBe(true);
    expect(isChatGptSubscriptionModel('qwen3:8b')).toBe(false);

    expect(
      isChatGptProvider({
        apiKey: 'oauth-chatgpt',
        baseURL: 'https://chatgpt.com/backend-api/codex',
        providerLabel: 'chatgpt',
      })
    ).toBe(true);
    expect(
      isChatGptProvider({
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        providerLabel: 'ollama',
      })
    ).toBe(false);
  });

  it('uses a standalone ChatGPT judge only when the agent is not already ChatGPT', () => {
    expect(
      shouldUseStandaloneChatGptJudge('gpt-5.5', {
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        providerLabel: 'ollama',
      })
    ).toBe(true);

    expect(
      shouldUseStandaloneChatGptJudge('gpt-5.5', {
        apiKey: 'oauth-chatgpt',
        baseURL: 'https://chatgpt.com/backend-api/codex',
        providerLabel: 'chatgpt',
      })
    ).toBe(false);

    expect(
      shouldUseStandaloneChatGptJudge('qwen3:8b', {
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        providerLabel: 'ollama',
      })
    ).toBe(false);
  });

  it('keeps the current client when it already appears to be ChatGPT', async () => {
    const currentClient = {
      getCurrentModel: vi.fn(() => 'gpt-5.5'),
    };

    const resolved = await resolveGoalJudgeClient(currentClient, 'gpt-5.5');
    expect(resolved).toBe(currentClient);
  });

  it('creates a ChatGPT OAuth client when a local client is asked to judge with gpt-5.5', async () => {
    const currentClient = {
      getCurrentModel: vi.fn(() => 'qwen3.5-ctx32k'),
    };

    const resolved = await resolveGoalJudgeClient(currentClient, 'gpt-5.5', {
      apiKey: 'ollama',
      baseURL: 'http://127.0.0.1:11434/v1',
      providerLabel: 'ollama',
    });

    expect(resolved).not.toBe(currentClient);
    expect(resolved.getCurrentModel?.()).toBe('gpt-5.5');
  });

  it('fails open when a standalone ChatGPT judge is requested without credentials', async () => {
    vi.mocked(hasCodexCredentials).mockReturnValueOnce(false);
    const currentClient = {
      getCurrentModel: vi.fn(() => 'qwen3.5-ctx32k'),
    };

    const resolved = await resolveGoalJudgeClientFailOpen(currentClient, 'gpt-5.5', {
      apiKey: 'ollama',
      baseURL: 'http://127.0.0.1:11434/v1',
      providerLabel: 'ollama',
    });

    expect(resolved).toBeNull();
  });
});
