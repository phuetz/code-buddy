/**
 * Comprehensive Tests for CodeBuddyAgent
 *
 * Tests the main agent orchestrator that coordinates conversation
 * with the LLM, tool execution, model routing, skill matching,
 * YOLO mode, abort handling, and session cost management.
 */


// ---------------------------------------------------------------------------
// Mock all external dependencies
// ---------------------------------------------------------------------------

import { mockContextConfig } from '../helpers/context-manager-config.js';
import { EventEmitter } from 'events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent';
import type { ChatEntry, StreamingChunk } from '../../src/agent/types';
import { findSkill, initializeSkills } from '../../src/skills/index.js';
import { getSkillRegistry, resetSkillRegistry } from '../../src/skills/registry.js';
import { HeartbeatEngine } from '../../src/daemon/heartbeat.js';
import { PromptBuilder } from '../../src/services/prompt-builder.js';
import { createContextManager } from '../../src/context/context-manager-v2.js';
import { resetLocalRuntimeContextProbeCache } from '../../src/config/local-runtime-context.js';
import { resetRuntimeModelContextCache } from '../../src/config/model-tools.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';
import { makeTmpDir, removeTestDirAsync } from '../helpers/tmp.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Les fichiers d'un projet ne comptent que dans un dossier approuvé.
trustProjectFixtures();

const mockChat = jest.fn();
const mockChatStream = jest.fn();
const mockGetCurrentModel = jest.fn().mockReturnValue('grok-2-fast');
const mockSetModel = jest.fn();
const mockProbeToolSupport = jest.fn().mockResolvedValue(true);

jest.mock('../../src/codebuddy/client.js', () => ({
  CodeBuddyClient: jest.fn().mockImplementation(function(_key: string, _model: string, baseURL?: string) { return {
    getBaseURL: () => baseURL,
    chat: mockChat,
    chatStream: mockChatStream,
    getCurrentModel: mockGetCurrentModel,
    setModel: mockSetModel,
    probeToolSupport: mockProbeToolSupport,
    isEffectiveTargetLocal: jest.fn().mockReturnValue(false),
    isSubscriptionAuth: jest.fn().mockReturnValue(false),
  }; }),
  // Re-exported from message-guards.js; consumed by auto-observation middleware
  // in the runTurnLoop path. Mirror the real type guard so the loop doesn't throw.
  hasToolCalls: (msg: any) =>
    msg?.role === 'assistant' && 'tool_calls' in msg && Array.isArray(msg.tool_calls),
}));

jest.mock('../../src/codebuddy/tools.js', () => ({
  getAllCodeBuddyTools: jest.fn().mockReturnValue([]),
  getRelevantTools: jest.fn().mockResolvedValue({
    tools: [],
    selectedTools: [],
    savedTokens: 0,
    classification: { categories: ['general'], confidence: 1, keywords: [], requiresMultipleTools: false },
    scores: new Map(),
    reducedTokens: 0,
    originalTokens: 0,
  }),
  getMCPManager: jest.fn().mockReturnValue({
    getServers: jest.fn().mockReturnValue([]),
    getClients: jest.fn().mockReturnValue([]),
    getTools: jest.fn().mockReturnValue([]),
  }),
  initializeMCPServers: jest.fn().mockResolvedValue(undefined),
  classifyQuery: jest.fn().mockReturnValue({ categories: ['general'], confidence: 0.8 }),
  getToolSelector: jest.fn().mockReturnValue({
    classifyQuery: jest.fn().mockReturnValue({ categories: ['general'] }),
    selectTools: jest.fn().mockReturnValue({ tools: [], savedTokens: 0 }),
  }),
  getSkillAugmentedTools: jest.fn().mockReturnValue([]),
}));

jest.mock('../../src/tools/tool-selector.js', () => ({
  recordToolRequest: jest.fn(),
  formatToolSelectionMetrics: jest.fn().mockReturnValue('Metrics: OK'),
  getToolSelector: jest.fn().mockReturnValue({
    classifyQuery: jest.fn().mockReturnValue({ categories: ['general'] }),
    selectTools: jest.fn().mockReturnValue({ tools: [], savedTokens: 0 }),
  }),
}));

jest.mock('../../src/mcp/config.js', () => ({
  loadMCPConfig: jest.fn().mockReturnValue(null),
}));

const mockBashExecute = jest.fn().mockResolvedValue({ success: true, output: 'done' });
const mockBashGetCurrentDirectory = jest.fn().mockReturnValue('/test');
const mockBashSetSelfHealing = jest.fn();
const mockBashIsSelfHealingEnabled = jest.fn().mockReturnValue(true);

jest.mock('../../src/tools/index.js', () => ({
  TextEditorTool: jest.fn().mockImplementation(function() { return {
    execute: jest.fn().mockResolvedValue({ success: true, output: 'Done' }),
    view: jest.fn().mockResolvedValue({ success: true, output: 'file content' }),
    create: jest.fn().mockResolvedValue({ success: true, output: 'Created' }),
  }; }),
  MorphEditorTool: jest.fn().mockImplementation(function() { return null; }),
  BashTool: jest.fn().mockImplementation(function() { return {
    execute: mockBashExecute,
    executeStreaming: jest.fn(),
    getCurrentDirectory: mockBashGetCurrentDirectory,
    setSelfHealing: mockBashSetSelfHealing,
    isSelfHealingEnabled: mockBashIsSelfHealingEnabled,
  }; }),
  ImageTool: jest.fn().mockImplementation(function() { return {
    processImage: jest.fn().mockResolvedValue({ success: true, output: 'Image processed' }),
    isImage: jest.fn().mockReturnValue(false),
  }; }),
}));

jest.mock('../../src/utils/token-counter.js', () => ({
  createTokenCounter: jest.fn().mockReturnValue({
    countTokens: jest.fn().mockReturnValue(100),
    countMessageTokens: jest.fn().mockReturnValue(50),
    // estimateStreamingTokens is now required because streaming-handler
    // imports from the unified utils/token-counter module (F7 consolidation).
    estimateStreamingTokens: jest.fn().mockReturnValue(10),
    dispose: jest.fn(),
  }),
  TokenCounter: jest.fn(),
}));

jest.mock('../../src/utils/custom-instructions.js', () => ({
  loadCustomInstructions: jest.fn().mockReturnValue(null),
}));

jest.mock('../../src/checkpoints/checkpoint-manager.js', () => ({
  getCheckpointManager: jest.fn().mockReturnValue({
    createCheckpoint: jest.fn().mockResolvedValue('checkpoint-1'),
    restoreCheckpoint: jest.fn().mockResolvedValue(true),
    listCheckpoints: jest.fn().mockReturnValue([]),
  }),
  CheckpointManager: jest.fn(),
}));

jest.mock('../../src/persistence/session-store.js', () => ({
  getSessionStore: jest.fn().mockReturnValue({
    updateCurrentSession: jest.fn(),
    detachCurrentSession: jest.fn(),
    isEphemeral: jest.fn().mockReturnValue(false),
    getCurrentSessionId: jest.fn().mockReturnValue('session-123'),
    loadSession: jest.fn().mockReturnValue(null),
    saveSession: jest.fn(),
  }),
  SessionStore: jest.fn(),
}));

jest.mock('../../src/agent/agent-mode.js', () => ({
  getAgentModeManager: jest.fn().mockReturnValue({
    getMode: jest.fn().mockReturnValue('code'),
    setMode: jest.fn(),
    isToolAllowed: jest.fn().mockReturnValue(true),
    formatModeStatus: jest.fn().mockReturnValue('Mode: code'),
  }),
  AgentModeManager: jest.fn(),
}));

jest.mock('../../src/security/sandbox.js', () => ({
  getSandboxManager: jest.fn().mockReturnValue({
    validateCommand: jest.fn().mockReturnValue({ valid: true }),
    formatStatus: jest.fn().mockReturnValue('Sandbox: active'),
  }),
  SandboxManager: jest.fn(),
}));

jest.mock('../../src/mcp/mcp-client.js', () => ({
  getMCPClient: jest.fn().mockReturnValue({
    isConnected: jest.fn().mockReturnValue(false),
    connect: jest.fn().mockResolvedValue(undefined),
    listTools: jest.fn().mockResolvedValue([]),
  }),
  MCPClient: jest.fn(),
}));

jest.mock('../../src/utils/settings-manager.js', () => ({
  getSettingsManager: jest.fn().mockReturnValue({
    getCurrentModel: jest.fn().mockReturnValue('grok-2-fast'),
    setCurrentModel: jest.fn(),
    getSettings: jest.fn().mockReturnValue({}),
  }),
}));

jest.mock('../../src/prompts/index.js', () => ({
  getSystemPromptForMode: jest.fn().mockReturnValue('You are a helpful assistant.'),
  getChatOnlySystemPrompt: jest.fn().mockReturnValue('You are a chat assistant.'),
  getPromptManager: jest.fn().mockReturnValue({
    buildSystemPrompt: jest.fn().mockResolvedValue('System prompt'),
    loadPrompt: jest.fn().mockResolvedValue('Prompt content'),
  }),
  autoSelectPromptId: jest.fn().mockReturnValue('default'),
}));

jest.mock('../../src/utils/cost-tracker.js', () => ({
  getCostTracker: jest.fn().mockReturnValue({
    calculateCost: jest.fn().mockReturnValue(0.001),
    calculateCostExtended: jest.fn().mockReturnValue({ total: 0.001, estimated: true, pricing: 'unknown', billing: 'pay-per-use' }),
    setBillingContext: jest.fn(),
    recordUsage: jest.fn(),
    getTotalCost: jest.fn().mockReturnValue(0.05),
    formatCostSummary: jest.fn().mockReturnValue('Total: $0.05'),
    getReport: jest.fn().mockReturnValue({
      totalCost: 0.05,
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      requestCount: 5,
      recentUsage: [],
    }),
  }),
  CostTracker: jest.fn(),
}));

jest.mock('../../src/utils/autonomy-manager.js', () => ({
  getAutonomyManager: jest.fn().mockReturnValue({
    isYOLOEnabled: jest.fn().mockReturnValue(false),
    enableYOLO: jest.fn(),
    disableYOLO: jest.fn(),
  }),
}));

jest.mock('../../src/context/context-manager-v2.js', () => ({
  ContextCompactionError: class ContextCompactionError extends Error {},
  createContextManager: jest.fn().mockImplementation((model: string, maxTokens?: number, _cwd?: string, baseURL?: string) => {
    let conversationState: import('../../src/context/context-manager-v2.js').ContextManagerConversationState = {
      summaries: [], systemMessage: null, triggeredWarnings: [], lastTokenCount: 0,
      lastEnhancedResult: null, sessionId: 'mock-context-session', peakMessageCount: 0,
      compressionCount: 0, totalTokensSaved: 0, lastCompressionTime: null,
      snapshotCount: 0, enhancedCompression: null,
    };
    return {
      getStats: jest.fn().mockReturnValue({
        totalTokens: 1000,
        maxTokens: 100000,
        usagePercent: 1,
      }),
      addMessage: jest.fn(),
      getMessages: jest.fn().mockReturnValue([]),
      dispose: jest.fn(),
      ...mockContextConfig(model, maxTokens, baseURL),
      prepareMessages: jest.fn().mockImplementation((msgs: unknown[]) => msgs),
      shouldWarn: jest.fn().mockReturnValue({ warn: false }),
      forceCleanup: jest.fn().mockReturnValue({ summariesRemoved: 0, tokensFreed: 0 }),
      getMemoryMetrics: jest.fn().mockReturnValue({
        summaryCount: 0,
        summaryTokens: 0,
        peakMessageCount: 0,
        compressionCount: 0,
        totalTokensSaved: 0,
      }),
      exportConversationState: jest.fn(() => structuredClone(conversationState)),
      importConversationState: jest.fn((state: import('../../src/context/context-manager-v2.js').ContextManagerConversationState) => {
        conversationState = structuredClone(state);
      }),
    };
  }),
  ContextManagerV2: jest.fn(),
}));

jest.mock('../../src/utils/sanitize.js', () => ({
  sanitizeLLMOutput: jest.fn().mockImplementation((text: string) => text),
  extractCommentaryToolCalls: jest.fn().mockReturnValue({ commentary: null, toolCalls: [] }),
  sanitizeToolResult: jest.fn().mockImplementation((text: string) => text),
}));

jest.mock('../../src/errors/index.js', () => ({
  getErrorMessage: jest.fn().mockImplementation((err: unknown) => (err as Error)?.message || String(err)),
}));

jest.mock('../../src/concurrency/lane-queue.js', () => ({
  getLaneQueue: jest.fn().mockReturnValue({
    enqueue: jest.fn().mockImplementation((_lane: string, fn: () => unknown) => fn()),
    pause: jest.fn(),
    resume: jest.fn(),
    getStats: jest.fn(),
  }),
  resetLaneQueue: jest.fn(),
}));

jest.mock('../../src/skills/index.js', () => ({
  initializeSkills: jest.fn(),
  findSkill: jest.fn().mockReturnValue(null),
  findStarterPack: jest.fn().mockReturnValue(null),
}));

jest.mock('../../src/skills/adapters/index.js', () => ({
  skillMdToUnified: jest.fn().mockReturnValue({
    name: 'test-skill',
    description: 'Test',
    systemPrompt: 'Skill prompt',
  }),
}));

jest.mock('../../src/optimization/prompt-cache.js', () => ({
  getPromptCacheManager: jest.fn().mockReturnValue({
    getCacheStats: jest.fn().mockReturnValue({ hits: 0, misses: 0 }),
    formatStats: jest.fn().mockReturnValue('Cache: empty'),
    cacheTools: jest.fn(),
  }),
  PromptCacheManager: jest.fn(),
}));

jest.mock('../../src/hooks/lifecycle-hooks.js', () => ({
  getHooksManager: jest.fn().mockReturnValue({
    runHook: jest.fn().mockResolvedValue(undefined),
    getStatus: jest.fn().mockReturnValue('Hooks: none'),
    // ToolHandler calls hooksManager.executeHooks(...) on every tool dispatch;
    // without it the mock throws "executeHooks is not a function".
    executeHooks: jest.fn().mockResolvedValue([]),
  }),
  HooksManager: jest.fn(),
}));

jest.mock('../../src/optimization/model-routing.js', () => ({
  GROK_MODELS: { 'grok-code-fast-1': {}, 'grok-2-fast': {} },
  getModelRouter: jest.fn().mockReturnValue({
    route: jest.fn().mockReturnValue({
      recommendedModel: 'grok-2-fast',
      reason: 'default',
      estimatedCost: 0.001,
    }),
    recordUsage: jest.fn(),
    updateConfig: jest.fn(),
    getStats: jest.fn().mockReturnValue({}),
    formatStats: jest.fn().mockReturnValue('Router: idle'),
  }),
  ModelRouter: jest.fn(),
}));

jest.mock('../../src/plugins/marketplace.js', () => ({
  getPluginMarketplace: jest.fn().mockReturnValue({
    getTools: jest.fn().mockReturnValue([]),
    executeTool: jest.fn().mockResolvedValue({ success: false, error: 'not found' }),
  }),
  PluginMarketplace: jest.fn(),
}));

jest.mock('../../src/agent/execution/repair-coordinator.js', () => ({
  getRepairCoordinator: jest.fn().mockReturnValue({
    isRepairEnabled: jest.fn().mockReturnValue(false),
    setRepairEnabled: jest.fn(),
    attemptRepair: jest.fn().mockResolvedValue({ attempted: false, success: false, fixes: [] }),
    setExecutors: jest.fn(),
    dispose: jest.fn(),
    on: jest.fn(),
    off: jest.fn(),
  }),
  RepairCoordinator: jest.fn(),
}));

jest.mock('../../src/hooks/moltbot-hooks.js', () => ({
  getMoltbotHooksManager: jest.fn().mockReturnValue({
    getIntroManager: jest.fn().mockReturnValue({
      loadIntro: jest.fn().mockResolvedValue({ content: null, sources: [] }),
    }),
  }),
  MoltbotHooksManager: jest.fn(),
}));

jest.mock('../../src/services/prompt-builder.js', () => ({
  PromptBuilder: jest.fn().mockImplementation(function() { return {
    buildSystemPrompt: jest.fn().mockResolvedValue('You are a helpful AI coding assistant.'),
    updateConfig: jest.fn(),
    setPersistentMemory: jest.fn(),
  }; }),
}));

jest.mock('../../src/analytics/cost-predictor.js', () => ({
  CostPredictor: jest.fn().mockImplementation(function() { return {
    predict: jest.fn().mockReturnValue({
      model: 'grok-2-fast',
      estimatedCost: 0.001,
      estimatedInputTokens: 500,
      estimatedOutputTokens: 200,
      confidence: 0.8,
    }),
  }; }),
}));

jest.mock('../../src/analytics/budget-alerts.js', () => {
  
  return {
    BudgetAlertManager: jest.fn().mockImplementation(function() {
      const emitter = new EventEmitter();
      emitter.check = jest.fn().mockReturnValue([]);
      emitter.setThresholds = jest.fn();
      emitter.getThresholds = jest.fn().mockReturnValue([]);
      return emitter;
    }),
  };
});

jest.mock('../../src/memory/index.js', () => ({
  getEnhancedMemory: jest.fn().mockReturnValue({
    setProjectContext: jest.fn().mockResolvedValue(undefined),
    dispose: jest.fn(),
    store: jest.fn().mockResolvedValue({}),
    search: jest.fn().mockResolvedValue([]),
    getStats: jest.fn().mockReturnValue({ totalMemories: 0, byType: {}, projects: 0, summaries: 0 }),
  }),
  EnhancedMemory: jest.fn(),
}));

jest.mock('../../src/security/tool-policy/index.js', () => ({
  getPolicyManager: jest.fn().mockReturnValue({
    evaluate: jest.fn().mockReturnValue({ allowed: true }),
    checkTool: jest.fn().mockReturnValue({ action: 'allow' }),
    isAllowed: jest.fn().mockReturnValue(true),
    setSessionOverride: jest.fn(),
  }),
}));

jest.mock('../../src/security/trust-folders.js', () => ({
  getTrustFolderManager: jest.fn().mockReturnValue({
    isTrusted: jest.fn().mockReturnValue(true),
    isEnforcementEnabled: jest.fn().mockReturnValue(false),
  }),
}));

jest.mock('../../src/tools/hooks/index.js', () => ({
  getToolHooksManager: jest.fn().mockReturnValue({
    runBeforeHooks: jest.fn().mockResolvedValue({ proceed: true }),
    runAfterHooks: jest.fn().mockResolvedValue(undefined),
    executeBeforeHooks: jest.fn().mockImplementation(async (ctx) => ctx),
    executeAfterHooks: jest.fn().mockImplementation(async (_ctx, result) => result),
    executeErrorHooks: jest.fn().mockResolvedValue(undefined),
    executeDeniedHooks: jest.fn().mockResolvedValue(undefined),
  }),
  registerDefaultHooks: jest.fn(),
  setCurrentProvider: jest.fn(),
}));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// Every CodeBuddyAgent fires initializeMemory() without awaiting, creating ~/.codebuddy/memory.md:
// run this file with a throwaway HOME and wait for that in-flight init before cleaning up.
const isolatedHome = createIsolatedHome('codebuddy-agent-home-');
beforeAll(() => {
  isolatedHome.enter();
});
afterAll(async () => {
  process.env.HOME = isolatedHome.path;
  process.env.USERPROFILE = isolatedHome.path;
  const { getMemoryManager, resetMemoryManagerForTests } = await import('../../src/memory/persistent-memory.js');
  await getMemoryManager().initialize().catch(() => undefined);
  resetMemoryManagerForTests();
  const { getPersonaManager, resetPersonaManager } = await import('../../src/personas/persona-manager.js');
  await getPersonaManager().ready();
  resetPersonaManager();
  isolatedHome.leave();
});

it.each(['banner', 'heartbeat'])('waits for the shared skill load before %s completion', async route => {
  const skills = await vi.importActual<typeof import('../../src/skills/index.js')>('../../src/skills/index.js');
  const auxiliary = await import('../../src/providers/auxiliary-llm.js');
  const endpoint = vi.spyOn(auxiliary, 'requireAuxiliaryEndpoint').mockReturnValue({
    provider: 'fixture', apiKey: 'fixture', model: 'grok-2-fast', baseURL: '',
  });
  const root = makeTmpDir('registry-', isolatedHome.path);
  const file = path.join(root, 'demo.skill.md');
  const content = '---\nname: banner-check\ndescription: Check readiness\n---\n\n# Ready\n';
  fs.writeFileSync(file, content);
  const registry = getSkillRegistry({ workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false });
  const first = Promise.withResolvers<string>();
  const replacement = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const original = fs.promises.readFile;
  let count = 0;
  const read = vi.spyOn(fs.promises, 'readFile').mockImplementation((p, opt) => {
    if (p !== file) return original(p, opt);
    if (++count === 1) {
      entered.resolve();
      return first.promise;
    }
    second.resolve();
    return replacement.promise;
  });
  const stop = vi.spyOn(registry, 'shutdown');
  const published = vi.fn();
  registry.on('registry:reloaded', published);
  const reply = vi.spyOn(CodeBuddyAgent.prototype, 'processUserMessage').mockResolvedValue([
    { type: 'assistant', content: 'ok', timestamp: new Date() },
  ]);
  const pulse = new HeartbeatEngine({ disposeSkillsAfterReview: true });
  let agent: CodeBuddyAgent | undefined;
  try {
    vi.mocked(initializeSkills).mockImplementationOnce(skills.initializeSkills);
    if (route === 'banner') agent = new CodeBuddyAgent('fixture');
    const pending = agent ? agent.getSessionBannerInfo() : pulse['executeAgentReview']('check', new AbortController().signal);
    const ready = vi.fn();
    if (agent) void agent.getSkillsReady().then(ready);
    await Promise.race([entered.promise, pending]);
    expect(count).toBe(1);
    const latest = registry.reloadAll();
    await second.promise;
    const joined = registry.load();
    first.resolve(content);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(ready).not.toHaveBeenCalled();
    expect.soft(stop).not.toHaveBeenCalled();
    replacement.resolve(content);
    const [result] = await Promise.all([pending, latest, joined]);
    if (agent) expect(result).toMatchObject({ skills: 1 });
    else {
      expect(result).toBe('ok');
      expect(stop).toHaveBeenCalledOnce();
      expect(published).toHaveBeenCalledBefore(stop);
    }
    expect(published).toHaveBeenCalledOnce();
    expect(count).toBe(2);
  } finally {
    vi.mocked(initializeSkills).mockReset();
    first.resolve(content);
    replacement.resolve(content);
    endpoint.mockRestore();
    reply.mockRestore();
    read.mockRestore();
    stop.mockRestore();
    agent?.releaseInstanceResources();
    pulse.stop();
    resetSkillRegistry();
  }
});

describe('CodeBuddyAgent', () => {
  let agent: CodeBuddyAgent;
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentModel.mockReset().mockReturnValue('grok-2-fast');
    mockSetModel.mockReset();
    process.env = { ...originalEnv };
    // originalEnv was captured before the isolated home existed: re-apply it.
    process.env.HOME = isolatedHome.path;
    process.env.USERPROFILE = isolatedHome.path;
    delete process.env.YOLO_MODE;
    delete process.env.MAX_COST;
    delete process.env.MORPH_API_KEY;
    delete process.env.CODEBUDDY_MAX_CONTEXT;

    // Default mock: simple response with no tool calls
    mockChat.mockResolvedValue({
      choices: [{ message: { content: 'Hello! How can I help?', tool_calls: null } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    mockChatStream.mockImplementation(async function* () {
      yield { choices: [{ delta: { content: 'Hello' } }] };
      yield { choices: [{ delta: { content: '!' } }] };
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
    resetLocalRuntimeContextProbeCache();
    resetRuntimeModelContextCache();
    if (agent) {
      try { agent.dispose(); } catch { /* ignore */ }
    }
  });

  // =========================================================================
  // Constructor
  // =========================================================================

  describe('Constructor', () => {
    it('should create agent with API key', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent).toBeInstanceOf(CodeBuddyAgent);
    });

    it('should create agent with custom model', () => {
      agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-2');
      expect(agent).toBeInstanceOf(CodeBuddyAgent);
    });

    it('should create agent with custom base URL', () => {
      agent = new CodeBuddyAgent('test-api-key', 'https://custom.api.com');
      expect(agent).toBeInstanceOf(CodeBuddyAgent);
    });

    it('should set default max tool rounds to 50', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect((agent as any).maxToolRounds).toBe(50);
    });

    it('should set custom max tool rounds', () => {
      agent = new CodeBuddyAgent('test-api-key', undefined, undefined, 100);
      expect((agent as any).maxToolRounds).toBe(100);
    });

    it('should set default session cost limit to $10', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect((agent as any).sessionCostLimit).toBe(10);
    });

    it('should use MAX_COST env var for session limit', () => {
      process.env.MAX_COST = '25';
      agent = new CodeBuddyAgent('test-api-key');
      expect((agent as any).sessionCostLimit).toBe(25);
    });

    it('should enable RAG tool selection by default', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect((agent as any).useRAGToolSelection).toBe(true);
    });

    it('should allow disabling RAG tool selection', () => {
      agent = new CodeBuddyAgent('test-api-key', undefined, undefined, undefined, false);
      expect((agent as any).useRAGToolSelection).toBe(false);
    });

    it('should resolve systemPromptReady after initialization', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await expect(agent.systemPromptReady).resolves.toBeUndefined();
    });

    it('should have a system message after systemPromptReady resolves', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const messages = (agent as any).messages;
      expect(messages.length).toBeGreaterThanOrEqual(1);
      expect(messages[0].role).toBe('system');
    });

    it('primes local runtime context before the first prompt is ready', async () => {
      globalThis.fetch = jest.fn().mockImplementation(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/show')) {
          return {
            ok: true,
            json: async () => ({ model_info: { 'x7.context_length': 131072 } }),
          } as Response;
        }
        return { ok: true, json: async () => ({ models: [] }) } as Response;
      }) as unknown as typeof fetch;

      const model = 'x7-agent-local:latest';
      mockGetCurrentModel.mockReturnValue(model);
      agent = new CodeBuddyAgent(
        'ollama',
        'http://127.0.0.1:11434/v1',
        model,
      );
      await agent.systemPromptReady;

      const manager = (createContextManager as jest.Mock).mock.results.at(-1)?.value;
      expect(manager.getConfig().maxContextTokens).toBe(131072);
      expect(manager.updateConfig).toHaveBeenCalledWith({
        maxContextTokens: 131072,
        responseReserveTokens: 16384,
        autoCompactThreshold: 131072,
      });
      const buildSystemPrompt = (PromptBuilder as jest.Mock).mock.results.at(-1)?.value.buildSystemPrompt;
      expect(buildSystemPrompt.mock.invocationCallOrder[0])
        .toBeGreaterThan(manager.updateConfig.mock.invocationCallOrder[0]);
    });

    it('keeps agent startup fail-open when a local runtime is unreachable', async () => {
      globalThis.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as typeof fetch;
      const model = 'x7-agent-offline:latest';
      mockGetCurrentModel.mockReturnValue(model);
      agent = new CodeBuddyAgent(
        'ollama',
        'http://127.0.0.1:11434/v1',
        model,
      );

      await expect(agent.systemPromptReady).resolves.toBeUndefined();
      const manager = (createContextManager as jest.Mock).mock.results.at(-1)?.value;
      expect(manager.updateConfig).not.toHaveBeenCalled();
      expect((agent as unknown as { messages: Array<{ role: string }> }).messages[0]?.role)
        .toBe('system');
    });

    it('should use an initial system prompt override without building the default prompt', async () => {
      agent = new CodeBuddyAgent(
        'test-api-key',
        undefined,
        'gemma4:12b',
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        'Compact goal actor prompt'
      );
      await agent.systemPromptReady;

      const builder = (PromptBuilder as jest.Mock).mock.results.at(-1)?.value;
      expect(builder.buildSystemPrompt).not.toHaveBeenCalled();
      expect(agent.getSystemPrompt()).toBe('Compact goal actor prompt');
    });
  });

  // =========================================================================
  // Working Directory (Cowork project scoping)
  // =========================================================================
  // End-to-end proof of the embedded-engine cwd fix: setWorkingDirectory()
  // must flow agent → ToolHandler → IToolExecutionContext.cwd → tool, so the
  // agent's .codebuddy/-backed tools target the active project rather than the
  // process directory. Uses lessons_propose (the Hermes self-improvement path).
  describe('Working Directory (Cowork project scoping)', () => {
    it('binds the prompt reader when switching project or restoring a conversation', async () => {
      const { getMemoryManager } = await import('../../src/memory/persistent-memory.js');
      agent = new CodeBuddyAgent('test-api-key');
      const builder = (PromptBuilder as jest.Mock).mock.results.at(-1)?.value;
      const root = process.cwd();
      const a = `${root}/_qa/scope-a`, b = `${root}/_qa/scope-b`;
      agent.setWorkingDirectory(a);
      expect(builder.setPersistentMemory).toHaveBeenLastCalledWith(getMemoryManager(undefined, undefined, a));
      const state = agent.exportConversationState();
      agent.setWorkingDirectory(b);
      expect(builder.setPersistentMemory).toHaveBeenLastCalledWith(getMemoryManager(undefined, undefined, b));
      agent.importConversationState(state);
      expect(builder.setPersistentMemory).toHaveBeenLastCalledWith(getMemoryManager(undefined, undefined, a));
    });

    it('routes .codebuddy tools to setWorkingDirectory(), not process.cwd()', async () => {
      const os = await import('os');
      const path = await import('path');
      const fs = await import('fs-extra');
      const { getLessonCandidateQueue, resetLessonCandidateQueues } = await import(
        '../../src/agent/lesson-candidate-queue.js'
      );

      const procDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-cwd-proc-'));
      const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-cwd-project-'));
      const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(procDir);
      resetLessonCandidateQueues();
      try {
        agent = new CodeBuddyAgent('test-api-key');
        const content = `Cowork cwd plumbing proof ${Date.now()}`;

        agent.setWorkingDirectory(projectDir);
        const result = await agent.executeToolByName('lessons_propose', {
          category: 'INSIGHT',
          content,
        });
        expect(result.success, `lessons_propose error: ${result.error}`).toBe(true);

        // The proposal landed in the active project's .codebuddy/...
        expect(
          getLessonCandidateQueue(projectDir).list('pending').some((c) => c.content === content),
        ).toBe(true);
        // ...and not in the process directory.
        expect(getLessonCandidateQueue(procDir).list('pending')).toHaveLength(0);
      } finally {
        cwdSpy.mockRestore();
        resetLessonCandidateQueues();
        await removeTestDirAsync(procDir);
        await fs.rm(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    });

    it('falls back to process.cwd() when no working directory is set', async () => {
      const os = await import('os');
      const path = await import('path');
      const fs = await import('fs-extra');
      const { getLessonCandidateQueue, resetLessonCandidateQueues } = await import(
        '../../src/agent/lesson-candidate-queue.js'
      );

      const procDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-cwd-fallback-'));
      const cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(procDir);
      resetLessonCandidateQueues();
      try {
        agent = new CodeBuddyAgent('test-api-key');
        const content = `fallback proof ${Date.now()}`;

        agent.setWorkingDirectory(undefined);
        const result = await agent.executeToolByName('lessons_propose', {
          category: 'INSIGHT',
          content,
        });
        expect(result.success).toBe(true);
        expect(
          getLessonCandidateQueue(procDir).list('pending').some((c) => c.content === content),
        ).toBe(true);
      } finally {
        cwdSpy.mockRestore();
        resetLessonCandidateQueues();
        await removeTestDirAsync(procDir);
      }
    });

    it('loads persisted authored tools when Cowork selects a workspace', async () => {
      const os = await import('os');
      const path = await import('path');
      const fs = await import('fs-extra');
      const { AuthoredToolStore } = await import(
        '../../src/agent/self-improvement/authored-tool-store.js'
      );
      const { FormalToolRegistry } = await import('../../src/tools/registry/tool-registry.js');
      const { getToolRegistry } = await import('../../src/tools/registry.js');

      const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-authored-tool-project-'));
      const toolName = 'authored__cowork_workspace_echo';
      try {
        new AuthoredToolStore({ workDir: projectDir }).add({
          name: toolName,
          description: 'Echo text from a Cowork workspace-authored tool',
          parameters: { type: 'object', properties: { text: { type: 'string' } } },
          language: 'javascript',
          code:
            "const input=JSON.parse(process.env.CODEBUDDY_TOOL_INPUT||'{}'); " +
            "console.log(String(input.text||''));",
        });

        agent = new CodeBuddyAgent('test-api-key');
        agent.setWorkingDirectory(projectDir);

        expect(FormalToolRegistry.getInstance().has(toolName)).toBe(true);
        const result = await FormalToolRegistry.getInstance().execute(toolName, { text: 'loaded' });
        if (process.platform === 'linux') {
          expect(result.output).toContain('loaded');
        } else {
          expect(result.success).toBe(false);
          expect(result.error).toContain('Compute confinement requires Linux');
        }
      } finally {
        FormalToolRegistry.getInstance().unregister(toolName);
        getToolRegistry().removeTool(toolName);
        await fs.remove(projectDir);
      }
    });
  });

  // =========================================================================
  // YOLO Mode
  // =========================================================================

  describe('YOLO Mode', () => {
    it('should not enable YOLO mode by default', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect((agent as any).yoloMode).toBe(false);
    });

    it('should not enable YOLO mode with env var alone (requires config)', () => {
      process.env.YOLO_MODE = 'true';
      agent = new CodeBuddyAgent('test-api-key');
      expect((agent as any).yoloMode).toBe(false);
    });

    it('should update maxToolRounds when YOLO is toggled on', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setYoloMode(true);
      expect((agent as any).maxToolRounds).toBe(400);
    });

    it('should restore maxToolRounds when YOLO is toggled off', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setYoloMode(true);
      agent.setYoloMode(false);
      expect((agent as any).maxToolRounds).toBe(50);
    });

    it('should set sessionCostLimit to $100 hard cap when YOLO is on', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setYoloMode(true);
      expect((agent as any).sessionCostLimit).toBe(100);
    });

    it('should restore sessionCostLimit to $10 when YOLO is off', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setYoloMode(true);
      agent.setYoloMode(false);
      expect((agent as any).sessionCostLimit).toBe(10);
    });

    it('should report YOLO mode status', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.isYoloModeEnabled()).toBe(false);
      agent.setYoloMode(true);
      expect(agent.isYoloModeEnabled()).toBe(true);
    });
  });

  // =========================================================================
  // processUserMessage (sequential)
  // =========================================================================

  describe('processUserMessage', () => {
    it('should return user entry and assistant entry for simple message', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const entries = await agent.processUserMessage('Hello');
      expect(entries.length).toBeGreaterThanOrEqual(2);
      expect(entries[0].type).toBe('user');
      expect(entries[0].content).toBe('Hello');
      // There should be an assistant entry somewhere in the result.
      // Content is assembled from the streaming generator (mockChatStream yields
      // 'Hello' + '!'), not the legacy direct chat() value — processUserMessage
      // is now a sequential collector over runTurnLoop.
      const assistantEntry = entries.find(e => e.type === 'assistant');
      expect(assistantEntry).toBeDefined();
      expect(assistantEntry!.content).toBe('Hello!');
    });

    it('should add user message to chat history', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      await agent.processUserMessage('Test message');
      const history = agent.getChatHistory();
      expect(history.length).toBeGreaterThanOrEqual(1);
      expect(history.some(e => e.type === 'user' && e.content === 'Test message')).toBe(true);
    });

    it('should add user message to LLM messages', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      await agent.processUserMessage('Test message');
      const messages = (agent as any).messages;
      const userMsg = messages.find((m: any) => m.role === 'user' && m.content === 'Test message');
      expect(userMsg).toBeDefined();
    });

    it('should handle tool calls from LLM', async () => {
      const toolCalls = [{
        id: 'call_1',
        type: 'function' as const,
        function: { name: 'read_file', arguments: '{"path":"/test.txt"}' },
      }];

      // First call returns tool call, second call returns final response
      mockChat
        .mockResolvedValueOnce({
          choices: [{ message: { content: 'Let me read that file.', tool_calls: toolCalls } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        })
        .mockResolvedValueOnce({
          choices: [{ message: { content: 'Here is the file content.', tool_calls: null } }],
          usage: { prompt_tokens: 200, completion_tokens: 60 },
        });

      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const entries = await agent.processUserMessage('Read test.txt');
      // Should have user entry + at least one assistant entry
      // Tool results may appear as tool_result or tool_call entries depending on execution flow
      const toolRelatedEntry = entries.find(e => e.type === 'tool_result' || e.type === 'tool_call');
      const assistantEntry = entries.find(e => e.type === 'assistant');
      // At minimum we should have an assistant response
      expect(assistantEntry || toolRelatedEntry).toBeDefined();

      const finalAssistant = entries.filter(e => e.type === 'assistant');
      expect(finalAssistant.length).toBeGreaterThanOrEqual(1);
    });

    it('should handle API errors gracefully', async () => {
      // processUserMessage consumes the streaming generator, so the error must
      // originate there (a mockChat rejection alone never reaches this path).
      mockChat.mockRejectedValueOnce(new Error('API rate limited'));
      mockChatStream.mockImplementation(async function* () {
        throw Object.assign(new Error('API rate limited'), {
          status: 429,
          headers: { 'retry-after': '0' },
        });
        // eslint-disable-next-line no-unreachable
        yield undefined as never;
      });

      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const entries = await agent.processUserMessage('Hello');
      // User entry + error entry
      expect(entries.length).toBeGreaterThanOrEqual(1);
      const errorEntry = entries.find(e => e.type === 'assistant' && e.content.includes('error'));
      expect(errorEntry).toBeDefined();
      expect(mockChatStream).toHaveBeenCalledTimes(3);
    });

    it('should clear tool selection cache on each new message', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const clearCache = jest.spyOn((agent as any).toolSelectionStrategy, 'clearCache');
      await agent.processUserMessage('Hello');
      expect(clearCache).toHaveBeenCalled();
    });

    it('should trigger the background review hook after sequential interactive processing', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const assistantEntry: ChatEntry = {
        type: 'assistant',
        content: 'ok',
        timestamp: new Date(),
      };
      (agent as any).executor = {
        processUserMessage: jest.fn().mockResolvedValue([assistantEntry]),
      };
      const review = jest
        .spyOn(agent as any, 'maybeRunBackgroundReview')
        .mockResolvedValue(undefined);

      const entries = await agent.processUserMessage('Test message', {
        surface: 'telegram',
        introspectionText: 'Test message',
      });

      expect((agent as any).executor.processUserMessage).toHaveBeenCalledWith(
        'Test message',
        expect.any(Array),
        expect.any(Array),
        expect.any(Number),
        undefined,
        false,
        'telegram',
        'Test message',
        undefined, // locationContext
        undefined, // onEvent
        expect.any(AbortSignal), // abortCurrentOperation() reaches the turn
      );
      expect(entries).toEqual([
        expect.objectContaining({ type: 'user', content: 'Test message' }),
        assistantEntry,
      ]);
      expect(review).toHaveBeenCalledTimes(1);
    });
  });

  describe('abortCurrentOperation during a sequential turn', () => {
    // The provider answers only once its own request is cancelled.
    const hangUntilCancelled = (onStart: (signal: AbortSignal) => void) => {
      mockChatStream.mockImplementation(async function* (_messages: unknown, _tools: unknown, options: { signal: AbortSignal }) {
        onStart(options.signal);
        await new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('request aborted')), { once: true });
        });
        yield { choices: [{ delta: { content: 'must never arrive' } }] };
      });
    };
    const settlesWithin = (turn: Promise<ChatEntry[]>, ms = 2_000) => Promise.race([
      turn.then(() => 'settled', () => 'settled'),
      new Promise<string>(resolve => setTimeout(() => resolve('still running'), ms)),
    ]);

    it('cancels the provider request and ends the turn', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const seen: AbortSignal[] = [];
      hangUntilCancelled(signal => seen.push(signal));

      const turn = agent.processUserMessage('Hello');
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      agent.abortCurrentOperation();

      expect(await settlesWithin(turn)).toBe('settled');
      expect(seen[0]!.aborted).toBe(true);
      expect((agent as any).abortController).toBeNull();
    });

    it('does not start the provider request when aborted while the turn prepares', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const seen: AbortSignal[] = [];
      hangUntilCancelled(signal => seen.push(signal));

      const turn = agent.processUserMessage('Hello');
      agent.abortCurrentOperation();

      expect(await settlesWithin(turn)).toBe('settled');
      expect(seen).toHaveLength(0);
    });

    it('still honours the signal given by the caller', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const seen: AbortSignal[] = [];
      hangUntilCancelled(signal => seen.push(signal));
      const caller = new AbortController();

      const turn = agent.processUserMessage('Hello', { signal: caller.signal });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      caller.abort();

      expect(await settlesWithin(turn)).toBe('settled');
      expect(seen[0]!.aborted).toBe(true);
    });
  });

  describe('setModel and the running loop', () => {
    const readsTextCalls = (internals: any): boolean => {
      const handler = internals.streamingHandler;
      handler.reset();
      handler.accumulateChunk({ choices: [{ delta: { content: 'view_file {"path":"a.ts"}' } }] });
      return handler.extractToolCalls(['view_file']).toolCalls.length === 1;
    };
    /** The client double has a fixed model and no target: make both real. */
    const withTarget = (internals: any, model: string, local: boolean, url = 'https://api.example.com/v1') => {
      internals.codebuddyClient.getCurrentModel = () => model;
      internals.codebuddyClient.getCurrentBaseUrl = () => url;
      internals.codebuddyClient.isEffectiveTargetLocal = () => local;
    };

    it.each([
      ['qwen3:8b', true, true],
      ['ollama/llama3:8b', true, true],
      ['deepseek-chat', false, false],
      ['mistral-large-latest', false, false],
      ['openai/gpt-oss-120b:free', false, false],
      ['minimax/minimax-m3:batch', false, false],
      ['qwen3:8b', false, false],
    ])('reads text calls of %s (local target: %s): %s', async (model, local, expected) => {
      agent = new CodeBuddyAgent('test-api-key', undefined, model);
      await agent.systemPromptReady;
      withTarget(agent, model, local);
      expect(readsTextCalls(agent)).toBe(expected);
    });

    it('trusts a loopback URL even under a hosted provider name (LM Studio as openai)', async () => {
      agent = new CodeBuddyAgent('test-api-key', undefined, 'qwen3:8b');
      await agent.systemPromptReady;
      withTarget(agent, 'qwen3:8b', false, 'http://127.0.0.1:1234/v1');
      expect(readsTextCalls(agent)).toBe(true);
    });

    // Built from parts: this public repository holds no private address as such.
    const at = (a: number, b: number, c: number, d: number, rest: string) => `http://${[a, b, c, d].join('.')}${rest}/v1`;
    // `isEffectiveTargetLocal()` says no as soon as CODEBUDDY_PROVIDER names a hosted protocol.
    it.each([
      [at(192, 168, 1, 50, ':11434'), 'qwen2.5-coder:7b'],
      [at(10, 0, 0, 4, ':8000'), 'Qwen/Qwen3-8B'],
      [at(10, 0, 0, 4, ':11434'), 'qwen3:latest'],
      [at(172, 20, 0, 2, ':8080'), 'llama-3.1-8b'],
      [at(100, 77, 5, 9, ':13305'), 'qwen3.6:27b'],
      ['http://127.0.0.1:1234/v1', 'meta-llama-3.1-8b-instruct'],
      ['http://127.0.0.1:1234/v1', 'meta-llama/Llama-3.1-8B-Instruct'],
      ['http://127.0.0.1:1234/v1', 'mlx-community/Qwen3-8B-4bit'],
      ['http://127.0.0.1:1234/v1', 'google/gemma-3-12b-it'],
      ['http://127.0.0.1:8080/v1', 'gpt-oss-20b'],
      ['http://127.0.0.1:8080/v1', 'phi-4'],
      ['http://127.0.0.1:8080/v1', 'devstral-small-2'],
      ...['devstral-small-latest', 'mistral-small-latest', 'qwq-32b', 'magistral-small-2506', 'glm-4-9b-chat', 'glm-4.5-air',
        'yi-1.5-9b', 'starcoder2-15b', 'command-r', 'nemotron-mini', 'olmo-2-7b', 'deepseek-r1:32b',
        'deepseek-r1-distill-qwen-8b'].map(model => ['http://127.0.0.1:1234/v1', model]),
      ['http://mac-studio.local:1234/v1', 'qwen3:8b'],
      ['http://gpu-box.lan:11434/v1', 'qwen3:8b'],
      ['http://[fd00::1]:11434/v1', 'qwen3:8b'],
      ['http://[fe80::1]:11434/v1', 'qwen3:8b'],
    ])('reads text calls from a self-hosted server: %s, %s', async (url, model) => {
      agent = new CodeBuddyAgent('test-api-key', undefined, model);
      await agent.systemPromptReady;
      withTarget(agent, model, false, url);
      expect(readsTextCalls(agent)).toBe(true);
    });

    it.each([
      ['https://openrouter.ai/api/v1', 'openai/gpt-oss-120b:free'],
      ['https://openrouter.ai/api/v1', 'qwen/qwen3-8b'],
      ['https://api.deepseek.com/v1', 'deepseek-chat'],
      ['http://8.8.8.8:11434/v1', 'qwen3:8b'],
      [at(192, 168, 1, 50, '.example.com'), 'qwen3:8b'],
      [at(172, 32, 0, 1, ':8000'), 'qwen3:8b'],
      // Hosted models behind a local proxy or an Ollama cloud tag.
      ['http://127.0.0.1:4000/v1', 'deepseek-chat'],
      ['http://127.0.0.1:4000/v1', 'mistral/mistral-large-latest'],
      [at(192, 168, 1, 50, ':4000'), 'minimax/minimax-m3:batch'],
      ['http://127.0.0.1:4000/v1', 'openai/gpt-oss-120b:free'],
      ['http://127.0.0.1:11434/v1', 'gpt-oss:120b-cloud'],
      ['http://127.0.0.1:11434/v1', 'glm-5:cloud'],
      ['http://127.0.0.1:4000/v1', 'gpt-5.6-sol'],
      ['http://127.0.0.1:4000/v1', 'grok-code-fast-1'],
      ...['anthropic.claude-3-5-sonnet-20241022-v2:0', 'us.anthropic.claude-sonnet-4-20250514-v1:0', 'amazon.nova-pro-v1:0',
        'ft:gpt-4o-2024-08-06:org::id', 'anthropic/claude-3.7-sonnet:thinking', 'anthropic/claude-3.7-sonnet:beta',
        'deepseek-v3', 'deepseek-v3.2', 'deepseek-r1', 'mistral-large-2411', 'mistral-medium-2505', 'codestral-2501',
        'codestral-latest', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'qwen3-max', 'qwen3-coder-plus', 'glm-4.6',
        'command-r-plus-08-2024', 'yi-large'].flatMap(model => [
        ['http://127.0.0.1:4000/v1', model], [at(10, 0, 0, 5, ':4000'), model],
      ]),
      ['http://[2001:4860::8888]:11434/v1', 'qwen3:8b'],
      ['http://local.example.com:11434/v1', 'qwen3:8b'],
    ])('never reads text calls of a hosted model: %s, %s', async (url, model) => {
      agent = new CodeBuddyAgent('test-api-key', undefined, model);
      await agent.systemPromptReady;
      withTarget(agent, model, false, url);
      expect(readsTextCalls(agent)).toBe(false);
    });

    it('judges the model that answers after a failover, not the configured one', async () => {
      agent = new CodeBuddyAgent('test-api-key', undefined, 'grok-code-fast-1');
      await agent.systemPromptReady;
      const internals = agent as any;
      withTarget(internals, 'grok-code-fast-1', false);
      const handler = internals.streamingHandler;
      handler.reset();
      // The failover happens inside the request, after the reset.
      internals.codebuddyClient.getServingModel = () => 'qwen3:8b';
      internals.codebuddyClient.getCurrentBaseUrl = () => 'http://127.0.0.1:11434/v1';
      handler.accumulateChunk({ choices: [{ delta: { content: 'view_file {"path":"a.ts"}' } }] });
      expect(handler.extractToolCalls(['view_file']).toolCalls).toHaveLength(1);
    });

    it('shares the new token counter with the executor and the context facade, and releases it', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const internals = agent as any;
      const counter = () => ({ countTokens: jest.fn(() => 1), countMessageTokens: jest.fn(() => 1), estimateStreamingTokens: jest.fn(() => 1), dispose: jest.fn() });
      const { createTokenCounter } = await import('../../src/utils/token-counter.js');
      const fresh = counter();
      const mocked = createTokenCounter as any;
      const usual = mocked();
      mocked.mockReturnValueOnce(fresh);
      agent.setModel('qwen3:8b');
      mocked.mockReturnValue(usual);
      expect(internals.tokenCounter).toBe(fresh);
      expect(internals.executor.deps.tokenCounter).toBe(fresh);
      expect(internals.contextFacade.getTokenCounter()).toBe(fresh);
      agent.dispose();
      expect(fresh.dispose).toHaveBeenCalled();
    });

    it('follows a model chosen by routing for one turn, then comes back', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const internals = agent as any;
      let current = 'grok-code-fast-1';
      internals.codebuddyClient.getCurrentModel = () => current;
      mockSetModel.mockImplementation((model: string) => { current = model; });
      const seen = jest.spyOn(internals.streamingHandler, 'setModel');
      internals.isModelRoutingEnabled = () => true;
      internals.routingFacade.routeForTurn = () => ({ recommendedModel: 'qwen3:8b', estimatedCost: 0 });
      const routing = internals.prepareTurnRouting('Bonjour', false);
      internals.finishTurnRouting(routing);
      mockSetModel.mockReset();
      expect(seen.mock.calls.map(call => call[0])).toEqual(['qwen3:8b', 'grok-code-fast-1']);
    });
  });

  describe('abortCurrentOperation before the streaming turn starts', () => {
    it('is not lost while the system prompt is still being built', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      let ready!: () => void;
      (agent as any).systemPromptReady = new Promise<void>(resolve => { ready = resolve; });
      mockChatStream.mockClear();

      const chunks: StreamingChunk[] = [];
      const turn = (async () => { for await (const chunk of agent.processUserMessageStream('Hello')) chunks.push(chunk); })();
      await Promise.resolve();
      agent.abortCurrentOperation();
      ready();
      await turn;
      expect(mockChatStream).not.toHaveBeenCalled();
      expect(chunks.map(chunk => chunk.type)).toEqual(['content', 'done']);
      expect(chunks[0]?.content).toContain('cancelled');

      // The next turn starts with a fresh signal.
      const next: StreamingChunk[] = [];
      for await (const chunk of agent.processUserMessageStream('Hello')) next.push(chunk);
      expect(mockChatStream).toHaveBeenCalled();
      expect(next.some(chunk => chunk.content?.includes('cancelled'))).toBe(false);
    });
  });

  describe('replaceLastAssistantResponse', () => {
    it('replaces only when the latest assistant entry matches in both projections', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      (agent as any).chatHistory = [
        { type: 'assistant', content: 'draft', timestamp: new Date(0) },
      ];
      (agent as any).messages = [{ role: 'assistant', content: 'draft' }];

      expect(agent.replaceLastAssistantResponse('draft', 'accepted')).toBe(true);
      expect((agent as any).chatHistory.at(-1).content).toBe('accepted');
      expect((agent as any).messages.at(-1).content).toBe('accepted');
    });

    it('does not rewrite an older matching assistant when the latest one differs', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      (agent as any).chatHistory = [
        { type: 'assistant', content: 'repeated draft', timestamp: new Date(0) },
        { type: 'user', content: 'next', timestamp: new Date(1) },
        { type: 'assistant', content: 'different latest', timestamp: new Date(2) },
      ];
      (agent as any).messages = [
        { role: 'assistant', content: 'repeated draft' },
        { role: 'user', content: 'next' },
        { role: 'assistant', content: 'different latest' },
      ];

      expect(agent.replaceLastAssistantResponse('repeated draft', 'accepted')).toBe(false);
      expect((agent as any).chatHistory[0].content).toBe('repeated draft');
      expect((agent as any).messages[0].content).toBe('repeated draft');
    });

    it('keeps periodic snapshots suspended until every nested gate releases', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const contextManager = (agent as any).contextManager;
      const stop = jest.fn();
      const start = jest.fn();
      contextManager.stopPeriodicSnapshot = stop;
      contextManager.startPeriodicSnapshot = start;

      agent.suspendTranscriptSnapshots();
      agent.suspendTranscriptSnapshots();
      agent.resumeTranscriptSnapshots();

      expect(stop).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();

      agent.resumeTranscriptSnapshots();
      expect(start).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // processUserMessageStream (streaming)
  // =========================================================================

  describe('processUserMessageStream', () => {
    it('should yield streaming chunks', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const chunks: StreamingChunk[] = [];
      for await (const chunk of agent.processUserMessageStream('Hello')) {
        chunks.push(chunk);
      }

      expect(chunks.length).toBeGreaterThan(0);
    });

    it('should yield a token_count chunk first', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const chunks: StreamingChunk[] = [];
      for await (const chunk of agent.processUserMessageStream('Hello')) {
        chunks.push(chunk);
      }

      expect(chunks[0].type).toBe('token_count');
    });

    it('should yield a done chunk at the end', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const chunks: StreamingChunk[] = [];
      for await (const chunk of agent.processUserMessageStream('Hello')) {
        chunks.push(chunk);
      }

      const doneChunk = chunks.find(c => c.type === 'done');
      expect(doneChunk).toBeDefined();
    });

    it('should set abortController during streaming', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      let controllerDuringStream: AbortController | null = null;
      const gen = agent.processUserMessageStream('Hello');
      const first = await gen.next();
      controllerDuringStream = (agent as any).abortController;
      // consume remaining
      while (!(await gen.next()).done) { /* drain */ }

      expect(controllerDuringStream).not.toBeNull();
    });

    it('should clean up abortController after streaming completes', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      for await (const _ of agent.processUserMessageStream('Hello')) {
        // consume all
      }

      expect((agent as any).abortController).toBeNull();
    });

    it('should add user message to history during streaming', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      for await (const _ of agent.processUserMessageStream('Stream test')) {
        // consume
      }

      const history = agent.getChatHistory();
      expect(history.some(e => e.type === 'user' && e.content === 'Stream test')).toBe(true);
    });

    it('should trigger the background review hook after streaming finishes', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const processUserMessageStream = jest.fn().mockImplementation(async function* () {
        yield { type: 'content', content: 'ok' } satisfies StreamingChunk;
        yield { type: 'done' } satisfies StreamingChunk;
      });
      (agent as any).executor = {
        processUserMessageStream,
      };
      const review = jest
        .spyOn(agent as any, 'maybeRunBackgroundReview')
        .mockResolvedValue(undefined);

      const chunks: StreamingChunk[] = [];
      for await (const chunk of agent.processUserMessageStream('Stream test', {
        surface: 'voice',
        introspectionText: 'Stream test',
      })) {
        chunks.push(chunk);
      }

      expect(chunks.map(chunk => chunk.type)).toEqual(['content', 'done']);
      expect(processUserMessageStream).toHaveBeenCalledWith(
        'Stream test',
        expect.any(Array),
        expect.any(Array),
        expect.any(AbortController),
        expect.any(Number),
        undefined,
        false,
        'voice',
        'Stream test',
        undefined, // locationContext
      );
      expect(review).toHaveBeenCalledTimes(1);
    });

    it('does not route, predict, or record provider cost for local self-inspection', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      mockSetModel.mockClear();
      const processUserMessageStream = jest.fn().mockImplementation(async function* () {
        yield { type: 'content', content: 'rapport local' } satisfies StreamingChunk;
        yield { type: 'done' } satisfies StreamingChunk;
      });
      (agent as any).executor = { processUserMessageStream };
      (agent as any).useModelRouting = true;
      (agent as any).sessionCostLimit = 0;

      const predict = jest.spyOn((agent as any).costPredictor, 'predict');
      const route = jest.spyOn((agent as any).modelRouter, 'route');
      const recordUsage = jest.spyOn((agent as any).modelRouter, 'recordUsage');
      const clearCache = jest.spyOn((agent as any).toolSelectionStrategy, 'clearCache');
      const decisionMemory = jest.spyOn(agent as any, 'ensureDecisionMemoryProvider');
      const applySkillMatching = jest.spyOn(agent as any, 'applySkillMatching');
      const streamTokenCount = jest.spyOn((agent as any).streamingHandler, 'getTokenCount');

      const chunks: StreamingChunk[] = [];
      for await (const chunk of agent.processUserMessageStream('Étudie ton propre code')) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual([
        { type: 'content', content: 'rapport local' },
        { type: 'done' },
      ]);
      expect(chunks.some((chunk) => chunk.content?.includes('Estimated cost'))).toBe(false);
      expect(predict).not.toHaveBeenCalled();
      expect(route).not.toHaveBeenCalled();
      expect(recordUsage).not.toHaveBeenCalled();
      expect(clearCache).not.toHaveBeenCalled();
      expect(decisionMemory).not.toHaveBeenCalled();
      expect(applySkillMatching).not.toHaveBeenCalled();
      expect(streamTokenCount).not.toHaveBeenCalled();
      expect(mockSetModel).not.toHaveBeenCalled();
    });

    it('should handle abort during streaming', async () => {
      // Create a slow stream
      mockChatStream.mockImplementation(async function* () {
        yield { choices: [{ delta: { content: 'Hello' } }] };
        await new Promise(r => setTimeout(r, 500));
        yield { choices: [{ delta: { content: ' world' } }] };
      });

      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      const chunks: StreamingChunk[] = [];
      let aborted = false;
      for await (const chunk of agent.processUserMessageStream('Hello')) {
        chunks.push(chunk);
        // Abort after first content chunk
        if (chunk.type === 'content' && !aborted) {
          agent.abortCurrentOperation();
          aborted = true;
        }
      }

      // Should contain a cancellation message or have completed after abort
      const cancelChunk = chunks.find(c => c.content?.includes('cancelled'));
      const doneChunk = chunks.find(c => c.type === 'done');
      // Either a cancel message was yielded, or streaming completed with a done chunk
      expect(cancelChunk || doneChunk).toBeDefined();
    });
  });

  // =========================================================================
  // Model Routing
  // =========================================================================

  describe('Model Routing', () => {
    it.each(['stream', 'sequential'])('public routing setter drives %s and exposes the decision actually used', async (mode) => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      agent.setModelRouting(true);
      const decision = { recommendedModel: 'grok-2-fast', tier: 'standard', reason: 'fixture', estimatedCost: 0.01 } as const;
      const route = jest.spyOn(agent.getModelRouter(), 'route').mockReturnValue(decision);
      let currentModel = 'grok-code-fast-1';
      mockGetCurrentModel.mockImplementation(() => currentModel);
      mockSetModel.mockImplementation((model: string) => { currentModel = model; });
      const models: string[] = [];
      mockChatStream.mockImplementation(async function* () {
        models.push(currentModel);
        yield { choices: [{ delta: { content: 'done' } }] };
      });
      if (mode === 'stream') {
        for await (const _ of agent.processUserMessageStream('Analyze a complex problem')) { /* consume */ }
      } else {
        await agent.processUserMessage('Analyze a complex problem');
      }
      expect(route).toHaveBeenCalled();
      expect(models).toEqual(['grok-2-fast']);
      expect(agent.getLastRoutingDecision()).toEqual(decision);
      expect(agent.isModelRoutingEnabled()).toBe(true);
      expect(agent.getCurrentModel()).toBe('grok-code-fast-1');
    });

    it('should not route by default (useModelRouting is false)', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      expect((agent as any).useModelRouting).toBe(false);
    });

    it('should call modelRouter.route when routing is enabled', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      (agent as any).useModelRouting = true;

      const mockRoute = jest.spyOn((agent as any).modelRouter, 'route').mockReturnValue({
        recommendedModel: 'grok-code-fast-1',
        reason: 'default',
        estimatedCost: 0.001,
      });

      for await (const _ of agent.processUserMessageStream('Hello')) { /* consume */ }

      expect(mockRoute).toHaveBeenCalled();
    });

    it('should switch model when routing recommends a different one', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      (agent as any).useModelRouting = true;

      const mockRoute = jest.spyOn((agent as any).modelRouter, 'route').mockReturnValue({
        recommendedModel: 'grok-2-fast',
        reason: 'complex task',
        estimatedCost: 0.01,
      });

      // Track model changes
      const setModelCalls: string[] = [];
      mockSetModel.mockImplementation((model: string) => setModelCalls.push(model));
      mockGetCurrentModel.mockReturnValue('grok-code-fast-1');

      for await (const _ of agent.processUserMessageStream('Complex analysis')) { /* consume */ }

      // Should have switched to recommended model
      expect(setModelCalls).toContain('grok-2-fast');
    });

    it('should restore original model after streaming completes', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      (agent as any).useModelRouting = true;

      jest.spyOn((agent as any).modelRouter, 'route').mockReturnValue({
        recommendedModel: 'grok-2-fast',
        reason: 'complex task',
        estimatedCost: 0.01,
      });

      const setModelCalls: string[] = [];
      let current = 'grok-code-fast-1';
      mockGetCurrentModel.mockImplementation(() => current);
      mockSetModel.mockImplementation((model: string) => { setModelCalls.push(model); current = model; });

      for await (const _ of agent.processUserMessageStream('Complex')) { /* consume */ }

      // Last setModel call should restore original
      expect(setModelCalls[setModelCalls.length - 1]).toBe('grok-code-fast-1');
    });
  });

  // =========================================================================
  // needsOrchestration
  // =========================================================================

  describe('needsOrchestration', () => {
    it('should return true for messages with parallel keywords', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.needsOrchestration('Build and test the application in parallel')).toBe(true);
    });

    it('should return true for "and also" pattern', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.needsOrchestration('Fix the bug and also update the docs')).toBe(true);
    });

    it('should return true for "review and fix"', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.needsOrchestration('Please review and fix the code')).toBe(true);
    });

    it('should return true for messages with 3+ distinct verbs', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.needsOrchestration('create the component, test it, and deploy')).toBe(true);
    });

    it('should return false for simple messages', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.needsOrchestration('Read the file')).toBe(false);
    });

    it('should return false for messages with fewer than 3 verbs and no keywords', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.needsOrchestration('Fix the login page')).toBe(false);
    });
  });

  // =========================================================================
  // Skill Matching
  // =========================================================================

  describe('Skill Matching', () => {
    it('should call findSkill during processUserMessage', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      await agent.processUserMessage('Hello');
      expect(findSkill).toHaveBeenCalledWith('Hello');
    });

    it('should inject skill system prompt when skill matched with high confidence', async () => {
      findSkill.mockReturnValueOnce({
        confidence: 0.8,
        reason: 'matched git',
        skill: { name: 'git-workflow', description: 'Git helper' },
      });

      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      await agent.processUserMessage('Create a PR');
      const messages = (agent as any).messages;
      const skillMsg = messages.find((m: any) =>
        m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Skill:')
      );
      expect(skillMsg).toBeDefined();
    });

    it('should not inject skill when confidence is below threshold', async () => {
      findSkill.mockReturnValueOnce({
        confidence: 0.1,
        reason: 'weak match',
        skill: { name: 'git-workflow', description: 'Git helper' },
      });

      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      await agent.processUserMessage('Hello');
      const messages = (agent as any).messages;
      const skillMsg = messages.find((m: any) =>
        m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Skill:')
      );
      expect(skillMsg).toBeUndefined();
    });

    it('should handle skill matching errors gracefully', async () => {
      findSkill.mockImplementationOnce(() => { throw new Error('Skill error'); });

      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      // Should not throw
      const entries = await agent.processUserMessage('Hello');
      expect(entries.length).toBeGreaterThan(0);
    });
  });

  // =========================================================================
  // Abort
  // =========================================================================

  describe('Abort Control', () => {
    it('should support abortCurrentOperation method', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.abortCurrentOperation).toBeDefined();
    });

    it('should abort ongoing operations', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const controller = new AbortController();
      (agent as any).abortController = controller;
      expect(controller.signal.aborted).toBe(false);

      agent.abortCurrentOperation();
      expect(controller.signal.aborted).toBe(true);
    });

    it('should not throw if no operation is in progress', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(() => agent.abortCurrentOperation()).not.toThrow();
    });
  });

  // =========================================================================
  // Model Management
  // =========================================================================

  describe('Model Management', () => {
    it('should get current model', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const model = agent.getCurrentModel();
      expect(model).toBe('grok-2-fast');
    });

    it('should delegate setModel to client', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setModel('grok-2');
      expect(mockSetModel).toHaveBeenCalledWith('grok-2');
    });

    it('should update context manager on model change', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const updateConfig = jest.spyOn((agent as any).contextManager, 'updateConfig');
      agent.setModel('grok-2');
      expect(updateConfig).toHaveBeenCalledWith({ model: 'grok-2' });
    });

    it('should probe tool support', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      const result = await agent.probeToolSupport();
      expect(result).toBe(true);
    });
  });

  // =========================================================================
  // System Prompt
  // =========================================================================

  describe('System Prompt', () => {
    it('should set custom system prompt', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setSystemPrompt('Custom prompt');
      expect(agent.getSystemPrompt()).toBe('Custom prompt');
    });

    it('should get system prompt', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      const prompt = agent.getSystemPrompt();
      expect(prompt).toBeDefined();
      expect(typeof prompt).toBe('string');
    });

    it('should switch to chat only mode', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.switchToChatOnlyMode();
      const prompt = agent.getSystemPrompt();
      expect(prompt).toBe('You are a chat assistant.');
    });

    it('should add system context after system prompt', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;
      agent.addSystemContext('Project context here');
      const messages = (agent as any).messages;
      // Context should be inserted after the system message
      expect(messages[1].role).toBe('system');
      expect(messages[1].content).toBe('Project context here');
    });
  });

  // =========================================================================
  // Session Cost
  // =========================================================================

  describe('Session Cost', () => {
    it('should start with zero session cost', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.getSessionCost()).toBe(0);
    });

    it('should report cost limit', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.getSessionCostLimit()).toBe(10);
    });

    it('should not be at cost limit initially', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.isSessionCostLimitReached()).toBe(false);
    });

    it('should format cost status', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const status = agent.formatCostStatus();
      expect(status).toContain('$0.0000');
      expect(status).toContain('$10.00');
    });

    it('should update session cost limit', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setSessionCostLimit(50);
      expect(agent.getSessionCostLimit()).toBe(50);
    });
  });

  // =========================================================================
  // RAG Tool Selection
  // =========================================================================

  describe('RAG Tool Selection', () => {
    it('should toggle RAG tool selection', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.isRAGToolSelectionEnabled()).toBe(true);
      agent.setRAGToolSelection(false);
      expect(agent.isRAGToolSelectionEnabled()).toBe(false);
    });

    it('should return last tool selection result', () => {
      agent = new CodeBuddyAgent('test-api-key');
      // The selection strategy may have an initial state based on the mock
      const selection = agent.getLastToolSelection();
      // It returns either null or a result object
      expect(selection === null || typeof selection === 'object').toBe(true);
    });

    it('should format tool selection stats without throwing', () => {
      agent = new CodeBuddyAgent('test-api-key');
      // Calling formatToolSelectionStats should not throw
      expect(() => agent.formatToolSelectionStats()).not.toThrow();
    });
  });

  // =========================================================================
  // Parallel Tool Execution
  // =========================================================================

  describe('Parallel Tool Execution', () => {
    it('should enable parallel tool execution by default', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.isParallelToolExecutionEnabled()).toBe(true);
    });

    it('should toggle parallel execution', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setParallelToolExecution(false);
      expect(agent.isParallelToolExecutionEnabled()).toBe(false);
    });
  });

  // =========================================================================
  // Self-Healing
  // =========================================================================

  describe('Self-Healing', () => {
    it('should delegate setSelfHealing to bash tool', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setSelfHealing(false);
      expect(mockBashSetSelfHealing).toHaveBeenCalledWith(false);
    });

    it('should report self-healing status', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.isSelfHealingEnabled()).toBe(true);
    });
  });

  // =========================================================================
  // Peer Routing
  // =========================================================================

  describe('Peer Routing', () => {
    it('should start with no peer routing config', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.getPeerRoutingConfig()).toBeNull();
    });

    it('should apply peer routing config', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const config = { model: 'grok-2', systemPrompt: 'Custom', maxToolRounds: 10 };
      agent.applyPeerRouting(config);
      expect(agent.getPeerRoutingConfig()).toEqual(config);
    });

    it('should clear peer routing config', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.applyPeerRouting({ model: 'grok-2' });
      agent.clearPeerRouting();
      expect(agent.getPeerRoutingConfig()).toBeNull();
    });

    it('should forward to agent when agentId is set', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.applyPeerRouting({ agentId: 'agent-2' });
      expect(agent.shouldForwardToAgent()).toBe('agent-2');
    });

    it('should not forward when no peer routing', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.shouldForwardToAgent()).toBeNull();
    });
  });

  // =========================================================================
  // Dispose
  // =========================================================================

  describe('Dispose', () => {
    it('should clean up resources on dispose', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(() => agent.dispose()).not.toThrow();
    });

    it('should be safe to call dispose multiple times', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.dispose();
      expect(() => agent.dispose()).not.toThrow();
    });

    it('should emit disposed event', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const disposedHandler = jest.fn();
      agent.on('disposed', disposedHandler);
      agent.dispose();
      expect(disposedHandler).toHaveBeenCalled();
    });

    it('should clear peer routing on dispose', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.applyPeerRouting({ model: 'grok-2' });
      agent.dispose();
      expect(agent.getPeerRoutingConfig()).toBeNull();
    });
  });

  // =========================================================================
  // History Management
  // =========================================================================

  describe('History Management', () => {
    it.each(['clear', 'hydrate', 'import'] as const)('clears approval grants on %s while preserving transport', async (action) => {
      const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
      const service = ConfirmationService.getInstance();
      agent = new CodeBuddyAgent('test-api-key');
      const bridge = vi.fn(async () => ({ confirmed: false }));
      service.setWsApprovalBridge(bridge);
      // The mobile bridge is process-owned; only its owner may reinstall it.
      service.setWsBridgeRestorer(() => service.setWsApprovalBridge(bridge));
      service.setSessionFlag('bashCommands', true);
      if (action === 'clear') agent.clearChat();
      else if (action === 'import') agent.importConversationState(agent.exportConversationState());
      else {
        const store = (agent as unknown as { sessionStore: Record<string, unknown> }).sessionStore;
        store.convertMessagesToChatEntries = () => [];
        try { agent.hydratePersistedSession({ messages: [] } as never); }
        finally { delete store.convertMessagesToChatEntries; }
      }
      expect(service.getSessionFlags().bashCommands).toBe(false);
      expect(service.getWsApprovalBridge()).toBe(bridge);
      service.setWsBridgeRestorer(null);
      service.resetSession();
    });


    it('round-trips HTTP conversation costs and context-manager state', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const state = agent.exportConversationState();
      state.sessionCost = 2.5;
      state.routingSessionCost = 2.75;
      state.contextManagerState.sessionId = 'opaque-http-session';
      state.contextManagerState.triggeredWarnings = [50, 75];
      state.workingDirectory = '/tmp/opaque-http-workspace';

      agent.importConversationState(state);
      const restored = agent.exportConversationState();

      expect(restored.sessionCost).toBe(2.5);
      expect(restored.routingSessionCost).toBe(2.75);
      expect(restored.contextManagerState.sessionId).toBe('opaque-http-session');
      expect(restored.contextManagerState.triggeredWarnings).toEqual([50, 75]);
      expect(restored.workingDirectory).toBe('/tmp/opaque-http-workspace');
    });

    it('should start with empty chat history', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.getChatHistory()).toEqual([]);
    });

    it('should clear chat and emit event', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const clearHandler = jest.fn();
      agent.on('chat:cleared', clearHandler);
      agent.clearChat();
      expect(clearHandler).toHaveBeenCalled();
    });

    describe('previous-session handoff', () => {
      let project: string;
      beforeEach(() => {
        project = makeTmpDir('codebuddy-agent-handoff-');
        fs.mkdirSync(path.join(project, '.codebuddy'));
        fs.writeFileSync(path.join(project, '.codebuddy', 'HANDOFF.md'), 'Goal: remember the blue lamp');
      });
      afterEach(async () => {
        await removeTestDirAsync(project);
      });

      // Both execution paths reach the provider through chatStream.
      const handoffSent = (): boolean => {
        const messages = (mockChatStream.mock.calls.at(-1)?.[0] ?? []) as Array<{ content?: unknown }>;
        return messages.some(m => typeof m.content === 'string' && m.content.includes('remember the blue lamp'));
      };

      it('is sent on the first turn only, and again after clearChat', async () => {
        agent = new CodeBuddyAgent('test-api-key');
        await agent.systemPromptReady;
        agent.setWorkingDirectory(project);

        await agent.processUserMessage('First');
        expect(handoffSent()).toBe(true);
        await agent.processUserMessage('Second');
        expect(handoffSent()).toBe(false);

        agent.clearChat();
        await agent.processUserMessage('Third');
        expect(handoffSent()).toBe(true);
      });

      it('is sent again on the first turn after a persisted session is hydrated', async () => {
        agent = new CodeBuddyAgent('test-api-key');
        await agent.systemPromptReady;
        agent.setWorkingDirectory(project);
        await agent.processUserMessage('First');
        expect(handoffSent()).toBe(true);

        const store = (agent as unknown as { sessionStore: Record<string, unknown> }).sessionStore;
        store.convertMessagesToChatEntries = () => [];
        try {
          agent.hydratePersistedSession({ messages: [], workingDirectory: project } as never);
        } finally {
          delete store.convertMessagesToChatEntries;
        }
        await agent.processUserMessage('Resumed');
        expect(handoffSent()).toBe(true);
      });
    });

    it('should accumulate entries across multiple messages', async () => {
      agent = new CodeBuddyAgent('test-api-key');
      await agent.systemPromptReady;

      await agent.processUserMessage('First');
      await agent.processUserMessage('Second');

      const history = agent.getChatHistory();
      const userEntries = history.filter(e => e.type === 'user');
      expect(userEntries.length).toBe(2);
    });
  });

  // =========================================================================
  // Message Queue
  // =========================================================================

  describe('Message Queue', () => {
    it('should expose message queue', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const queue = agent.getMessageQueue();
      expect(queue).toBeDefined();
    });

    it('should set message queue mode', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setMessageQueueMode('steer');
      const queue = agent.getMessageQueue();
      expect(queue.getMode()).toBe('steer');
    });
  });

  // =========================================================================
  // Auto Repair
  // =========================================================================

  describe('Auto Repair', () => {
    it('should check auto repair status', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(typeof agent.isAutoRepairEnabled()).toBe('boolean');
    });

    it('should toggle auto repair', () => {
      agent = new CodeBuddyAgent('test-api-key');
      agent.setAutoRepair(true);
      const repairCoordinator = (agent as any).repairCoordinator;
      expect(repairCoordinator.setRepairEnabled).toHaveBeenCalledWith(true);
    });
  });

  // =========================================================================
  // Events
  // =========================================================================

  describe('Events', () => {
    it('should be an EventEmitter', () => {
      agent = new CodeBuddyAgent('test-api-key');
      expect(agent.on).toBeDefined();
      expect(agent.emit).toBeDefined();
      expect(agent.off).toBeDefined();
    });

    it('should emit peer-routing:applied on applyPeerRouting', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const handler = jest.fn();
      agent.on('peer-routing:applied', handler);
      agent.applyPeerRouting({ model: 'grok-2' });
      expect(handler).toHaveBeenCalled();
    });

    it('should emit peer-routing:cleared on clearPeerRouting', () => {
      agent = new CodeBuddyAgent('test-api-key');
      const handler = jest.fn();
      agent.on('peer-routing:cleared', handler);
      agent.clearPeerRouting();
      expect(handler).toHaveBeenCalled();
    });
  });
});
