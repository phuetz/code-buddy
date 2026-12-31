import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routingState = vi.hoisted(() => ({
  candidates: [] as Array<{
    provider: string;
    model: string;
    apiKey: string;
    baseURL: string;
    isLocal: boolean;
    costInputUsdPerMtok: number;
    strengths: string[];
  }>,
  fallback: {
    model: 'local-fallback',
    apiKey: 'ollama',
    baseURL: 'http://127.0.0.1:11434/v1',
  },
  hasCodexCredentials: vi.fn(() => false),
  useRealVoiceResolver: false,
  routes: [] as Array<{ model: string; apiKey: string; baseURL?: string }>,
  selectOptions: [] as Array<{ localOnly?: boolean; requireToolCalling?: boolean }>,
  // VERIF3 T17 : le scoreboard du test renvoyait toujours `null`, donc
  // supprimer la lecture de la latence mesurée dans model-selector était
  // invisible. Il est désormais programmable par test.
  turnLatency: {} as Record<string, { latencyMs: number } | null>,
  turnLatencyCalls: [] as Array<{ provider: string; model: string; minRuns: number }>,
}));

vi.mock('../../src/fleet/model-selector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/fleet/model-selector.js')>();
  return {
    ...actual,
    selectFastestModel: vi.fn(
      async (
        task: string,
        options?: { localOnly?: boolean; requireToolCalling?: boolean },
      ) => {
        routingState.selectOptions.push({
          localOnly: options?.localOnly,
          requireToolCalling: options?.requireToolCalling,
        });
        return actual.selectFastestModel(task, {
          ...options,
          candidates: routingState.candidates as never,
          scoreboard: {
            ranking: () => [],
            measuredTurnLatency: (provider: string, model: string, minRuns: number) => {
              routingState.turnLatencyCalls.push({ provider, model, minRuns });
              return routingState.turnLatency[`${provider}/${model}`] ?? null;
            },
          } as never,
        });
      },
    ),
  };
});

vi.mock('../../src/sensory/voice-loop.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/sensory/voice-loop.js')>();
  return {
    ...actual,
    resolveVoiceModel: vi.fn(async (transcript: string) => routingState.useRealVoiceResolver
      ? actual.resolveVoiceModel(transcript, { hasCodexOAuth: () => true })
      : routingState.fallback),
  };
});

vi.mock('../../src/providers/codex-oauth.js', () => ({
  hasCodexCredentials: routingState.hasCodexCredentials,
}));

vi.mock('../../src/codebuddy/client.js', () => ({
  CHATGPT_RESPONSES_BASE_URL: 'https://chatgpt.com/backend-api/codex',
  CHATGPT_OAUTH_SENTINEL: 'oauth-chatgpt',
}));

vi.mock('../../src/agent/codebuddy-agent.js', () => {
  class FakeCodeBuddyAgent {
    readonly systemPromptReady = Promise.resolve();

    constructor(apiKey: string, baseURL: string | undefined, model: string) {
      routingState.routes.push({ model, apiKey, baseURL });
    }

    async getMCPReady(): Promise<void> {}

    async *processUserMessageStream(): AsyncGenerator<{ type: string }> {
      yield { type: 'done' };
    }

    async processUserMessage(): Promise<Array<{ type: string; content: string }>> {
      return [{ type: 'assistant', content: 'Route prête.' }];
    }

    getChatHistory(): Array<{ type: string; content: string }> {
      return [{ type: 'assistant', content: 'Route prête.' }];
    }

    abortCurrentOperation(): void {}

    dispose(): void {}
  }

  return { CodeBuddyAgent: FakeCodeBuddyAgent };
});

import { makeAgentReply } from '../../src/sensory/agent-reply.js';
import { CHATGPT_RESPONSES_BASE_URL } from '../../src/codebuddy/client.js';

const SAVED_ENV = {
  agentModel: process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL,
  localOnly: process.env.CODEBUDDY_SENSORY_SPEAK_LOCAL_ONLY,
};

describe('agent-reply ACT model routing', () => {
  beforeEach(() => {
    delete process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL;
    delete process.env.CODEBUDDY_SENSORY_SPEAK_LOCAL_ONLY;
    routingState.candidates.length = 0;
    routingState.routes.length = 0;
    routingState.selectOptions.length = 0;
    routingState.turnLatencyCalls.length = 0;
    for (const key of Object.keys(routingState.turnLatency)) {
      delete routingState.turnLatency[key];
    }
    routingState.hasCodexCredentials.mockReset().mockReturnValue(false);
    routingState.useRealVoiceResolver = false;
    Object.assign(routingState.fallback, {
      model: 'local-fallback', apiKey: 'ollama', baseURL: 'http://127.0.0.1:11434/v1',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (SAVED_ENV.agentModel === undefined) {
      delete process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL;
    } else {
      process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = SAVED_ENV.agentModel;
    }
    if (SAVED_ENV.localOnly === undefined) {
      delete process.env.CODEBUDDY_SENSORY_SPEAK_LOCAL_ONLY;
    } else {
      process.env.CODEBUDDY_SENSORY_SPEAK_LOCAL_ONLY = SAVED_ENV.localOnly;
    }
  });

  it('keeps ACT routing local when local-only privacy is enabled', async () => {
    process.env.CODEBUDDY_SENSORY_SPEAK_LOCAL_ONLY = 'true';
    routingState.candidates.push(
      {
        provider: 'cloud',
        model: 'cloud-fast',
        apiKey: 'cloud-key',
        baseURL: 'https://cloud.example/v1',
        isLocal: false,
        costInputUsdPerMtok: 0,
        strengths: ['fast', 'tool-calling'],
      },
      {
        provider: 'ollama',
        model: 'qwen3:14b',
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        isLocal: true,
        costInputUsdPerMtok: 0,
        strengths: ['tool-calling'],
      },
    );

    const reply = makeAgentReply({ summarize: async (output) => output });
    await expect(reply('inspecte le dépôt')).resolves.toBe('Route prête.');

    expect(routingState.selectOptions).toEqual([
      { requireToolCalling: true, localOnly: true },
    ]);
    expect(routingState.routes).toEqual([
      {
        model: 'qwen3:14b',
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
      },
    ]);
  });

  it('prefers the model with a measured TTFM over the heuristic favourite', async () => {
    // Heuristique seule : qwen3:14b ≈ 8 s, qwen3:70b ≈ 36 s → le 14b gagne.
    // Une latence de tour RÉELLEMENT mesurée sur le 70b doit renverser l'ordre.
    routingState.candidates.push(
      {
        provider: 'ollama',
        model: 'qwen3:14b',
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        isLocal: true,
        costInputUsdPerMtok: 0,
        strengths: ['tool-calling'],
      },
      {
        provider: 'ollama',
        model: 'qwen3:70b',
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
        isLocal: true,
        costInputUsdPerMtok: 0,
        strengths: ['tool-calling'],
      },
    );
    routingState.turnLatency['ollama/qwen3:70b'] = { latencyMs: 400 };

    const reply = makeAgentReply({ summarize: async (output) => output });
    await expect(reply('inspecte le dépôt')).resolves.toBe('Route prête.');

    // La latence mesurée est bien LUE, pour chaque candidat, avec le minimum
    // de mesures exigé.
    expect(routingState.turnLatencyCalls).toEqual([
      { provider: 'ollama', model: 'qwen3:14b', minRuns: 3 },
      { provider: 'ollama', model: 'qwen3:70b', minRuns: 3 },
    ]);
    expect(routingState.routes).toEqual([
      {
        model: 'qwen3:70b',
        apiKey: 'ollama',
        baseURL: 'http://127.0.0.1:11434/v1',
      },
    ]);
  });

  it.each(['gpt-5.6-luna', 'gpt-5.5', 'codex-mini-latest', 'o3', 'gpt-6.1-terra'])(
    'routes pinned %s through ChatGPT Responses with simulated OAuth credentials', async (model) => {
      vi.stubEnv('CODEBUDDY_PROVIDER', 'chatgpt-oauth');
      process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = model;
      routingState.hasCodexCredentials.mockReturnValue(true);

      const reply = makeAgentReply({ summarize: async (output) => output });
      await expect(reply('inspecte le dépôt')).resolves.toBe('Route prête.');

      expect(routingState.routes).toEqual([
        { model, apiKey: 'oauth-chatgpt', baseURL: CHATGPT_RESPONSES_BASE_URL },
      ]);
      expect(routingState.hasCodexCredentials).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['https://api.openai.com/v1', 'offline', false],
    ['https://api.anthropic.com/v1', 'offline', true],
    ['http://127.0.0.1:11434/v1', 'offline', true],
    ['https://api.openai.com/v1', 'local', true],
    ['https://api.openai.com/v1', 'oauth-chatgpt', true],
  ] as const)('keeps the voice fallback for %s with %s (explicit %s)', async (baseURL, apiKey, explicit) => {
    vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL', 'gpt-6.2-sol');
    vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_BASE_URL', explicit ? baseURL : undefined);
    Object.assign(routingState.fallback, { model: 'voice-default', apiKey, baseURL });
    const reply = makeAgentReply({ summarize: async output => output });
    await reply('inspecte le dépôt');
    expect(routingState.routes).toEqual([{ model: 'voice-default', apiKey, baseURL }]);
  });

  it('keeps the ACT pin when the voice route is already explicitly on the paid OpenAI API', async () => {
    const baseURL = 'https://api.openai.com/v1';
    vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL', 'gpt-6.2-sol');
    vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_BASE_URL', baseURL);
    Object.assign(routingState.fallback, { model: 'gpt-6-luna', apiKey: 'offline', baseURL });
    const reply = makeAgentReply({ summarize: async (output) => output });
    await reply('inspecte le dépôt');
    expect(routingState.routes).toEqual([{ model: 'gpt-6.2-sol', apiKey: 'offline', baseURL }]);
  });

  it.each(['gpt-5.5', 'gpt-5.6-luna'])(
    'uses the fallback model name when pinned %s has no OAuth credentials', async (model) => {
      process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = model;

      const reply = makeAgentReply({ summarize: async (output) => output });
      await expect(reply('inspecte le dépôt')).resolves.toBe('Route prête.');

      expect(routingState.hasCodexCredentials).toHaveBeenCalledOnce();
      expect(routingState.routes).toEqual([
        {
          model: 'local-fallback',
          apiKey: 'ollama',
          baseURL: 'http://127.0.0.1:11434/v1',
        },
      ]);
    },
  );

  it('retains a pinned local model even when OAuth credentials are available', async () => {
    process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = 'qwen3:4b';
    routingState.hasCodexCredentials.mockReturnValue(true);
    const reply = makeAgentReply({ summarize: async output => output });
    await reply('inspecte le dépôt');
    expect(routingState.routes).toEqual([
      { model: 'qwen3:4b', apiKey: 'ollama', baseURL: 'http://127.0.0.1:11434/v1' },
    ]);
    expect(routingState.hasCodexCredentials).not.toHaveBeenCalled();
  });
  // 7/11/2026 : Lisa vocale répondait « 404 model 'gpt-5.6-luna' not found ». La copie locale de
  // la règle ChatGPT ne connaissait que gpt-5.2/gpt-5.5 : un modèle plus récent épinglé partait
  // vers le repli local (Ollama) au lieu du backend OAuth ChatGPT.
  it.each(['gpt-5.6-luna', 'gpt-6-sol'])(
    'routes a pinned recent ChatGPT model (%s) to the OAuth backend, not to Ollama',
    async (model) => {
      process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = model;
      routingState.hasCodexCredentials.mockReturnValue(true);

      const reply = makeAgentReply({ summarize: async (output) => output });
      await expect(reply('inspecte le dépôt')).resolves.toBe('Route prête.');

      expect(routingState.routes).toEqual([
        {
          model,
          apiKey: 'oauth-chatgpt',
          baseURL: 'https://chatgpt.com/backend-api/codex',
        },
      ]);
    },
  );

  // Relecture Sol (7/11) : la règle partagée (/^gpt-[56]/) prendrait un modèle Ollama nommé
  // `gpt-5.6-local:latest` pour un modèle ChatGPT ; un tag ou un préfixe de passerelle reste local.
  it.each(['qwen3:14b', 'gpt-5.6-local:latest', 'openrouter/gpt-5.6-luna'])(
    'keeps a pinned local or gateway model (%s) on the local route',
    async (model) => {
      process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = model;
      routingState.hasCodexCredentials.mockReturnValue(true);

      const reply = makeAgentReply({ summarize: async (output) => output });
      await expect(reply('inspecte le dépôt')).resolves.toBe('Route prête.');

      expect(routingState.hasCodexCredentials).not.toHaveBeenCalled();
      expect(routingState.routes).toEqual([
        {
          model,
          apiKey: 'ollama',
          baseURL: 'http://127.0.0.1:11434/v1',
        },
      ]);
    },
  );

  describe.each(['qwen3:14b', 'gpt-5.6-local:latest', 'openrouter/gpt-5.3-codex'])(
    'ACT pin %s with an OAuth fallback',
    (model) => {
      it.each(['FAST', 'FACT'])('uses the local endpoint when the real %s resolver selects OAuth', async (lane) => {
        vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL', model);
        vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_MODEL', lane === 'FACT' ? 'local-fallback' : 'gpt-5.6-luna');
        vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_FACT_MODEL', lane === 'FACT' ? 'gpt-5.6-luna' : undefined);
        vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_BASE_URL', 'http://127.0.0.1:11435/v1');
        vi.stubEnv('CODEBUDDY_VISION_BASE_URL', 'http://127.0.0.1:11436/v1');
        vi.stubEnv('OLLAMA_API_KEY', undefined);
        routingState.useRealVoiceResolver = true;
        const { resolveVoiceModel } = await import('../../src/sensory/voice-loop.js');
        const fallback = await resolveVoiceModel('Pourquoi le ciel est bleu ?');
        expect(fallback).toMatchObject({
          apiKey: 'oauth-chatgpt', baseURL: 'https://chatgpt.com/backend-api/codex',
        });
        expect(fallback.reason).toContain(lane === 'FACT' ? 'SPEAK_FACT_MODEL' : 'SPEAK_MODEL');

        const reply = makeAgentReply({ summarize: async (output) => output });
        await expect(reply('Pourquoi le ciel est bleu ?')).resolves.toBe('Route prête.');
        expect(routingState.routes).toEqual([
          { model, apiKey: 'local', baseURL: 'http://127.0.0.1:11435/v1' },
        ]);
      });
    },
  );

  it.each([
    ['oauth-chatgpt', 'https://unrelated.example/v1', 'http://127.0.0.1:11436/v1'],
    ['unused', 'https://chatgpt.com/backend-api/codex/responses', 'http://127.0.0.1:11437/v1'],
  ])('rejects an OAuth fallback identified by key %s or endpoint %s', async (apiKey, baseURL, localURL) => {
    vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL', 'qwen3:14b');
    vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_BASE_URL', undefined);
    vi.stubEnv('CODEBUDDY_VISION_BASE_URL', apiKey === 'oauth-chatgpt' ? localURL : undefined);
    vi.stubEnv('OLLAMA_HOST', apiKey === 'oauth-chatgpt' ? 'http://127.0.0.1:11438' : localURL.replace('/v1', ''));
    vi.stubEnv('OLLAMA_API_KEY', 'local-test-key');
    Object.assign(routingState.fallback, { apiKey, baseURL });

    const reply = makeAgentReply({ summarize: async (output) => output });
    await reply('inspecte le dépôt');
    expect(routingState.routes).toEqual([
      { model: 'qwen3:14b', apiKey: apiKey === 'oauth-chatgpt' ? 'local' : 'local-test-key', baseURL: localURL },
    ]);
  });
});
