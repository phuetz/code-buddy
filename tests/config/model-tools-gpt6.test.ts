import { describe, expect, it } from 'vitest';

import { resolveChatGptReasoningEffort } from '../../src/providers/chatgpt-models.js';
import { getModelToolConfig } from '../../src/config/model-tools.js';

describe('model-tools: GPT-6 family (ChatGPT/Codex OAuth backend)', () => {
  it.each(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'])(
    '%s gets the window the backend catalogue publishes, not the 32 768 fallback',
    (model) => {
      expect(getModelToolConfig(model)).toMatchObject({
        model: 'gpt-6-*',
        supportsReasoning: true,
        supportsToolCalls: true,
        supportsVision: true,
        contextWindow: 272_000,
        maxOutputTokens: 128_000,
        patchFormat: 'unified',
        promptProfile: 'rich',
      });
      expect(getModelToolConfig(model).supportedReasoningEfforts).toEqual([
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
    },
  );

  it.each(['gpt-6.1-terra', 'gpt-6.1-sol'])('%s uses the GPT-6.1 catalogue window', (model) => {
    expect(getModelToolConfig(model)).toMatchObject({ model: 'gpt-6.1-*', contextWindow: 500_000, maxOutputTokens: 128_000 });
  });

  it('gives gpt-6.2-sol and gpt-6.2-astra their Codex catalogue windows and reasoning efforts (including ultra)', () => {
    const expectedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const sol = getModelToolConfig('gpt-6.2-sol');
    expect(sol).toMatchObject({
      model: 'gpt-6.2-sol*',
      contextWindow: 500_000,
      maxOutputTokens: 128_000,
      supportsReasoning: true,
      supportsToolCalls: true,
      supportsVision: true,
      supportedReasoningEfforts: expectedEfforts,
    });
    const astra = getModelToolConfig('gpt-6.2-astra');
    expect(astra).toMatchObject({
      model: 'gpt-6.2-astra*',
      contextWindow: 272_000,
      maxOutputTokens: 128_000,
      supportsReasoning: true,
      supportsToolCalls: true,
      supportsVision: true,
      supportedReasoningEfforts: expectedEfforts,
    });
    // Jonction d'intégration : la v2 range le profil hors ligne ChatGPT dans
    // fallbacks.json (chatgptOAuth.ultraEffortModels) ; on compare donc à ce que
    // le fournisseur accepte réellement sans catalogue de compte.
    for (const model of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
      for (const effort of expectedEfforts) {
        expect(resolveChatGptReasoningEffort(effort, model), `${model} ${effort}`).toBe(effort);
      }
    }
  });

  it('does not change the GPT-5.6 Sol entry, which describes the public API', () => {
    expect(getModelToolConfig('gpt-5.6-sol')).toMatchObject({
      model: 'gpt-5.6-sol*',
      contextWindow: 1_050_000,
    });
  });
});
