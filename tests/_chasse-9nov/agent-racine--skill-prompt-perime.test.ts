/**
 * Chasse aux bogues du 2026-11-09 — zone agent-racine.
 *
 * Reproduction : le message système « [Skill: X] » injecté par
 * CodeBuddyAgent.applySkillMatching() quand un skill correspond reste dans le
 * contexte aux tours suivants où plus aucun skill ne correspond, alors que la
 * branche « aucun skill » annonce « clear any previous skill context » et que la
 * branche « skill désactivé » retire bien ce message.
 *
 * Les simulations reprennent celles de tests/agent/codebuddy-agent.test.ts
 * (agent constructible hors réseau), sauf l'adaptateur de skill qui renvoie le
 * nom du skill trouvé.
 */

import { mockContextConfig } from '../helpers/context-manager-config.js';
import { EventEmitter } from 'events';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import { findSkill } from '../../src/skills/index.js';
import { resetLocalRuntimeContextProbeCache } from '../../src/config/local-runtime-context.js';
import { resetRuntimeModelContextCache } from '../../src/config/model-tools.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';

const mockChat = jest.fn();
const mockChatStream = jest.fn();
const mockGetCurrentModel = jest.fn().mockReturnValue('grok-2-fast');
const mockSetModel = jest.fn();
const mockProbeToolSupport = jest.fn().mockResolvedValue(true);

jest.mock('../../src/codebuddy/client.js', () => ({
  CodeBuddyClient: jest.fn().mockImplementation(function() { return {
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
  findSkill: jest.fn().mockReturnValue(null),
  findStarterPack: jest.fn().mockReturnValue(null),
}));

jest.mock('../../src/skills/adapters/index.js', () => ({
  skillMdToUnified: jest.fn().mockImplementation((skill: { name: string; description: string }) => ({
    name: skill.name,
    description: skill.description,
    systemPrompt: `Consignes du skill ${skill.name}`,
  })),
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

const isolatedHome = createIsolatedHome('chasse-skill-perime-home-');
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

type Msg = { role: string; content: unknown };
const isSkillMessage = (m: Msg): boolean =>
  m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Skill:');

describe('applySkillMatching — prompt de skill périmé', () => {
  let agent: CodeBuddyAgent | undefined;
  const sentToModel: Msg[][] = [];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentModel.mockReset().mockReturnValue('grok-2-fast');
    process.env = { ...originalEnv };
    process.env.HOME = isolatedHome.path;
    process.env.USERPROFILE = isolatedHome.path;
    delete process.env.YOLO_MODE;
    delete process.env.MAX_COST;
    delete process.env.MORPH_API_KEY;
    delete process.env.CODEBUDDY_MAX_CONTEXT;
    mockChat.mockResolvedValue({
      choices: [{ message: { content: 'OK', tool_calls: null } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    sentToModel.length = 0;
    // runTurnLoop appelle client.chatStream() sur les deux chemins : on fige une
    // copie de ce que le modèle reçoit à chaque appel.
    mockChatStream.mockImplementation(async function* (messages: Msg[]) {
      sentToModel.push(messages.map((m) => ({ role: m.role, content: m.content })));
      yield { choices: [{ delta: { content: 'OK' } }] };
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    resetLocalRuntimeContextProbeCache();
    resetRuntimeModelContextCache();
    if (agent) {
      try { agent.dispose(); } catch { /* ignore */ }
      agent = undefined;
    }
  });

  it('retire le message [Skill: …] quand plus aucun skill ne correspond au tour suivant', async () => {
    (findSkill as ReturnType<typeof jest.fn>)
      .mockReturnValueOnce({
        confidence: 0.8,
        reason: 'matched git',
        skill: { name: 'git-workflow', description: 'Git helper' },
      })
      .mockReturnValueOnce(null);

    agent = new CodeBuddyAgent('test-api-key');
    await agent.systemPromptReady;

    // Tour 1 : le skill correspond, son prompt est injecté (comportement voulu).
    await agent.processUserMessage('Create a PR');
    const afterTurn1 = ((agent as any).messages as Msg[]).filter(isSkillMessage);
    expect(afterTurn1.map((m) => String(m.content).split('\n')[0])).toEqual(['[Skill: git-workflow]']);

    expect(sentToModel.length, 'appel au modèle au tour 1').toBeGreaterThan(0);
    expect(sentToModel[0]!.some(isSkillMessage), 'skill envoyé au modèle au tour 1').toBe(true);

    // Tour 2 : aucun skill ne correspond.
    sentToModel.length = 0;
    await agent.processUserMessage('Hello');
    expect(findSkill).toHaveBeenLastCalledWith('Hello');

    // Ce que le modèle a reçu au tour 2 ne doit plus porter les consignes du skill.
    expect(sentToModel.length, 'appel au modèle au tour 2').toBeGreaterThan(0);
    const sentTurn2 = sentToModel[0]!;
    const sentSkill = sentTurn2.filter(isSkillMessage).map((m) => String(m.content).split('\n')[0]);
    expect(sentSkill, 'prompt de skill envoyé au modèle au tour 2').toEqual([]);

    // Et l'état de l'agent non plus.
    const afterTurn2 = ((agent as any).messages as Msg[]).filter(isSkillMessage).map((m) => String(m.content).split('\n')[0]);
    expect(afterTurn2, 'prompt de skill resté dans agent.messages après le tour 2').toEqual([]);
  });
});
