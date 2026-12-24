/**
 * Comprehensive Unit Tests for Agent Core Modules
 *
 * This test file covers the core agent functionality:
 * 1. Agent Lifecycle - initialization, configuration, disposal
 * 2. Tool Execution - executing tools, parallel execution, error handling
 * 3. Response Handling - streaming, accumulation, message processing
 * 4. Error Handling - graceful degradation, error recovery
 *
 * Uses Jest with proper mocks for all external dependencies.
 */

// =============================================================================
// MOCKS - Must be defined before imports (Jest hoists jest.mock() calls)
// =============================================================================

import { mockContextConfig } from '../helpers/context-manager-config.js';
import { vi } from 'vitest';
import path from 'path';

// Hoist mock variables so they are available inside vi.mock() factories
const {
  mockChatResponse,
  mockChatStreamResponse,
  mockViewFile,
  mockCreateFile,
  mockStrReplace,
  mockBashExecute,
  mockSearchTool,
  mockWebSearch,
  mockFetchPage,
  mockCheckpointBeforeCreate,
  mockCheckpointBeforeEdit,
  mockCalculateCost,
  mockRecordUsage,
  mockIsYOLOEnabled,
  mockPrepareMessages,
  mockShouldWarn,
  mockExecuteHooks,
} = vi.hoisted(() => ({
  mockChatResponse: vi.fn().mockResolvedValue({
    choices: [{ message: { content: "Test response", tool_calls: null } }],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  }),
  mockChatStreamResponse: vi.fn().mockImplementation(async function* () {
    yield { choices: [{ delta: { content: "Hello " } }] };
    yield { choices: [{ delta: { content: "World" } }] };
    yield { choices: [{ delta: {}, finish_reason: "stop" }] };
  }),
  mockViewFile: vi.fn().mockResolvedValue({ success: true, output: "file content" }),
  mockCreateFile: vi.fn().mockResolvedValue({ success: true, output: "File created" }),
  mockStrReplace: vi.fn().mockResolvedValue({ success: true, output: "Text replaced" }),
  mockBashExecute: vi.fn().mockResolvedValue({ success: true, output: "command output" }),
  mockSearchTool: vi.fn().mockResolvedValue({ success: true, output: "search results" }),
  mockWebSearch: vi.fn().mockResolvedValue({ success: true, output: "web results" }),
  mockFetchPage: vi.fn().mockResolvedValue({ success: true, output: "page content" }),
  mockCheckpointBeforeCreate: vi.fn(),
  mockCheckpointBeforeEdit: vi.fn(),
  mockCalculateCost: vi.fn().mockReturnValue(0.001),
  mockRecordUsage: vi.fn(),
  mockIsYOLOEnabled: vi.fn().mockReturnValue(false),
  mockPrepareMessages: vi.fn().mockImplementation((messages: any) => messages),
  mockShouldWarn: vi.fn().mockReturnValue({ warn: false }),
  // Real HooksManager.executeHooks returns Promise<HookResult[]>; the source
  // iterates the 'before-tool-call' result with for..of (tool-handler.ts:459),
  // so the mock must resolve to an array, not undefined.
  mockExecuteHooks: vi.fn().mockResolvedValue([]),
}));

function makeDefaultChatResponse() {
  return {
    choices: [{ message: { content: "Test response", tool_calls: null } }],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  };
}

function mockStreamOnce(content: string): void {
  mockChatStreamResponse.mockImplementationOnce(async function* () {
    yield { choices: [{ delta: { content } }] };
    yield { choices: [{ delta: {}, finish_reason: "stop" }] };
  });
}

function resetAgentCoreMocks(): void {
  mockChatResponse.mockReset();
  mockChatResponse.mockResolvedValue(makeDefaultChatResponse());

  mockChatStreamResponse.mockReset();
  mockChatStreamResponse.mockImplementation(async function* () {
    yield { choices: [{ delta: { content: "Hello " } }] };
    yield { choices: [{ delta: { content: "World" } }] };
    yield { choices: [{ delta: {}, finish_reason: "stop" }] };
  });

  mockViewFile.mockReset();
  mockViewFile.mockResolvedValue({ success: true, output: "file content" });
  mockCreateFile.mockReset();
  mockCreateFile.mockResolvedValue({ success: true, output: "File created" });
  mockStrReplace.mockReset();
  mockStrReplace.mockResolvedValue({ success: true, output: "Text replaced" });
  mockBashExecute.mockReset();
  mockBashExecute.mockResolvedValue({ success: true, output: "command output" });
  mockSearchTool.mockReset();
  mockSearchTool.mockResolvedValue({ success: true, output: "search results" });
  mockWebSearch.mockReset();
  mockWebSearch.mockResolvedValue({ success: true, output: "web results" });
  mockFetchPage.mockReset();
  mockFetchPage.mockResolvedValue({ success: true, output: "page content" });
  mockCheckpointBeforeCreate.mockReset();
  mockCheckpointBeforeEdit.mockReset();
  mockCalculateCost.mockReset();
  mockCalculateCost.mockReturnValue(0.001);
  mockRecordUsage.mockReset();
  mockIsYOLOEnabled.mockReset();
  mockIsYOLOEnabled.mockReturnValue(false);
  mockPrepareMessages.mockReset();
  mockPrepareMessages.mockImplementation((messages: unknown) => messages);
  mockShouldWarn.mockReset();
  mockShouldWarn.mockReturnValue({ warn: false });
  mockExecuteHooks.mockReset();
  mockExecuteHooks.mockResolvedValue([]);
}

jest.mock("../../src/agent/planner/progress-default-sink.js", () => ({
  getProgressTracker: jest.fn().mockReturnValue({
    start: jest.fn(),
    update: jest.fn(),
  }),
  wireDefaultProgressSink: jest.fn(),
  _resetForTests: jest.fn(),
}));

jest.mock("../../src/agent/middleware/index.js", () => ({
  MiddlewarePipeline: jest.fn().mockImplementation(() => ({
    use: jest.fn().mockReturnThis(),
    runBeforeTurn: jest.fn().mockResolvedValue({ action: "continue" }),
    runAfterTurn: jest.fn().mockResolvedValue({ action: "continue" }),
    getMiddlewareNames: jest.fn().mockReturnValue([]),
  })),
  WorkflowGuardMiddleware: jest.fn().mockImplementation(function WorkflowGuardMiddleware() {
    return {};
  }),
}));

jest.mock("../../src/agent/middleware/turn-limit.js", () => ({
  TurnLimitMiddleware: jest.fn().mockImplementation(function TurnLimitMiddleware() {
    return {};
  }),
}));

jest.mock("../../src/agent/middleware/cost-limit.js", () => ({
  CostLimitMiddleware: jest.fn().mockImplementation(function CostLimitMiddleware() {
    return {};
  }),
}));

jest.mock("../../src/agent/middleware/context-warning.js", () => ({
  ContextWarningMiddleware: jest.fn().mockImplementation(function ContextWarningMiddleware() {
    return {};
  }),
}));

jest.mock("../../src/agent/middleware/reasoning-middleware.js", () => ({
  createReasoningMiddleware: jest.fn().mockReturnValue({}),
}));

jest.mock("../../src/agent/middleware/auto-repair-middleware.js", () => ({
  createAutoRepairMiddleware: jest.fn().mockReturnValue({}),
}));

jest.mock("../../src/agent/middleware/quality-gate-middleware.js", () => ({
  createQualityGateMiddleware: jest.fn().mockReturnValue({}),
}));

jest.mock("../../src/agent/multi-agent/agent-tools.js", () => ({
  setContextEngineProvider: jest.fn(),
  waitForSingleAgent: jest.fn().mockResolvedValue(null),
}));

jest.mock("../../src/context/workspace-context.js", () => ({
  getWorkspaceContext: jest.fn().mockResolvedValue(""),
}));

jest.mock("../../src/input/context-mentions.js", () => ({
  processMentions: jest.fn().mockResolvedValue({
    cleanedMessage: "",
    contextBlocks: [],
  }),
}));

jest.mock("../../src/personas/persona-manager.js", () => ({
  getPersonaManager: jest.fn().mockReturnValue({
    autoSelectPersona: jest.fn(),
  }),
}));

jest.mock("../../src/memory/knowledge-graph.js", () => ({
  getKnowledgeGraph: jest.fn().mockReturnValue({
    load: jest.fn().mockResolvedValue(undefined),
    extractFromMessageDeduped: jest.fn(),
  }),
  isTrivialMessage: jest.fn().mockReturnValue(true),
}));

// Mock codebuddy client

import { CodeBuddyAgent } from "../../src/agent/codebuddy-agent";
import type { ChatEntry, StreamingChunk } from "../../src/agent/types";
import { ConfirmationService } from "../../src/utils/confirmation-service.js";
import { getSessionStore } from '../../src/persistence/session-store.js';

jest.mock("../../src/codebuddy/client.js", () => ({
  CodeBuddyClient: jest.fn().mockImplementation(function() { return {
    chat: mockChatResponse,
    chatStream: mockChatStreamResponse,
    getCurrentModel: jest.fn().mockReturnValue("grok-code-fast-1"),
    setModel: jest.fn(),
    probeToolSupport: jest.fn().mockResolvedValue(true),
  }; }),
}));

// Mock codebuddy tools
jest.mock("../../src/codebuddy/tools.js", () => ({
  getAllCodeBuddyTools: jest.fn().mockResolvedValue([
    { type: "function", function: { name: "view_file", description: "View file", parameters: {} } },
    { type: "function", function: { name: "bash", description: "Execute bash", parameters: {} } },
    { type: "function", function: { name: "search", description: "Search files", parameters: {} } },
  ]),
  getRelevantTools: jest.fn().mockResolvedValue({
    selectedTools: [
      { type: "function", function: { name: "view_file", description: "View file", parameters: {} } },
    ],
    classification: { categories: ["file_operations"], confidence: 0.9 },
    reducedTokens: 500,
    originalTokens: 2000,
  }),
  getMCPManager: jest.fn().mockReturnValue({
    getClients: jest.fn().mockReturnValue([]),
    getTools: jest.fn().mockReturnValue([]),
    callTool: jest.fn().mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: "MCP result" }],
    }),
  }),
  initializeMCPServers: jest.fn().mockResolvedValue(undefined),
  classifyQuery: jest.fn().mockReturnValue({ categories: ["general"], confidence: 0.8 }),
  getToolSelector: jest.fn().mockReturnValue({
    classifyQuery: jest.fn().mockReturnValue({ categories: ["general"] }),
    selectTools: jest.fn().mockReturnValue({ tools: [], savedTokens: 0 }),
    getMetrics: jest.fn().mockReturnValue({
      totalSelections: 100,
      successfulSelections: 95,
      missedTools: 5,
      missedToolNames: new Map(),
      successRate: 0.95,
      lastUpdated: new Date(),
    }),
    getMostMissedTools: jest.fn().mockReturnValue([]),
    resetMetrics: jest.fn(),
    getCacheStats: jest.fn().mockReturnValue({
      classificationCache: { size: 50 },
      selectionCache: { size: 10 },
    }),
    clearAllCaches: jest.fn(),
  }),
}));

// Mock tool selector
jest.mock("../../src/tools/tool-selector.js", () => ({
  recordToolRequest: jest.fn(),
  formatToolSelectionMetrics: jest.fn().mockReturnValue("Tool Selection Metrics: OK"),
}));

// Mock MCP config
jest.mock("../../src/mcp/config.js", () => ({
  loadMCPConfig: jest.fn().mockReturnValue({ servers: [] }),
}));

// Mock tools - configurable for testing different scenarios
jest.mock("../../src/tools/index.js", () => ({
  TextEditorTool: jest.fn().mockImplementation(function() { return {
    view: mockViewFile,
    create: mockCreateFile,
    strReplace: mockStrReplace,
  }; }),
  MorphEditorTool: jest.fn().mockImplementation(function() { return {
    editFile: jest.fn().mockResolvedValue({ success: true, output: "Morph edit done" }),
  }; }),
  BashTool: jest.fn().mockImplementation(function() { return {
    execute: mockBashExecute,
    getCurrentDirectory: jest.fn().mockReturnValue("/home/test"),
    setSelfHealing: jest.fn(),
    isSelfHealingEnabled: jest.fn().mockReturnValue(true),
  }; }),
  TodoTool: jest.fn().mockImplementation(function() { return {
    createTodoList: jest.fn().mockResolvedValue({ success: true, output: "Todo created" }),
    updateTodoList: jest.fn().mockResolvedValue({ success: true, output: "Todo updated" }),
  }; }),
  SearchTool: jest.fn().mockImplementation(function() { return {
    setCurrentDirectory: jest.fn(),
    clearCaches: jest.fn(),
    search: mockSearchTool,
    findSymbols: jest.fn().mockResolvedValue({ success: true, output: "symbols" }),
    findReferences: jest.fn().mockResolvedValue({ success: true, output: "references" }),
    findDefinition: jest.fn().mockResolvedValue({ success: true, output: "definition" }),
    searchMultiple: jest.fn().mockResolvedValue({ success: true, output: "multi results" }),
  }; }),
  WeatherTool: jest.fn().mockImplementation(function() { return { getWeather: jest.fn().mockResolvedValue({ success: true, output: 'weather report' }) }; }),
  WebSearchTool: jest.fn().mockImplementation(function() { return {
    search: mockWebSearch,
    fetchPage: mockFetchPage,
  }; }),
  ImageTool: jest.fn().mockImplementation(function() { return {
    processImage: jest.fn().mockResolvedValue({ success: true, output: "Image processed" }),
    isImage: jest.fn().mockImplementation((path: string) => /\.(png|jpg|jpeg|gif|webp)$/i.test(path)),
  }; }),
}));

// Mock token counter
jest.mock("../../src/utils/token-counter.js", () => ({
  createTokenCounter: jest.fn().mockReturnValue({
    countTokens: jest.fn().mockReturnValue(100),
    countMessageTokens: jest.fn().mockReturnValue(50),
    estimateStreamingTokens: jest.fn().mockReturnValue(25),
    dispose: jest.fn(),
  }),
  TokenCounter: jest.fn(),
}));

// Mock custom instructions
jest.mock("../../src/utils/custom-instructions.js", () => ({
  loadCustomInstructions: jest.fn().mockReturnValue(null),
}));

// Mock checkpoint manager
jest.mock("../../src/checkpoints/checkpoint-manager.js", () => ({
  getCheckpointManager: jest.fn().mockReturnValue({
    checkpointBeforeCreate: mockCheckpointBeforeCreate,
    checkpointBeforeEdit: mockCheckpointBeforeEdit,
    createCheckpoint: jest.fn(),
    rewindToLast: jest.fn().mockReturnValue({
      success: true,
      checkpoint: { description: "test checkpoint" },
      restored: ["file1.ts", "file2.ts"],
      errors: [],
    }),
    formatCheckpointList: jest.fn().mockReturnValue("Checkpoints:\n1. test checkpoint"),
    listCheckpoints: jest.fn().mockReturnValue([]),
  }),
  CheckpointManager: jest.fn(),
}));

// Mock session store
jest.mock("../../src/persistence/session-store.js", () => ({
  getSessionStore: jest.fn().mockReturnValue({
    detachCurrentSession: jest.fn(),
    updateCurrentSession: jest.fn(),
    getCurrentSessionId: jest.fn().mockReturnValue("session-123"),
    loadSession: jest.fn().mockReturnValue(null),
    saveSession: jest.fn(),
    formatSessionList: jest.fn().mockReturnValue("Sessions:\n1. session-123"),
    exportSessionToFile: jest.fn().mockReturnValue("/tmp/session.json"),
  }),
  SessionStore: jest.fn(),
}));

// Mock agent mode
jest.mock("../../src/agent/agent-mode.js", () => ({
  getAgentModeManager: jest.fn().mockReturnValue({
    getMode: jest.fn().mockReturnValue("code"),
    setMode: jest.fn(),
    isToolAllowed: jest.fn().mockReturnValue(true),
    formatModeStatus: jest.fn().mockReturnValue("Mode: code"),
  }),
  AgentModeManager: jest.fn(),
}));

// Mock sandbox
jest.mock("../../src/security/sandbox.js", () => ({
  getSandboxManager: jest.fn().mockReturnValue({
    validateCommand: jest.fn().mockReturnValue({ valid: true }),
    formatStatus: jest.fn().mockReturnValue("Sandbox: active"),
  }),
  SandboxManager: jest.fn(),
}));

// Mock MCP client
jest.mock("../../src/mcp/mcp-client.js", () => ({
  getMCPClient: jest.fn().mockReturnValue({
    connectAll: jest.fn().mockResolvedValue(undefined),
    formatStatus: jest.fn().mockReturnValue("MCP: disconnected"),
    getAllTools: jest.fn().mockResolvedValue(new Map()),
    isConnected: jest.fn().mockReturnValue(false),
  }),
  MCPClient: jest.fn(),
}));

// Mock settings manager
jest.mock("../../src/utils/settings-manager.js", () => ({
  getSettingsManager: jest.fn().mockReturnValue({
    getCurrentModel: jest.fn().mockReturnValue("grok-code-fast-1"),
    setCurrentModel: jest.fn(),
    getSettings: jest.fn().mockReturnValue({}),
  }),
}));

// Mock prompts
jest.mock("../../src/prompts/index.js", () => ({
  getSystemPromptForMode: jest.fn().mockReturnValue("You are a helpful assistant."),
  getChatOnlySystemPrompt: jest.fn().mockReturnValue("You are a chat assistant."),
  getPromptManager: jest.fn().mockReturnValue({
    buildSystemPrompt: jest.fn().mockResolvedValue("System prompt"),
    loadPrompt: jest.fn().mockResolvedValue("Prompt content"),
  }),
  autoSelectPromptId: jest.fn().mockReturnValue("default"),
}));

jest.mock("../../src/services/prompt-builder.js", () => ({
  PromptBuilder: jest.fn().mockImplementation(function PromptBuilder() {
    return {
      buildSystemPrompt: jest.fn().mockResolvedValue("System prompt"),
      buildForQuery: jest.fn().mockResolvedValue(null),
      updateConfig: jest.fn(),
    };
  }),
}));

jest.mock("../../src/memory/persistent-memory.js", () => ({
  initializeMemory: jest.fn().mockResolvedValue(undefined),
  getMemoryManager: jest.fn().mockReturnValue({
    getRelevantMemories: jest.fn().mockResolvedValue([]),
    addMemory: jest.fn().mockResolvedValue(undefined),
  }),
}));

jest.mock("../../src/agent/repo-profiler.js", () => ({
  getRepoProfiler: jest.fn().mockReturnValue({
    getProfile: jest.fn().mockResolvedValue({}),
  }),
}));

jest.mock("../../src/agent/execution/tool-selection-strategy.js", () => ({
  getToolSelectionStrategy: jest.fn().mockImplementation(() => ({
    selectToolsForQuery: jest.fn().mockResolvedValue({ tools: [] }),
    cacheTools: jest.fn(),
    clearCache: jest.fn(),
    clearAllCaches: jest.fn(),
    shouldUseSearchFor: jest.fn().mockReturnValue(false),
    setActiveSkill: jest.fn(),
    updateConfig: jest.fn(),
    getLastSelection: jest.fn().mockReturnValue(null),
    formatLastSelectionStats: jest.fn().mockReturnValue("No selection"),
    classifyQuery: jest.fn().mockReturnValue({ categories: ["general"], confidence: 0.8 }),
    getSelectionMetrics: jest.fn().mockReturnValue({}),
    formatSelectionMetrics: jest.fn().mockReturnValue("Tool Selection Metrics: OK"),
    getMostMissedTools: jest.fn().mockReturnValue([]),
    resetMetrics: jest.fn(),
    getCacheStats: jest.fn().mockReturnValue({ classificationCache: { size: 0 }, selectionCache: { size: 0 } }),
  })),
}));

jest.mock("../../src/concurrency/lane-queue.js", () => ({
  getLaneQueue: jest.fn().mockReturnValue({
    enqueue: jest.fn((_laneId: string, task: () => unknown) => task()),
  }),
}));

jest.mock("../../src/skills/index.js", () => ({
  findSkill: jest.fn().mockReturnValue(null),
  findStarterPack: jest.fn().mockReturnValue(null),
  initializeSkills: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../src/skills/adapters/index.js", () => ({
  skillMdToUnified: jest.fn(),
}));

jest.mock("../../src/analytics/cost-predictor.js", () => ({
  CostPredictor: jest.fn().mockImplementation(function CostPredictor() {
    return {
      predict: jest.fn().mockReturnValue({
        model: "grok-code-fast-1",
        estimatedCost: 0,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
        confidence: 1,
      }),
    };
  }),
}));

jest.mock("../../src/analytics/budget-alerts.js", () => ({
  BudgetAlertManager: jest.fn().mockImplementation(function BudgetAlertManager() {
    return {
      on: jest.fn(),
      off: jest.fn(),
      check: jest.fn(),
    };
  }),
}));

// Mock cost tracker
jest.mock("../../src/utils/cost-tracker.js", () => ({
  getCostTracker: jest.fn().mockReturnValue({
    calculateCost: mockCalculateCost,
    recordUsage: mockRecordUsage,
    getTotalCost: jest.fn().mockReturnValue(0.05),
    formatCostSummary: jest.fn().mockReturnValue("Total: $0.05"),
    getReport: jest.fn().mockReturnValue({ recentUsage: [], totalCost: 0, totalTokens: 0 }),
  }),
  CostTracker: jest.fn(),
}));

// Mock autonomy manager
jest.mock("../../src/utils/autonomy-manager.js", () => ({
  getAutonomyManager: jest.fn(function() { return {
    isYOLOEnabled: mockIsYOLOEnabled,
    enableYOLO: jest.fn(),
    disableYOLO: jest.fn(),
  }; }),
}));

// Mock context manager
jest.mock("../../src/context/context-manager-v2.js", () => ({
  ContextCompactionError: class ContextCompactionError extends Error {},
  createContextManager: jest.fn().mockImplementation((model: string, maxTokens?: number, _cwd?: string, baseURL?: string) => {
    return {
      getStats: jest.fn().mockReturnValue({
        totalTokens: 1000,
        maxTokens: 100000,
        usagePercent: 1,
        isNearLimit: false,
        isCritical: false,
        messageCount: 5,
        summarizedSessions: 0,
      }),
      addMessage: jest.fn(),
      getMessages: jest.fn().mockReturnValue([]),
      dispose: jest.fn(),
      ...mockContextConfig(model, maxTokens, baseURL),
      prepareMessages: mockPrepareMessages,
      shouldWarn: mockShouldWarn,
    };
  }),
  ContextManagerV2: jest.fn(),
}));

// Mock sanitize
jest.mock("../../src/utils/sanitize.js", () => ({
  sanitizeLLMOutput: jest.fn().mockImplementation((text) => text),
  sanitizeToolResult: jest.fn().mockImplementation((text) => text),
  extractCommentaryToolCalls: jest.fn().mockReturnValue({
    toolCalls: [],
    remainingContent: "",
  }),
}));

// Mock errors
jest.mock("../../src/types/errors.js", () => ({
  getErrorMessage: jest.fn().mockImplementation((err) => err?.message || String(err)),
}));

jest.mock("../../src/errors/index.js", () => ({
  getErrorMessage: jest.fn().mockImplementation((err) => err?.message || String(err)),
}));

// Mock logger
jest.mock("../../src/utils/logger.js", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

// Mock prompt cache
jest.mock("../../src/optimization/prompt-cache.js", () => ({
  getPromptCacheManager: jest.fn().mockReturnValue({
    cacheSystemPrompt: jest.fn(),
    cacheTools: jest.fn(),
    getStats: jest.fn().mockReturnValue({
      hits: 10,
      misses: 2,
      hitRate: 0.83,
    }),
    formatStats: jest.fn().mockReturnValue("Cache: 83% hit rate"),
  }),
  PromptCacheManager: jest.fn(),
}));

// Mock hooks manager
jest.mock("../../src/hooks/lifecycle-hooks.js", () => ({
  getHooksManager: jest.fn().mockReturnValue({
    executeHooks: mockExecuteHooks,
    formatStatus: jest.fn().mockReturnValue("Hooks: 0 registered"),
  }),
  HooksManager: jest.fn(),
}));

jest.mock("../../src/hooks/user-hooks.js", () => ({
  getUserHooksManager: jest.fn().mockReturnValue({
    executeHooks: mockExecuteHooks,
  }),
}));

// Mock model router
jest.mock("../../src/optimization/model-routing.js", () => ({
  getModelRouter: jest.fn().mockReturnValue({
    route: jest.fn().mockReturnValue({
      recommendedModel: "grok-code-fast-1",
      reason: "Simple query",
      estimatedCost: 0.001,
    }),
    recordUsage: jest.fn(),
    getTotalCost: jest.fn().mockReturnValue(0.05),
    getEstimatedSavings: jest.fn().mockReturnValue({ saved: 0.02, percentage: 28.5 }),
    getUsageStats: jest.fn().mockReturnValue(new Map()),
  }),
  ModelRouter: jest.fn(),
}));

// =============================================================================
// IMPORTS - After all mocks are set up
// =============================================================================

// =============================================================================
// TEST SUITES
// =============================================================================

describe("Agent Core Module Tests", () => {
  let agent: CodeBuddyAgent;
  const originalEnv = process.env;

  beforeEach(() => {
    resetAgentCoreMocks();
    process.env = { ...originalEnv };
    delete process.env.YOLO_MODE;
    delete process.env.MAX_COST;
    delete process.env.MORPH_API_KEY;
    delete process.env.CODEBUDDY_MAX_CONTEXT;
  });

  afterEach(async () => {
    process.env = originalEnv;
    if (agent) {
      agent.dispose();
    }
    await new Promise((resolve) => setImmediate(resolve));
  });

  // ===========================================================================
  // AGENT LIFECYCLE TESTS
  // ===========================================================================
  describe("Agent Lifecycle", () => {
    describe("Initialization", () => {
      it("should create agent with minimal configuration", () => {
        agent = new CodeBuddyAgent("test-api-key");
        expect(agent).toBeInstanceOf(CodeBuddyAgent);
      });

      it("should create agent with full configuration", () => {
        agent = new CodeBuddyAgent(
          "test-api-key",
          "https://custom.api.com",
          "grok-2-vision",
          100,
          true,
          "minimal"
        );
        expect(agent).toBeInstanceOf(CodeBuddyAgent);
      });

      it("should initialize with default max tool rounds of 50", () => {
        agent = new CodeBuddyAgent("test-api-key");
        expect((agent as any).maxToolRounds).toBe(50);
      });

      it("should initialize with default session cost limit of $10", () => {
        agent = new CodeBuddyAgent("test-api-key");
        expect((agent as any).sessionCostLimit).toBe(10);
      });

      it("should enable RAG tool selection by default", () => {
        agent = new CodeBuddyAgent("test-api-key");
        expect((agent as any).useRAGToolSelection).toBe(true);
      });

      it("should initialize empty chat history", () => {
        agent = new CodeBuddyAgent("test-api-key");
        expect(agent.getChatHistory()).toEqual([]);
      });

      it("should initialize empty messages array", () => {
        agent = new CodeBuddyAgent("test-api-key");
        // Messages array starts empty - system message added when processing begins
        expect((agent as any).messages.length).toBe(0);
      });
    });

    describe("Configuration Updates", () => {
      beforeEach(() => {
        agent = new CodeBuddyAgent("test-api-key");
      });

      it("should update max tool rounds", () => {
        (agent as any).maxToolRounds = 200;
        expect((agent as any).maxToolRounds).toBe(200);
      });

      it("should update session cost limit", () => {
        agent.setSessionCostLimit(50);
        expect(agent.getSessionCostLimit()).toBe(50);
      });

      it("should toggle RAG tool selection", () => {
        expect(agent.isRAGToolSelectionEnabled()).toBe(true);
        agent.setRAGToolSelection(false);
        expect(agent.isRAGToolSelectionEnabled()).toBe(false);
        agent.setRAGToolSelection(true);
        expect(agent.isRAGToolSelectionEnabled()).toBe(true);
      });

      it("should toggle parallel tool execution", () => {
        expect(agent.isParallelToolExecutionEnabled()).toBe(true);
        agent.setParallelToolExecution(false);
        expect(agent.isParallelToolExecutionEnabled()).toBe(false);
      });

      it("should toggle YOLO mode", () => {
        expect(agent.isYoloModeEnabled()).toBe(false);
        agent.setYoloMode(true);
        expect(agent.isYoloModeEnabled()).toBe(true);
        expect((agent as any).maxToolRounds).toBe(400);
        agent.setYoloMode(false);
        expect(agent.isYoloModeEnabled()).toBe(false);
        expect((agent as any).maxToolRounds).toBe(50);
      });
    });

    describe("Environment Variable Handling", () => {
      it("should respect MAX_COST environment variable", () => {
        process.env.MAX_COST = "25";
        agent = new CodeBuddyAgent("test-api-key");
        expect((agent as any).sessionCostLimit).toBe(25);
      });

      it("should not enable YOLO mode with env var alone", () => {
        process.env.YOLO_MODE = "true";
        agent = new CodeBuddyAgent("test-api-key");
        expect((agent as any).yoloMode).toBe(false);
      });

      it("should enable YOLO mode when autonomy manager returns true", () => {
        mockIsYOLOEnabled.mockReturnValue(true);
        agent = new CodeBuddyAgent("test-api-key");
        expect((agent as any).yoloMode).toBe(true);
      });
    });

    describe("Disposal", () => {
      it("should clean up resources on dispose", () => {
        agent = new CodeBuddyAgent("test-api-key");
        expect(() => agent.dispose()).not.toThrow();
      });

      it("should be safe to call dispose multiple times", () => {
        agent = new CodeBuddyAgent("test-api-key");
        agent.dispose();
        expect(() => agent.dispose()).not.toThrow();
      });

      it("should clear chat history on dispose", () => {
        agent = new CodeBuddyAgent("test-api-key");
        (agent as any).chatHistory = [
          { type: "user", content: "test", timestamp: new Date() },
        ];
        agent.dispose();
        expect((agent as any).chatHistory.length).toBe(0);
      });

      it("should clear messages on dispose", () => {
        agent = new CodeBuddyAgent("test-api-key");
        (agent as any).messages = [
          { role: "system", content: "prompt" },
          { role: "user", content: "test" },
        ];
        agent.dispose();
        expect((agent as any).messages.length).toBe(0);
      });

      it("should abort ongoing operations on dispose", () => {
        agent = new CodeBuddyAgent("test-api-key");
        const controller = new AbortController();
        (agent as any).abortController = controller;
        agent.dispose();
        expect(controller.signal.aborted).toBe(true);
      });
    });

    describe("Abort Control", () => {
      beforeEach(() => {
        agent = new CodeBuddyAgent("test-api-key");
      });

      it("should handle abort when no active request", () => {
        expect(() => agent.abortCurrentOperation()).not.toThrow();
      });

      it("should abort active request", () => {
        const controller = new AbortController();
        (agent as any).abortController = controller;
        expect(controller.signal.aborted).toBe(false);
        agent.abortCurrentOperation();
        expect(controller.signal.aborted).toBe(true);
      });
    });
  });

  // ===========================================================================
  // INTEGRATION TESTS
  // ===========================================================================
  describe("Integration Tests", () => {
    beforeEach(() => {
      agent = new CodeBuddyAgent("test-api-key");
    });

    it("should handle complete conversation flow", async () => {
      // Initial message
      const entries1 = await agent.processUserMessage("Hello");
      expect(entries1.length).toBeGreaterThan(0);

      // Follow-up message
      mockStreamOnce("Follow-up response");
      const entries2 = await agent.processUserMessage("Follow-up");
      expect(entries2.length).toBeGreaterThan(0);

      // Check history
      const history = agent.getChatHistory();
      expect(history.length).toBeGreaterThanOrEqual(4);
    }, 60_000);

    it("should maintain state across multiple operations", async () => {
      // Process a message
      await agent.processUserMessage("Hello");

      // Change some settings
      agent.setRAGToolSelection(false);
      agent.setParallelToolExecution(false);

      // Process another message
      const entries = await agent.processUserMessage("Hello again");
      expect(entries.length).toBeGreaterThan(0);

      // Verify settings persisted
      expect(agent.isRAGToolSelectionEnabled()).toBe(false);
      expect(agent.isParallelToolExecutionEnabled()).toBe(false);
    }, 60_000);

    it("should clear chat and reset for new conversation", async () => {
      // Have a conversation
      await agent.processUserMessage("Hello");
      await agent.processUserMessage("How are you?");
      expect(agent.getChatHistory().length).toBeGreaterThan(0);

      // Clear chat
      agent.clearChat();
      await new Promise((resolve) => setImmediate(resolve));
      expect(getSessionStore().detachCurrentSession).toHaveBeenCalledOnce();
      expect(agent.getChatHistory().length).toBe(0);

      // Start new conversation
      mockStreamOnce("New conversation");
      const entries = await agent.processUserMessage("New topic");
      expect(entries.length).toBeGreaterThan(0);
    }, 60_000);
  });

  // ===========================================================================
  // TOOL EXECUTION TESTS
  // ===========================================================================
  describe("Tool Execution", () => {
    beforeEach(() => {
      ConfirmationService.getInstance().setSessionFlag("allOperations", true);
      agent = new CodeBuddyAgent("test-api-key");
      (agent as any).toolHandler.setConfirmationCallback(async () => true);
    });

    afterEach(() => {
      ConfirmationService.getInstance().setSessionFlag("allOperations", false);
    });

    describe("Basic Tool Execution", () => {
      it("should execute view_file tool successfully", async () => {
        const result = await (agent as any).executeTool({
          id: "call_1",
          type: "function",
          function: {
            name: "view_file",
            arguments: JSON.stringify({ path: "/test/file.ts" }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockViewFile).toHaveBeenCalledWith("/test/file.ts", undefined);
      });

      it("should execute view_file with line range", async () => {
        const result = await (agent as any).executeTool({
          id: "call_2",
          type: "function",
          function: {
            name: "view_file",
            arguments: JSON.stringify({
              path: "/test/file.ts",
              start_line: 10,
              end_line: 20,
            }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockViewFile).toHaveBeenCalledWith("/test/file.ts", [10, 20]);
      });

      it("should execute create_file with checkpoint", async () => {
        const filePath = path.join(process.cwd(), "test-new.ts");
        const result = await (agent as any).executeTool({
          id: "call_3",
          type: "function",
          function: {
            name: "create_file",
            arguments: JSON.stringify({
              path: filePath,
              content: "const x = 1;",
            }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockCheckpointBeforeCreate).toHaveBeenCalledWith(filePath);
        expect(mockCreateFile).toHaveBeenCalledWith(filePath, "const x = 1;");
      });

      it("should execute str_replace_editor with checkpoint", async () => {
        const filePath = path.join(process.cwd(), "test-file.ts");
        const result = await (agent as any).executeTool({
          id: "call_4",
          type: "function",
          function: {
            name: "str_replace_editor",
            arguments: JSON.stringify({
              path: filePath,
              old_str: "old",
              new_str: "new",
              replace_all: true,
            }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockCheckpointBeforeEdit).toHaveBeenCalledWith(filePath);
        expect(mockStrReplace).toHaveBeenCalledWith(
          filePath,
          "old",
          "new",
          true
        );
      });

      it("should execute bash tool with hooks", async () => {
        const result = await (agent as any).executeTool({
          id: "call_5",
          type: "function",
          function: {
            name: "bash",
            arguments: JSON.stringify({ command: "ls -la" }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockBashExecute).toHaveBeenCalledWith(
          expect.stringContaining("ls -la"),
          undefined,
          expect.any(String),
          // 4th arg is the AbortSignal (registry/bash-tools.ts passes it through);
          // undefined when no cancellation signal is supplied.
          undefined,
          // 5th arg carries the MCP shell options; outside MCP it stays undefined.
          undefined
        );
        expect(mockExecuteHooks).toHaveBeenCalledWith("pre-bash", expect.objectContaining({ command: expect.stringContaining("ls -la") }));
        expect(mockExecuteHooks).toHaveBeenCalledWith("post-bash", expect.objectContaining({
          command: expect.stringContaining("ls -la"),
        }));
      });

      it("should execute search tool", async () => {
        const result = await (agent as any).executeTool({
          id: "call_6",
          type: "function",
          function: {
            name: "search",
            arguments: JSON.stringify({ query: "function test" }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockSearchTool).toHaveBeenCalled();
      });

      it("should execute web_search tool", async () => {
        const result = await (agent as any).executeTool({
          id: "call_7",
          type: "function",
          function: {
            name: "web_search",
            arguments: JSON.stringify({ query: "TypeScript tutorial" }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockWebSearch).toHaveBeenCalled();
      });

      it("should execute web_fetch tool", async () => {
        const result = await (agent as any).executeTool({
          id: "call_8",
          type: "function",
          function: {
            name: "web_fetch",
            arguments: JSON.stringify({ url: "https://example.com" }),
          },
        });
        expect(result.success).toBe(true);
        expect(mockFetchPage).toHaveBeenCalledWith("https://example.com");
      });
    });

    describe("Tool Execution Error Handling", () => {
      it("should handle unknown tool gracefully", async () => {
        const result = await (agent as any).executeTool({
          id: "call_unknown",
          type: "function",
          function: {
            name: "unknown_tool",
            arguments: "{}",
          },
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain("Unknown tool");
      });

      it("should handle invalid JSON arguments", async () => {
        const result = await (agent as any).executeTool({
          id: "call_invalid",
          type: "function",
          function: {
            name: "view_file",
            arguments: "invalid json",
          },
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain("Tool execution error");
      });

      it("should handle tool execution failure", async () => {
        mockViewFile.mockResolvedValueOnce({ success: false, error: "File not found" });
        const result = await (agent as any).executeTool({
          id: "call_fail",
          type: "function",
          function: {
            name: "view_file",
            arguments: JSON.stringify({ path: "/nonexistent.ts" }),
          },
        });
        expect(result.success).toBe(false);
        expect(result.error).toBe("File not found");
      });

      it("should handle tool throwing exception", async () => {
        mockViewFile.mockRejectedValueOnce(new Error("Unexpected error"));
        const result = await (agent as any).executeTool({
          id: "call_throw",
          type: "function",
          function: {
            name: "view_file",
            arguments: JSON.stringify({ path: "/test.ts" }),
          },
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain("Unexpected error");
      });

      it("should return error when edit_file used without morph editor", async () => {
        const result = await (agent as any).executeTool({
          id: "call_morph",
          type: "function",
          function: {
            name: "edit_file",
            arguments: JSON.stringify({
              target_file: "/test/file.ts",
              instructions: "Add type",
              code_edit: "const x: number = 1;",
            }),
          },
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain("Morph Fast Apply not available");
      });
    });

    // Parallel Tool Execution tests removed - methods moved to tool-orchestrator.ts
    // MCP Tool Execution tests removed - executeMCPTool moved to tool-handler.ts
  });

  // ===========================================================================
  // RESPONSE HANDLING TESTS
  //
  // NOTE: Obsolete sequential flow tests that were previously skipped (authored
  // against legacy V0.4 sequential processUserMessage flow) have been removed.
  // The new generator-driven runTurnLoop paths are fully covered with fine-grained
  // assertions in tests/agent/execution/agent-executor.test.ts.
  // ===========================================================================
  describe("Response Handling", () => {
    beforeEach(() => {
      agent = new CodeBuddyAgent("test-api-key");
    });

    describe("Non-Streaming Response", () => {
      it("should process user message and add to history", async () => {
        const entries = await agent.processUserMessage("Hello");
        expect(entries.length).toBeGreaterThan(0);
        expect(entries[0].type).toBe("user");
        expect(entries[0].content).toBe("Hello");
      });

      it("should update chat history", async () => {
        await agent.processUserMessage("Hello");
        const history = agent.getChatHistory();
        expect(history.length).toBeGreaterThanOrEqual(2);
      });
    });

    describe("Streaming Response", () => {
      it("should yield content chunks", async () => {
        const chunks: StreamingChunk[] = [];
        for await (const chunk of agent.processUserMessageStream("Hello")) {
          chunks.push(chunk);
        }
        expect(chunks.length).toBeGreaterThan(0);
        const contentChunks = chunks.filter((c) => c.type === "content");
        expect(contentChunks.length).toBeGreaterThan(0);
      });

      it("should yield done chunk at the end", async () => {
        const chunks: StreamingChunk[] = [];
        for await (const chunk of agent.processUserMessageStream("Hello")) {
          chunks.push(chunk);
        }
        const doneChunk = chunks.find((c) => c.type === "done");
        expect(doneChunk).toBeDefined();
      });

      it("should yield token count chunks", async () => {
        const chunks: StreamingChunk[] = [];
        for await (const chunk of agent.processUserMessageStream("Hello")) {
          chunks.push(chunk);
        }
        const tokenChunks = chunks.filter((c) => c.type === "token_count");
        expect(tokenChunks.length).toBeGreaterThan(0);
      });

      it("should handle abort during streaming", async () => {
        const chunks: StreamingChunk[] = [];
        // Set up abort after first chunk
        const streamingAgent = agent;
        const abortTimer = setTimeout(() => streamingAgent.abortCurrentOperation(), 5);

        try {
          for await (const chunk of streamingAgent.processUserMessageStream("Hello")) {
            chunks.push(chunk);
          }
        } finally {
          clearTimeout(abortTimer);
        }
        // Should complete without error
        expect(chunks.find((c) => c.type === "done")).toBeDefined();
      });
    });

    // Message Accumulation tests removed - messageReducer moved to streaming/message-reducer.ts



    describe("Context Management", () => {
      it("should prepare messages through context manager", async () => {
        await agent.processUserMessage("Hello");
        expect(mockPrepareMessages).toHaveBeenCalled();
      });


    });
  });

  // ===========================================================================
  // ERROR HANDLING TESTS
  // ===========================================================================
  describe("Error Handling", () => {
    beforeEach(() => {
      agent = new CodeBuddyAgent("test-api-key");
    });

    describe("API Error Handling", () => {
      it("should handle chat API errors gracefully", async () => {
        mockChatStreamResponse.mockImplementationOnce(async function* () {
          throw new Error("API Error");
        });
        const entries = await agent.processUserMessage("Hello");
        const errorEntry = entries.find((e) => e.content?.includes("error"));
        expect(errorEntry).toBeDefined();
      });

      it("should handle streaming API errors gracefully", async () => {
        mockChatStreamResponse.mockImplementationOnce(async function* () {
          yield { choices: [{ delta: { content: "Start " } }] };
          throw new Error("Stream error");
        });
        const chunks: StreamingChunk[] = [];
        for await (const chunk of agent.processUserMessageStream("Hello")) {
          chunks.push(chunk);
        }
        expect(chunks.find((c) => c.type === "done")).toBeDefined();
      });

      it("should add error response to messages for valid conversation structure", async () => {
        mockChatStreamResponse.mockImplementationOnce(async function* () {
          throw new Error("API Error");
        });
        await agent.processUserMessage("Hello");
        const messages = (agent as any).messages;
        const lastMessage = messages[messages.length - 1];
        expect(lastMessage.role).toBe("assistant");
        expect(lastMessage.content).toContain("error");
      });
    });



    describe("History Management Error Prevention", () => {
      it("should trim history when exceeding max size", () => {
        const largeHistory: ChatEntry[] = [];
        for (let i = 0; i < 1100; i++) {
          largeHistory.push({
            type: "user",
            content: `message ${i}`,
            timestamp: new Date(),
          });
        }
        (agent as any).chatHistory = largeHistory;
        (agent as any).trimHistory();
        expect((agent as any).chatHistory.length).toBe(1000);
      });

      it("should preserve system message when trimming", () => {
        const largeMessages = [{ role: "system", content: "system prompt" }];
        for (let i = 0; i < 1100; i++) {
          largeMessages.push({ role: "user", content: `message ${i}` });
        }
        (agent as any).messages = largeMessages;
        (agent as any).trimHistory();
        expect((agent as any).messages[0].role).toBe("system");
        expect((agent as any).messages.length).toBe(1001);
      });
    });

    describe("Graceful Degradation", () => {

      it("should handle hook execution failures gracefully", async () => {
        mockExecuteHooks.mockRejectedValueOnce(new Error("Hook failed"));
        const result = await (agent as any).executeTool({
          id: "call_hook_fail",
          type: "function",
          function: {
            name: "bash",
            arguments: JSON.stringify({ command: "echo test" }),
          },
        });
        // Should still execute the command despite hook failure
        expect(result.success).toBe(true);
      });
    });
  });

});
