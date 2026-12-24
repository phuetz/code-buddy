/**
 * An auxiliary function uses the model, the address and the key of the session,
 * TOGETHER. Each case runs a real function for a user on Ollama or ChatGPT who
 * also has keys of other services on the machine; the client is replaced by a
 * recorder, so nothing is sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSessionLlmRoute } from '../../src/providers/session-llm-route.js';
import { stubAllProviderApiKeys } from '../helpers/provider-env.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

type Triple = { apiKey: string; model: string | undefined; baseURL: string | undefined };
const clients: Triple[] = [];
const answered: Triple[] = [];

vi.mock('../../src/codebuddy/client.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CodeBuddyClient: class {
    private readonly target: Triple;
    constructor(apiKey: string, model?: string, baseURL?: string, options?: { enableFallbacks?: boolean }) {
      if (options?.enableFallbacks !== false) throw new Error('An auxiliary function must not move to another provider');
      if (!apiKey) throw new Error('API key is required and must be a non-empty string');
      this.target = { apiKey, model, baseURL };
      clients.push(this.target);
    }
    getCurrentModel() { return this.target.model; }
    getBaseURL() { return this.target.baseURL; }
    getApiKey() { return this.target.apiKey; }
    async chat(_messages: unknown, _tools?: unknown, options?: { model?: string }) {
      answered.push({ ...this.target, model: options?.model ?? this.target.model });
      return { choices: [{ message: { role: 'assistant', content: 'ALLOW' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    }
  },
}));

const USERS: Array<[string, Triple & { baseURL: string; model: string }]> = [
  ['Ollama', { apiKey: 'ollama', model: 'gemma4:12b', baseURL: 'http://127.0.0.1:9/v1' }],
  ['ChatGPT', { apiKey: 'oauth-chatgpt', model: 'gpt-6-sol', baseURL: 'https://chatgpt.com/backend-api/codex' }],
];

let dir: string;
beforeEach(() => {
  dir = makeTmpDir('route-session-');
  clients.length = 0;
  answered.length = 0;
  stubAllProviderApiKeys();
  vi.stubEnv('GROK_MODEL', undefined);
  vi.stubEnv('GROK_BASE_URL', undefined);
  // Keys of services the user is NOT using now.
  vi.stubEnv('GROK_API_KEY', 'cle-grok-inventee');
  vi.stubEnv('OPENAI_API_KEY', 'cle-openai-inventee');
});
afterEach(async () => {
  setSessionLlmRoute(null);
  vi.unstubAllEnvs();
  await removeTmpDirAsync(dir);
});

type Any = Record<string, (...args: unknown[]) => unknown>;
/** Private methods are the smallest real entry of these classes. */
const inside = (value: unknown) => value as Any;

const FUNCTIONS: Array<[string, (session: Triple & { baseURL: string }) => Promise<unknown>]> = [
  ['spawn_subagent', async () => {
    const { SpawnSubagentExecuteTool } = await import('../../src/tools/registry/advanced-tools.js');
    return new SpawnSubagentExecuteTool().execute({ type: 'explorer', task: 'Look.' });
  }],
  ['spawn_parallel_agents', async () => {
    const { ParallelAgentTool } = await import('../../src/tools/registry/parallel-tools.js');
    return new ParallelAgentTool().execute({ tasks: [{ type: 'explorer', task: 'Look.' }] });
  }],
  ['the reason tool', async () => {
    const { ReasoningTool } = await import('../../src/tools/reasoning-tool.js');
    return new ReasoningTool().execute({ problem: 'Two and two?', mode: 'shallow' });
  }],
  ['/think', async () => {
    const { handleThink } = await import('../../src/commands/handlers/think-handlers.js');
    return handleThink(['two', 'and', 'two']);
  }],
  ['OCR by a vision model', async () => {
    const { OCRTool } = await import('../../src/tools/ocr-tool.js');
    const image = path.join(dir, 'a.png');
    fs.writeFileSync(image, 'image');
    return new OCRTool({
      platform: 'linux',
      execSync: (() => { throw new Error('absent'); }) as never,
      loadTesseractJs: async () => { throw new Error('absent'); },
    }).extractText(image);
  }],
  ['a multi-agent coder', async (session) => {
    const { createCoderAgent } = await import('../../src/agent/multi-agent/agents/coder-agent.js');
    return createCoderAgent(session.apiKey, session.baseURL);
  }],
  ['automatic repair', async (session) => {
    const { RepairCoordinator } = await import('../../src/agent/execution/repair-coordinator.js');
    return inside(new RepairCoordinator({ enabled: true }, session.apiKey, session.baseURL)).getRepairEngine!();
  }],
  ['/agents', async () => {
    const { _resolveAgentsCredentials } = await import('../../src/commands/handlers/agents-handler.js');
    const { createCoderAgent } = await import('../../src/agent/multi-agent/agents/coder-agent.js');
    const found = _resolveAgentsCredentials();
    if ('error' in found) throw new Error(found.error);
    return createCoderAgent(found.apiKey, found.baseURL);
  }],
  ['/ai-test without a session client', async () => {
    const { handleAITest } = await import('../../src/commands/handlers/test-handlers.js');
    return handleAITest(['quick'], null);
  }],
  ['the code review', async () => {
    const { CodeReviewTool } = await import('../../src/tools/code-review.js');
    return inside(new CodeReviewTool()).ensureClient!();
  }],
  ['a prompt hook (smart)', async () => {
    const { SmartHookRunner } = await import('../../src/hooks/smart-hooks.js');
    return inside(new SmartHookRunner()).runPromptHook!({ prompt: 'Check.' }, {});
  }],
  ['an agent hook (advanced)', async () => {
    const { AdvancedHookRunner } = await import('../../src/hooks/advanced-hooks.js');
    return inside(new AdvancedHookRunner()).runAgentHook!({ name: 'x', prompt: 'Check.' }, {});
  }],
  ['the prompt suggestions', async () => {
    const { PromptSuggestionEngine } = await import('../../src/agent/prompt-suggestions.js');
    return new PromptSuggestionEngine().generateSuggestions('a', 'b');
  }],
  ['the interpreter', async () => {
    const { InterpreterService } = await import('../../src/interpreter/interpreter-service.js');
    return inside(new InterpreterService({ persistUsage: false })).processMessage!('Hello');
  }],
  ['an LLM skill step', async () => {
    const { ComputerSkills } = await import('../../src/interpreter/computer/skills.js');
    return inside(new ComputerSkills({ enableBuiltin: false })).executeLLMStep!({ content: 'Hello' }, { params: {}, stepResults: [] });
  }],
  ['the IDE server', async () => {
    const { IDEExtensionsServer } = await import('../../src/integrations/ide/server.js');
    return inside(new IDEExtensionsServer()).runPrompt!([{ role: 'user', content: 'Hello' }]);
  }],
];

describe.each(USERS)('a user on %s', (_user, session) => {
  it.each(FUNCTIONS)('%s uses the model, the address and the key of the session', async (_name, run) => {
    setSessionLlmRoute(session);
    await run(session);
    const used = answered.length ? answered : clients;
    expect(used.length).toBeGreaterThan(0);
    for (const target of used) expect(target).toEqual({ apiKey: session.apiKey, model: session.model, baseURL: session.baseURL });
  });
});

describe('explicit choices and refusals', () => {
  it('GROK_MODEL is the model of an xAI user without a session', async () => {
    vi.stubEnv('GROK_MODEL', 'grok-4-latest');
    vi.stubEnv('CODEBUDDY_HOME', dir);
    vi.stubEnv('OPENAI_API_KEY', undefined);
    const { requireReasoningEndpoint, resolveModelForEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(requireReasoningEndpoint()).toMatchObject({ apiKey: 'cle-grok-inventee', model: 'grok-4-latest', baseURL: 'https://api.x.ai/v1' });
    expect(resolveModelForEndpoint(undefined)).toBe('grok-4-latest');
  });

  it('a GROK_MODEL left on the machine does not reach another provider', async () => {
    vi.stubEnv('GROK_MODEL', 'grok-4-latest');
    setSessionLlmRoute(USERS[1]![1]);
    const { requireReasoningEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(requireReasoningEndpoint().model).toBe('gpt-6-sol');
  });

  it('a setting of the role wins, the generic one does not move the main work', async () => {
    setSessionLlmRoute(USERS[1]![1]);
    vi.stubEnv('CODEBUDDY_AUXILIARY_MODEL', 'petit-modele');
    const { requireAuxiliaryEndpoint, requireReasoningEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(requireReasoningEndpoint().model).toBe('gpt-6-sol');
    expect(requireAuxiliaryEndpoint('hooks').model).toBe('petit-modele');
    vi.stubEnv('CODEBUDDY_AUXILIARY_REASONING_MODEL', 'gpt-6-astra');
    expect(requireReasoningEndpoint().model).toBe('gpt-6-astra');
  });

  it('the key of the session does not follow another address', async () => {
    setSessionLlmRoute({ apiKey: 'cle-de-session', model: 'm', baseURL: 'https://api.openai.com/v1' });
    const { requireAuxiliaryEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    vi.stubEnv('CODEBUDDY_AUXILIARY_HOOKS_BASE_URL', 'https://autre.invalid/v1');
    expect(() => requireAuxiliaryEndpoint('hooks')).toThrow(/CODEBUDDY_AUXILIARY_HOOKS_API_KEY/);
    vi.stubEnv('CODEBUDDY_AUXILIARY_HOOKS_BASE_URL', 'http://127.0.0.1:9/v1');
    expect(requireAuxiliaryEndpoint('hooks').apiKey).toBe('local');
  });

  it('says what to set when nothing is configured, and in local-only mode', async () => {
    stubAllProviderApiKeys();
    const { requireAuxiliaryEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    expect(() => requireAuxiliaryEndpoint('subagent', { purpose: 'the subagent' })).toThrow(/the subagent.*buddy onboard.*CODEBUDDY_AUXILIARY_SUBAGENT_PROVIDER/s);
    setSessionLlmRoute(USERS[1]![1]);
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    expect(() => requireAuxiliaryEndpoint('subagent')).toThrow(/CODEBUDDY_LOCAL_ONLY/);
  });

  it('a session moved to another model or provider is followed', async () => {
    const { getTreeOfThoughtReasoner } = await import('../../src/agent/reasoning/index.js');
    const { requireReasoningEndpoint } = await import('../../src/providers/auxiliary-llm.js');
    for (const [, session] of USERS) {
      setSessionLlmRoute(session);
      clients.length = 0;
      const { apiKey, baseURL, model } = requireReasoningEndpoint();
      getTreeOfThoughtReasoner(apiKey, baseURL, { model });
      expect(clients.at(-1)).toEqual({ apiKey: session.apiKey, model: session.model, baseURL: session.baseURL });
    }
  });

  it('the video analysis stays with the session', async () => {
    const { resolveVideoAnalysisConfig } = await import('../../src/tools/video-analysis-tool.js');
    const [, ollama] = USERS[0]!;
    expect(resolveVideoAnalysisConfig({ OPENAI_API_KEY: 'cle-openai-inventee' }, ollama)).toEqual({ baseUrl: ollama.baseURL, apiKey: 'ollama', model: ollama.model });
    expect(() => resolveVideoAnalysisConfig({ OPENAI_API_KEY: 'cle-openai-inventee' }, USERS[1]![1])).toThrow(/CODEBUDDY_VIDEO_ANALYSIS_BASE_URL/);
  });
});
