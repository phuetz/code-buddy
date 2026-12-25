import { describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import type { ChatEntry } from '../../src/agent/types.js';
import {
  NO_TRY_PROVIDER_MESSAGE,
  isChatOnlyModel,
  TRY_DEMO_PROMPT,
  chooseOllamaModel,
  createTryCommand,
  resolveTryProvider,
  runTryDemo,
  type TryProvider,
} from '../../src/commands/try.js';

const chatGptProvider: TryProvider = {
  kind: 'chatgpt',
  label: 'ChatGPT OAuth',
  apiKey: 'oauth-chatgpt',
  baseURL: 'https://chatgpt.com/backend-api/codex',
  model: 'gpt-6-sol',
};

describe('buddy try', () => {
  it.each([
    ['empty context', {}, 'http://127.0.0.1:11434'],
    ['base URL alias', { OLLAMA_BASE_URL: 'http://chosen.example.test:11434' }, 'http://chosen.example.test:11434'],
  ] as const)('uses the provided environment context for %s', async (_label, env, expectedHost) => {
    vi.stubEnv('OLLAMA_HOST', 'http://ambient.example.test:11434');
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ models: [{ name: 'fixture-model' }] })));
    try {
      const provider = await resolveTryProvider({ env, hasChatGptCredentials: () => false, fetchImpl });
      expect(fetchImpl).toHaveBeenCalledWith(`${expectedHost}/api/tags`, expect.anything());
      expect(provider?.baseURL).toBe(`${expectedHost}/v1`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['http://remote:11434', 'http://remote:11434/v1'])('recognizes Ollama at %s without duplicating v1', async (baseUrlOverride) => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input) === 'http://remote:11434/api/tags'
      ? new Response(JSON.stringify({ models: [{ name: 'test-model' }] }))
      : new Response('', { status: 404 }));
    const provider = await resolveTryProvider({ env: {}, baseUrlOverride, modelOverride: 'test-model', fetchImpl });
    expect(provider?.baseURL).toBe('http://remote:11434/v1');
  });
  it('preserves a non-Ollama endpoint when the tags probe fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', { status: 404 }));
    const provider = await resolveTryProvider({ env: {}, baseUrlOverride: 'http://compatible:8000', modelOverride: 'test-model', fetchImpl });
    expect(provider?.baseURL).toBe('http://compatible:8000');
  });
  // M-code-buddy-019 : un serveur qui ne sert que `/v1/…` (Ollama derrière un proxy,
  // ou tout serveur OpenAI-compatible) et répond 404 à `/api/tags` et à la racine.
  const serveOnly = (served: Record<string, unknown>) => vi.fn<typeof fetch>(async (input) => {
    const body = served[String(input)];
    return body === undefined ? new Response('404 page not found', { status: 404 }) : new Response(JSON.stringify(body));
  });
  it('adds the missing /v1 prefix when only /v1/models answers', async () => {
    const fetchImpl = serveOnly({ 'http://remote:8080/v1/models': { data: [{ id: 'test-model' }] } });
    const provider = await resolveTryProvider({ env: {}, baseUrlOverride: 'http://remote:8080', modelOverride: 'test-model', fetchImpl });
    expect(provider?.baseURL).toBe('http://remote:8080/v1');
  });
  it('keeps a root endpoint whose own /models answers', async () => {
    const fetchImpl = serveOnly({
      'http://compatible:8000/models': { data: [{ id: 'test-model' }] },
      'http://compatible:8000/v1/models': { data: [{ id: 'test-model' }] },
    });
    const provider = await resolveTryProvider({ env: {}, baseUrlOverride: 'http://compatible:8000', modelOverride: 'test-model', fetchImpl });
    expect(provider?.baseURL).toBe('http://compatible:8000');
  });
  it('uses a key of the environment with its own service only', async () => {
    const at = async (baseUrlOverride: string, env: Record<string, string>) => (await resolveTryProvider({
      env, baseUrlOverride, modelOverride: 'test-model', fetchImpl: vi.fn<typeof fetch>(async () => new Response('', { status: 404 })),
    }))?.apiKey;
    for (const name of ['OPENAI_API_KEY', 'GROK_API_KEY']) expect(await at('http://remote:8080/v1', { [name]: 'made-up' })).toBe('local');
    expect(await at('https://api.openai.com/v1', { OPENAI_API_KEY: 'made-up', GROK_API_KEY: 'other' })).toBe('made-up');
    expect(await at('http://remote:8080/v1', { OPENAI_API_KEY: 'made-up', OPENAI_BASE_URL: 'http://remote:8080/v1' })).toBe('made-up');
    expect(await at('https://openrouter.ai/api/v1', { OPENROUTER_API_KEY: 'made-up', GROK_API_KEY: 'other' })).toBe('made-up');
  });
  it('does not duplicate a /v1 the user already gave to a /v1-only server', async () => {
    const fetchImpl = serveOnly({ 'http://remote:8080/v1/models': { data: [{ id: 'test-model' }] } });
    const provider = await resolveTryProvider({ env: {}, baseUrlOverride: 'http://remote:8080/v1/', modelOverride: 'test-model', fetchImpl });
    expect(provider?.baseURL).toBe('http://remote:8080/v1');
    expect(fetchImpl).not.toHaveBeenCalledWith('http://remote:8080/v1/v1/models', expect.anything());
  });
  it.each(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GROK_API_KEY'])('accepts %s when API billing is explicitly selected', async key => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = await resolveTryProvider({
      env: { [key]: 'test-placeholder-key' },
      useApiKey: true,
      hasChatGptCredentials: () => false,
      fetchImpl,
    });
    expect(provider).toMatchObject({ kind: 'api', apiKey: 'test-placeholder-key' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('advertises the explicit API-key route when no free provider is available', () => {
    expect(NO_TRY_PROVIDER_MESSAGE).toContain('buddy try --use-api-key');
    expect(NO_TRY_PROVIDER_MESSAGE).toContain('OPENAI_API_KEY');
    expect(NO_TRY_PROVIDER_MESSAGE).toContain('ANTHROPIC_API_KEY');
    expect(NO_TRY_PROVIDER_MESSAGE).toContain('GROK_API_KEY');
  });
  it('prefers a coding-oriented Ollama model while honoring an installed request', () => {
    const models = ['llama3.2:latest', 'qwen2.5-coder:7b', 'devstral:latest'];

    // qwen2.5-coder:7b is chat-only (supportsToolCalls: false): the demo edits
    // files, so the tool-capable devstral wins even though the coder regex ranks first.
    expect(chooseOllamaModel(models)).toBe('devstral:latest');
    expect(chooseOllamaModel(models, 'qwen2.5-coder:7b')).toBe('qwen2.5-coder:7b');
    expect(chooseOllamaModel(['llama3.2:latest', 'qwen2.5-coder:7b'])).toBe('qwen2.5-coder:7b');
    expect(chooseOllamaModel(['llama3.2:latest', 'qwen3:8b'])).toBe('qwen3:8b');
    expect(chooseOllamaModel([])).toBeNull();
  });

  it('names a chat-only model as the likely cause when the demo test stays red', async () => {
    const errors: string[] = [];
    const code = await runTryDemo({
      verbose: true,
      resolveProvider: async () => ({
        kind: 'ollama', label: 'Ollama', apiKey: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b',
      } as TryProvider),
      createWorkspace: async () => '/tmp/code-buddy-try-test',
      createAgent: async () => ({
        systemPromptReady: Promise.resolve(),
        processUserMessage: async () => [],
        dispose: vi.fn(),
      }),
      verify: async () => ({ success: false, output: 'no test file' }),
      stdout: () => {},
      stderr: (m: string) => errors.push(m),
    });
    expect(code).toBe(1);
    const text = errors.join('\n');
    expect(text).toContain('qwen2.5-coder:7b is chat-only');
    expect(text).toContain('ollama pull qwen3:8b');
  });

  it('flags chat-only models and recommends a tool-capable pull', () => {
    expect(isChatOnlyModel('qwen2.5-coder:7b')).toBe(true);
    expect(isChatOnlyModel('qwen3:8b')).toBe(false);
    expect(isChatOnlyModel(undefined)).toBe(false);
    expect(NO_TRY_PROVIDER_MESSAGE).toContain('ollama pull qwen3:8b');
    expect(NO_TRY_PROVIDER_MESSAGE).not.toContain('ollama pull qwen2.5');
  });

  it('uses ChatGPT OAuth before probing Ollama', async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const provider = await resolveTryProvider({
      env: {},
      hasChatGptCredentials: () => true,
      fetchImpl,
    });

    expect(provider).toMatchObject(chatGptProvider);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('probes localhost and selects an installed Ollama model as the fallback', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      models: [{ name: 'llama3.2:latest' }, { name: 'qwen3-coder:30b' }],
    }), { status: 200 }));

    const provider = await resolveTryProvider({
      env: {},
      hasChatGptCredentials: () => false,
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:11434/api/tags',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(provider).toMatchObject({
      kind: 'ollama',
      apiKey: 'ollama',
      baseURL: 'http://127.0.0.1:11434/v1',
      model: 'qwen3-coder:30b',
    });
  });

  it('uses the requested model when it is installed on Ollama', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      models: [{ name: 'qwen2.5:1.5b-instruct' }, { name: 'devstral:latest' }],
    }), { status: 200 }));

    const provider = await resolveTryProvider({
      env: {},
      hasChatGptCredentials: () => false,
      modelOverride: 'qwen2.5:1.5b-instruct',
      fetchImpl,
    });

    expect(provider?.model).toBe('qwen2.5:1.5b-instruct');
  });

  it('keeps an explicit Ollama provider local even when ChatGPT OAuth exists', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      models: [{ name: 'qwen2.5:1.5b-instruct' }],
    }), { status: 200 }));

    const provider = await resolveTryProvider({
      env: { CODEBUDDY_PROVIDER: 'ollama' },
      hasChatGptCredentials: () => true,
      modelOverride: 'qwen2.5:1.5b-instruct',
      fetchImpl,
    });

    expect(provider).toMatchObject({
      kind: 'ollama',
      model: 'qwen2.5:1.5b-instruct',
      apiKey: 'ollama',
    });
  });

  it('explains login first and Ollama second when neither free provider is ready', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const createAgent = vi.fn();

    const exitCode = await runTryDemo({
      resolveProvider: async () => null,
      createAgent,
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    });

    expect(exitCode).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([NO_TRY_PROVIDER_MESSAGE]);
    expect(stderr[0]!.indexOf('buddy login')).toBeLessThan(stderr[0]!.indexOf('Ollama'));
    expect(NO_TRY_PROVIDER_MESSAGE).toContain('ollama serve');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('runs the scripted agent in an isolated workspace and verifies its test', async () => {
    const stdout: string[] = [];
    const dispose = vi.fn();
    const entries: ChatEntry[] = [
      {
        type: 'tool_call',
        content: 'write',
        timestamp: new Date(),
        toolCall: {
          id: 'call_1',
          type: 'function',
          function: { name: 'write_file', arguments: '{}' },
        },
      },
      {
        type: 'assistant',
        content: 'Two files created, tests green.',
        timestamp: new Date(),
      },
    ];
    const processUserMessage = vi.fn(async () => entries);
    const createAgent = vi.fn(async () => ({
      systemPromptReady: Promise.resolve(),
      processUserMessage,
      dispose,
    }));
    const verify = vi.fn(async () => ({ success: true, output: '# pass 4\n# fail 0' }));

    const exitCode = await runTryDemo({
      resolveProvider: async () => chatGptProvider,
      createWorkspace: async () => '/tmp/code-buddy-try-test',
      createAgent,
      verify,
      stdout: (message) => stdout.push(message),
    });

    expect(exitCode).toBe(0);
    expect(createAgent).toHaveBeenCalledWith(chatGptProvider, '/tmp/code-buddy-try-test');
    expect(processUserMessage).toHaveBeenCalledWith(TRY_DEMO_PROMPT, { surface: 'cli' });
    expect(verify).toHaveBeenCalledWith('/tmp/code-buddy-try-test');
    expect(stdout.join('\n')).toContain('Tools used: write_file');
    expect(stdout.join('\n')).toContain('✅ Demo succeeded');
    expect(dispose).toHaveBeenCalledWith({ skipSessionLearning: true });
  });

  it('fait taire la télémétrie pendant la démo, et restaure le niveau ensuite', async () => {
    // `try` est la première commande qu'un nouvel utilisateur lance : la télémétrie de l'agent
    // noyait les huit lignes qui racontent la démo. Le silence est donc le défaut de la CLI.
    const precedentEnv = process.env.LOG_LEVEL;
    const { logger } = await import('../../src/utils/logger.js');
    const precedentLogger = logger.getLevel();
    process.env.LOG_LEVEL = 'warn';
    logger.setLevel('warn');
    const niveauPendantLaDemo: Array<string | undefined> = [];

    try {
      await runTryDemo({
        verbose: false,
        resolveProvider: async () => chatGptProvider,
        createWorkspace: async () => '/tmp/code-buddy-try-test',
        createAgent: async () => ({
          systemPromptReady: Promise.resolve(),
          processUserMessage: async () => {
            niveauPendantLaDemo.push(logger.getLevel());
            return [];
          },
          dispose: vi.fn(),
        }),
        verify: async () => ({ success: true, output: '# pass 1' }),
        stdout: () => {},
      });

      // On vérifie le NIVEAU EFFECTIF du logger, pas la variable d'environnement : le logger
      // est un singleton qui lit `LOG_LEVEL` à l'import, donc poser la variable ne l'affecte
      // pas. Un test qui regardait la variable passait au vert pendant que la démo restait
      // bavarde — mesuré : 15 lignes de télémétrie survivaient.
      expect(niveauPendantLaDemo).toEqual(['error']);
      expect(process.env.LOG_LEVEL).toBe('warn');
      expect(logger.getLevel()).toBe('warn');
    } finally {
      logger.setLevel(precedentLogger);
      if (precedentEnv === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = precedentEnv;
    }
  });

  it("restaure l'environnement si l'installation du silence échoue", async () => {
    const precedentEnv = process.env.LOG_LEVEL;
    const { logger } = await import('../../src/utils/logger.js');
    const precedentLogger = logger.getLevel();
    process.env.LOG_LEVEL = 'debug';
    logger.setLevel('debug');
    const getLevel = vi.spyOn(logger, 'getLevel').mockImplementationOnce(() => {
      throw new Error('échec installation logger');
    });

    try {
      await expect(runTryDemo({ verbose: false })).rejects.toThrow('échec installation logger');
      expect(process.env.LOG_LEVEL).toBe('debug');
      expect(logger.getLevel()).toBe('debug');
    } finally {
      getLevel.mockRestore();
      logger.setLevel(precedentLogger);
      if (precedentEnv === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = precedentEnv;
    }
  });

  it("préserve le niveau d'un appelant programmatique qui omet verbose", async () => {
    const precedentEnv = process.env.LOG_LEVEL;
    const { logger } = await import('../../src/utils/logger.js');
    const precedentLogger = logger.getLevel();
    const niveauAppelant = 'warn';
    process.env.LOG_LEVEL = niveauAppelant;
    logger.setLevel(niveauAppelant);
    const niveauxPendantLaDemo: string[] = [];

    try {
      await runTryDemo({
        resolveProvider: async () => chatGptProvider,
        createWorkspace: async () => '/tmp/code-buddy-try-test',
        createAgent: async () => ({
          systemPromptReady: Promise.resolve(),
          processUserMessage: async () => {
            niveauxPendantLaDemo.push(logger.getLevel());
            return [];
          },
          dispose: vi.fn(),
        }),
        verify: async () => ({ success: true, output: '# pass 1' }),
        stdout: () => {},
      });

      expect(niveauxPendantLaDemo).toEqual([niveauAppelant]);
      expect(process.env.LOG_LEVEL).toBe(niveauAppelant);
      expect(logger.getLevel()).toBe(niveauAppelant);
    } finally {
      logger.setLevel(precedentLogger);
      if (precedentEnv === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = precedentEnv;
    }
  });

  it('laisse passer la télémétrie quand on la demande explicitement', async () => {
    const precedentEnv = process.env.LOG_LEVEL;
    const { logger } = await import('../../src/utils/logger.js');
    const precedentLogger = logger.getLevel();
    const niveauAppelant = 'debug';
    process.env.LOG_LEVEL = niveauAppelant;
    logger.setLevel(niveauAppelant);
    const niveauPendantLaDemo: Array<string | undefined> = [];

    try {
      await runTryDemo({
        verbose: true,
        resolveProvider: async () => chatGptProvider,
        createWorkspace: async () => '/tmp/code-buddy-try-test',
        createAgent: async () => ({
          systemPromptReady: Promise.resolve(),
          processUserMessage: async () => {
            niveauPendantLaDemo.push(logger.getLevel());
            return [];
          },
          dispose: vi.fn(),
        }),
        verify: async () => ({ success: true, output: '# pass 1' }),
        stdout: () => {},
      });

      expect(niveauPendantLaDemo).toEqual([niveauAppelant]);
      expect(process.env.LOG_LEVEL).toBe(niveauAppelant);
      expect(logger.getLevel()).toBe(niveauAppelant);
    } finally {
      logger.setLevel(precedentLogger);
      if (precedentEnv === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = precedentEnv;
    }
  });

  it('honore un endpoint impose plutot que le fournisseur auto-detecte', async () => {
    const provider = await resolveTryProvider({
      env: {} as NodeJS.ProcessEnv,
      // Des identifiants ChatGPT sont presents : sans respect de l'override,
      // la demo partait dans le cloud en annoncant un succes.
      hasChatGptCredentials: () => true,
      baseUrlOverride: 'http://gpuNode:11434/v1',
      modelOverride: 'qwen3.8:27b',
    });

    expect(provider?.baseURL).toBe('http://gpuNode:11434/v1');
    expect(provider?.model).toBe('qwen3.8:27b');
    expect(provider?.kind).not.toBe('chatgpt');
  });

  it('interroge l endpoint impose quand aucun modele n est precise', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'ornith-1.5:35b' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const provider = await resolveTryProvider({
      env: {} as NodeJS.ProcessEnv,
      hasChatGptCredentials: () => true,
      baseUrlOverride: 'http://gpuNode:11434/v1/',
      fetchImpl,
    });

    expect(provider?.model).toBe('ornith-1.5:35b');
    // la barre oblique finale ne doit pas se retrouver dans l'URL construite
    expect(provider?.baseURL).toBe('http://gpuNode:11434/v1');
  });

  it('transmet le modele placé après le sous-commande `try`', async () => {
    const runTryDemoMock = vi.fn(async () => 0);
    const program = new Command();
    program
      .option('--model <model>', 'global model')
      .addCommand(createTryCommand({ runTryDemo: runTryDemoMock }));

    await program.parseAsync(['node', 'test', 'try', '--model', 'qwen2.5:1.5b-instruct']);

    expect(runTryDemoMock).toHaveBeenCalledWith(expect.objectContaining({
      modelOverride: 'qwen2.5:1.5b-instruct',
    }));
  });

});
