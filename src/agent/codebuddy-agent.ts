import { isPermissionBypassDisabled } from '../config/managed-settings.js';
import { CLIENT_RUNTIME as clientRuntime } from '../config/client-runtime.js';
import { rememberRuntimeSecret } from '../security/runtime-secrets.js';
import { registerCronAgentFactory } from '../daemon/cron-agent-factory.js';
import { CodeBuddyClient, CodeBuddyToolCall } from "../codebuddy/client.js";
import type { CodeBuddyMessage, CodeBuddyResponse, CodeBuddyTool } from "../codebuddy/client.js";
import { ToolSelectionResult } from "../codebuddy/tools.js";
import { ToolResult } from "../types/index.js";
import { createTokenCounter } from "../utils/token-counter.js";
import { loadCustomInstructions } from "../utils/custom-instructions.js";
import { getSettingsManager } from "../utils/settings-manager.js";
import { getChatOnlySystemPrompt } from "../prompts/index.js";
import { getAutonomyManager } from "../utils/autonomy-manager.js";
import { logger } from "../utils/logger.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import { getRepoProfiler } from "./repo-profiler.js";
import { getToolSelectionStrategy, ToolSelectionStrategy } from "./execution/tool-selection-strategy.js";
import { PromptBuilder } from "../services/prompt-builder.js";
import { StreamingHandler } from "./streaming/index.js";
import { AgentExecutor, setDecisionContextProvider, setICMBridgeProvider, setCodeGraphContextProvider, setDocsContextProvider } from "./execution/agent-executor.js";
import { ToolHandler } from "./tool-handler.js";
import type { SubagentClient, SubagentRecoveryReporter } from '../tools/registry/subagent-isolation.js';
import { BaseAgent } from "./base-agent.js";
import { createAgentInfrastructureSync, AgentInfrastructure } from "./infrastructure/index.js";
import type { CheckpointManager } from "../checkpoints/checkpoint-manager.js";
import type { Session, SessionStore } from "../persistence/session-store.js";
import type { CostTracker, ExtendedCostInfo, CostBillingContext, ProviderReportedUsage } from "../utils/cost-tracker.js";
import { getLaneQueue } from "../concurrency/lane-queue.js";
import type { RouteAgentConfig } from "../channels/peer-routing.js";
import { findSkill, findStarterPack, resetSkillRegistry } from "../skills/index.js";
import { skillMdToUnified } from "../skills/adapters/index.js";
import { getSkillsHub } from "../skills/hub.js";
import { MessageQueue, type MessageQueueMode } from "./message-queue.js";
import { CostPredictor } from "../analytics/cost-predictor.js";
import { BudgetAlertManager } from "../analytics/budget-alerts.js";
import { initializeMemory, getMemoryManager } from "../memory/persistent-memory.js";
import { restoreSessionHistory } from '../persistence/session-history.js';
import { getUserHooksManager } from "../hooks/user-hooks.js";
import { isFeatureEnabled } from "../config/feature-flags.js";
import { refreshModelChoices } from "../config/model-choices.js";
import { publishSessionLlmRoute, releaseSessionLlmRoute, runDetached, runInSession, streamInSession } from "../providers/session-llm-route.js";
import { getActiveRunStore } from "../observability/run-store.js";
import { recordSkillActivity } from "../skills/skill-usage-store.js";
import { resetIdentityManager } from "../identity/identity-manager.js";
import {
  HISTORICAL_COST_WARNING_RATIO,
  HISTORICAL_TURN_WARNING_RATIO,
  loadExplicitMiddlewareLimits,
  type ExplicitMiddlewareLimits,
  readCliFlagValue,
  resolveSessionLimits,
} from "../config/middleware-limits.js";
import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

/**
 * One identity per project directory, whatever path reached it: a symlink (macOS
 * /var → /private/var, a linked checkout) must not look like another project.
 */
function projectIdentity(dir: string): string {
  const resolved = resolvePath(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}
import { resetPersonaManager } from "../personas/persona-manager.js";
import { resetEnhancedMemory } from "../memory/enhanced-memory.js";
import { resetPluginMarketplace } from "../plugins/marketplace.js";
import { classifyLisaIntrospection } from '../identity/lisa-introspection.js';
import { isSelfHostedRequestUrl } from '../config/headless-local-prompt.js';
import { isLocalRuntimeURL, primeLocalRuntimeModelConfig } from '../config/local-runtime-context.js';
import { getAnthropicCapabilities, getModelToolConfig } from '../config/model-tools.js';
import { inferCostProvider } from '../analytics/cost-report.js';
import path from 'node:path';

// Re-export types for backwards compatibility
export type { ChatEntry, StreamingChunk } from "./types.js";
import type { ChatEntry, StreamingChunk } from "./types.js";

/**
 * In-process model. When one is supplied, no network client is constructed.
 * Production leaves it unset.
 */
export interface AgentModelClient {
  chatStream: (
    messages: readonly unknown[],
    tools: readonly unknown[],
    options?: unknown,
    search?: unknown,
  ) => AsyncIterable<unknown>;
  getCurrentModel(): string;
  chat?(
    messages: readonly unknown[],
    tools: readonly unknown[],
    options?: unknown,
    search?: unknown,
  ): Promise<unknown>;
  setModel?(model: string): void;
  setDefaultThinkingLevel?(level: unknown): void;
  probeToolSupport?(): Promise<boolean>;
  isEffectiveTargetLocal?(): boolean;
  isSubscriptionAuth?(): boolean;
}

/**
 * Passed only when this agent is constructed by the MCP server.
 * Absent on the interactive loop and on headless mode.
 */
export interface McpAgentToolContext {
  readonly workspaceRoot: string;
  readonly refuseUnconfinedShellEscalation: true;
}

export interface CodeBuddyAgentLaunchOptions {
  mcpToolContext?: McpAgentToolContext;
  modelClient?: AgentModelClient;
  reportSubagentRecovery?: SubagentRecoveryReporter;
  /** True when the caller explicitly requested the model (e.g. CLI `-m` / `--model`). */
  explicitModel?: boolean;
  enableFallbacks?: boolean;
  /** `false` keeps the stored memories out of the system prompt (agent shared by several users). */
  promptMemory?: false;
}

/**
 * Small models served locally may write tool calls as text. The name alone
 * proves nothing: `deepseek-chat` or `openai/gpt-…:free` are hosted models with
 * native calls, and their text may repeat an untrusted page. The address alone
 * does not either: a local proxy can serve them.
 */
export function writesToolCallsAsText(model: string, localTarget: boolean): boolean {
  if (!localTarget) return false;
  const full = model.toLowerCase();
  // `mlx-community/Qwen3-8B-4bit`, `meta-llama/Llama-3.1-8B-Instruct`
  const name = full.slice(full.lastIndexOf('/') + 1);
  const { smallModelPrefixes, hostedModelPatterns } = clientRuntime.agentDefaults;
  if (hostedModelPatterns.some(pattern => new RegExp(pattern).test(name))) return false;
  return smallModelPrefixes.some(prefix => full.startsWith(prefix) || name.startsWith(prefix)) ||
    name.includes(':') /* Ollama tag form like `qwen2.5-coder:7b` */;
}

/**
 * Main agent class that orchestrates conversation with CodeBuddy AI and tool execution
 *
 * Usage:
 * ```typescript
 * const agent = new CodeBuddyAgent(apiKey);
 * for await (const chunk of agent.processUserMessageStream("Hello")) {
 *   console.log(chunk);
 * }
 *
 * // Clean up when done
 * agent.dispose();
 * ```
 */
export class CodeBuddyAgent extends BaseAgent {
  /** Encapsulated infrastructure dependencies */
  private readonly infrastructure: AgentInfrastructure;

  private codebuddyClient: CodeBuddyClient;
  private toolHandler: ToolHandler;
  private promptBuilder: PromptBuilder;
  private customSystemPromptOverride: string | null = null;
  private systemPromptAppend: string | undefined;
  /**
   * When true (set only by the interactive entrypoint), a Hermes-style
   * background self-learning review runs after each completed turn. Off for
   * cron/headless/sub-agent constructions so they never trigger a review.
   */
  private backgroundReviewEnabled = false;
  /** Tours demandés par l'appelant (--max-tool-rounds ou budget interne). */
  private callerMaxToolRounds: number | undefined;
  private turnWarningRatio = HISTORICAL_TURN_WARNING_RATIO;
  private costWarningRatio = HISTORICAL_COST_WARNING_RATIO;
  private explicitAutoCompactTokens: number | undefined;
  /**
   * [middleware] lu une seule fois, dans le projet passé au constructeur
   * (Cowork ouvre un projet distinct du cwd du processus). /yolo le réutilise.
   */
  private fileMiddlewareLimits: ExplicitMiddlewareLimits = {};
  /** Projet dont fileMiddlewareLimits vient. Un changement de projet le relit. */
  private limitsDirectory = '';
  private visionGroundingModel: string | undefined;
  private streamingHandler: StreamingHandler;
  private executor: AgentExecutor;

  /**
   * Counters the provider reported for the most recent completed turn, summed
   * over its rounds. `null` when the provider reported none — the caller must
   * then say so rather than pass an estimate off as a measurement.
   */
  private sessionCostEstimated = false;
  private lastTurnProviderUsage: ProviderReportedUsage | null = null;

  private toolSelectionStrategy: ToolSelectionStrategy;

  /** Optional peer routing config applied from channel route resolution */
  private peerRoutingConfig: RouteAgentConfig | null = null;

  /** Message queue for steer/followup/collect modes */
  private messageQueue: MessageQueue = new MessageQueue();
  private repairListeners: Partial<Record<'start' | 'success' | 'failed' | 'error', (data: unknown) => void>> = {};

  /** Cost prediction before execution */
  private costPredictor!: CostPredictor;
  /** Budget alert monitoring */
  private budgetAlertManager: BudgetAlertManager = new BudgetAlertManager();
  private _budgetAlertListener?: (alert: { type: string; message: string }) => void;
  /** Nested host gates currently holding assistant text in a private draft state. */
  private transcriptSnapshotSuspensions = 0;
  /** Serializes interactive session writes (one per completed TUI turn). */
  private interactivePersistence: Promise<void> = Promise.resolve();

  /**
   * Create a new CodeBuddyAgent instance
   *
   * @param apiKey - API key for authentication
   * @param baseURL - Optional base URL for the API endpoint
   * @param model - Optional model name (defaults to saved model or grok-code-fast-1)
   * @param maxToolRounds - Maximum tool execution rounds (default: depends on YOLO mode)
   * @param useRAGToolSelection - Enable RAG-based tool selection (default: true)
   */
  constructor(
    apiKey: string,
    baseURL?: string,
    model?: string,
    maxToolRounds?: number,
    useRAGToolSelection: boolean = true,
    systemPromptId?: string,  // New: external prompt ID (default, minimal, secure, etc.)
    workingDirectory?: string,
    systemPromptAppend?: string,
    initialSystemPromptOverride?: string,
    launchOptions?: CodeBuddyAgentLaunchOptions,
  ) {
    super();
    rememberRuntimeSecret(apiKey);
    this.systemPromptAppend = systemPromptAppend;
    this.customSystemPromptOverride = initialSystemPromptOverride?.trim() || null;
    this.visionGroundingModel = process.env[clientRuntime.agentEnv.codebuddyVisionGroundingModel] || undefined;
    const initialWorkingDirectory = workingDirectory || process.cwd();

    // Determine model to use
    const manager = getSettingsManager();
    const savedModel = manager.getCurrentModel();
    const modelToUse = model || savedModel || clientRuntime.models.default;

    // YOLO mode: requires BOTH env var AND explicit config confirmation
    const autonomyManager = getAutonomyManager();
    const envYoloMode = process.env[clientRuntime.agentEnv.yoloMode] === "true";
    const configYoloMode = autonomyManager.isYOLOEnabled();

    if (envYoloMode && !configYoloMode) {
      logger.warn("YOLO_MODE env var set but not enabled via /yolo command or config. Use '/yolo on' to explicitly enable YOLO mode.");
      this.yoloMode = false;
    } else {
      this.yoloMode = configYoloMode;
    }

    this.callerMaxToolRounds = typeof maxToolRounds === 'number' && Number.isFinite(maxToolRounds) && maxToolRounds > 0
      ? maxToolRounds
      : undefined;
    this.limitsDirectory = projectIdentity(initialWorkingDirectory);
    this.fileMiddlewareLimits = loadExplicitMiddlewareLimits({ cwd: this.limitsDirectory });
    this.applySessionLimits(this.yoloMode);
    if (this.yoloMode) {
      logger.warn(`YOLO MODE ACTIVE - Cost limit: $${this.sessionCostLimit}, Max rounds: ${this.maxToolRounds}`);
    }

    // Detect max context from environment
    const envMaxContext = Number(process.env[clientRuntime.agentEnv.codebuddyMaxContext]);
    const maxContextTokens = Number.isFinite(envMaxContext) && envMaxContext > 0
      ? envMaxContext
      : undefined;

    // Create infrastructure - encapsulates all manager dependencies
    this.infrastructure = createAgentInfrastructureSync(
      { apiKey, model: modelToUse, baseURL, maxContextTokens, workingDirectory: initialWorkingDirectory },
      { memoryEnabled: this.memoryEnabled, useModelRouting: this.useModelRouting }
    );

    // Bridge to BaseAgent properties for backwards compatibility
    // Note: We cast interface types to concrete types since BaseAgent uses concrete types
    // This is safe because the singletons returned by getters are the concrete implementations
    this.tokenCounter = this.infrastructure.tokenCounter;
    this.contextManager = this.infrastructure.contextManager;
    if (this.explicitAutoCompactTokens !== undefined) {
      this.contextManager.updateConfig({ autoCompactThreshold: this.explicitAutoCompactTokens });
    }
    // WS3-T2 — periodic memory snapshot for very long sessions. Interval from
    // CODEBUDDY_SNAPSHOT_INTERVAL_MIN (default 45 min, 0 disables); the timer
    // is unref'd so it never keeps a finished process alive. Optional call:
    // test doubles and custom context engines may not implement snapshots.
    this.contextManager.startPeriodicSnapshot?.(() => this.historyManager.getMessagesRef());
    this.checkpointManager = this.infrastructure.checkpoints as unknown as CheckpointManager;
    this.sessionStore = this.infrastructure.sessions as unknown as SessionStore;
    this.modeManager = this.infrastructure.modeManager;
    this.sandboxManager = this.infrastructure.sandboxManager;
    this.mcpClient = this.infrastructure.mcpClient;
    this.costTracker = this.infrastructure.costs as unknown as CostTracker;
    this.promptCacheManager = this.infrastructure.promptCacheManager;
    this.hooksManager = this.infrastructure.hooksManager;
    this.modelRouter = this.infrastructure.modelRouter;
    this.marketplace = this.infrastructure.marketplace;
    this.repairCoordinator = this.infrastructure.repairCoordinator;

    // Initialize Persistent Memory (CLAUDE.md style)
    // An injected in-process model is an embedding or a test. Keep its memory
    // next to the working directory so it does not create a user profile file.
    const injectedMemory = launchOptions?.modelClient
      ? {
          userMemoryPath: path.join(initialWorkingDirectory, '.local-model-user-memory.md'),
          projectMemoryPath: path.join(initialWorkingDirectory, '.local-model-project-memory.md'),
        }
      : undefined;
    initializeMemory(injectedMemory, initialWorkingDirectory).catch(err => {
      logger.error('Failed to initialize persistent memory', { error: String(err) });
    });

    // Initialize cost prediction and budget alerts
    this.costPredictor = new CostPredictor(this.costTracker);
    this.budgetAlertManager = new BudgetAlertManager();
    this._budgetAlertListener = (alert: { type: string; message: string }) => {
      logger.warn(`Budget alert [${alert.type}]: ${alert.message}`);
      this.emit('budget:alert', alert);
    };
    this.budgetAlertManager.on('alert', this._budgetAlertListener);

    // Initialize tool selection
    this.useRAGToolSelection = useRAGToolSelection;
    this.toolSelectionStrategy = getToolSelectionStrategy({ useRAG: useRAGToolSelection });

    // Initialize client. An injected model never opens a socket.
    this.codebuddyClient = launchOptions?.modelClient
      ? launchOptions.modelClient as unknown as CodeBuddyClient
      : new CodeBuddyClient(
          apiKey,
          modelToUse,
          baseURL,
          launchOptions && { explicitModel: launchOptions.explicitModel, enableFallbacks: launchOptions.enableFallbacks },
        );
    this.publishSessionRoute();

    // Apply thinkingLevel from settings if configured
    try {
      import('../utils/settings-manager.js').then(({ getSettingsManager }) => {
        const settings = getSettingsManager().loadProjectSettings();
        if (settings?.thinkingLevel) {
          this.codebuddyClient.setDefaultThinkingLevel(settings.thinkingLevel as import('../codebuddy/client.js').GeminiThinkingLevel);
        }
      }).catch(() => { /* settings optional */ });
    } catch { /* settings optional */ }

    // Forward repair events from RepairCoordinator (store refs for cleanup)
    const repairListeners = {
      start: (data: unknown) => this.emit('repair:start', data),
      success: (data: unknown) => this.emit('repair:success', data),
      failed: (data: unknown) => this.emit('repair:failed', data),
      error: (data: unknown) => this.emit('repair:error', data),
    };
    this.repairListeners = repairListeners;
    this.repairCoordinator.on('repair:start', repairListeners.start);
    this.repairCoordinator.on('repair:success', repairListeners.success);
    this.repairCoordinator.on('repair:failed', repairListeners.failed);
    this.repairCoordinator.on('repair:error', repairListeners.error);

    // Initialize StreamingHandler
    //
    // `extractToolCalls` parses streamed content for embedded "commentary
    // tool calls" — useful for small Ollama models that hallucinate JSON
    // tool-call shapes inside their text. But for backends with native
    // structured tool_calls (ChatGPT Codex, Anthropic, Gemini, Grok...),
    // it triggers false positives when the LLM legitimately mentions tool
    // names in markdown backticks (e.g. "use `view_file` to read"), which
    // splits the response into duplicate TUI entries (Phase d.25 fix).
    //
    // Heuristic: enable only for local/small models that can't emit
    // structured tool_calls. Everything else uses the native API path.
    this.streamingHandler = new StreamingHandler({
      model: modelToUse,
      trackTokens: true,
      sanitizeOutput: true,
      // Read when the answer starts: routing or a failover may have changed the
      // target since the last one.
      extractToolCalls: () => writesToolCallsAsText(
        this.codebuddyClient.getServingModel?.() ?? this.codebuddyClient.getCurrentModel() ?? modelToUse,
        (this.codebuddyClient.isEffectiveTargetLocal?.() ?? false)
          || isSelfHostedRequestUrl(this.codebuddyClient.getCurrentBaseUrl?.()),
      ),
    });

    // Initialize ToolHandler
    this.toolHandler = new ToolHandler({
      checkpointManager: this.checkpointManager,
      hooksManager: this.hooksManager,
      marketplace: this.marketplace,
      repairCoordinator: this.repairCoordinator,
      subagentClient: {
        chat: (...args) => this.chatForSubagent(...args),
        getCurrentModel: () => this.codebuddyClient.getCurrentModel(),
      },
      reportSubagentRecovery: launchOptions?.reportSubagentRecovery,
      isSubagentCostLimitReached: () => this.isSessionCostLimitReached(),
      sessionIdProvider: () => this.sessionStore.getCurrentSessionId() ?? undefined,
      contextZoomSessionIdProvider: () => this.contextManager.getSessionId(),
    });
    this.toolHandler.setWorkingDirectory(workingDirectory);
    const mcpToolContext = launchOptions?.mcpToolContext;
    if (mcpToolContext?.refuseUnconfinedShellEscalation === true) {
      this.toolHandler.refuseUnconfinedShellEscalation();
      this.toolHandler.confineWritesToWorkspace(mcpToolContext.workspaceRoot);
      this.toolHandler.setWorkingDirectory(mcpToolContext.workspaceRoot);
    }

    // Initialize Executor
    const timelineEnabled = process.env[clientRuntime.agentEnv.codebuddyTimeline] === 'true';
    // Lu à chaque tour : /yolo, un changement de projet ou le routage pair
    // changent le plafond après la construction de l'exécuteur.
    const readMaxToolRounds = (): number => this.maxToolRounds;
    const readTokenCounter = () => this.tokenCounter;
    this.executor = new AgentExecutor({
      client: this.codebuddyClient,
      toolHandler: this.toolHandler,
      toolSelectionStrategy: this.toolSelectionStrategy,
      streamingHandler: this.streamingHandler,
      contextManager: this.contextManager,
      // Read on each use: setModel() disposes the counter and builds another.
      get tokenCounter() { return readTokenCounter(); },
      laneQueue: getLaneQueue(),
      laneId: 'agent-tools',
      messageQueue: this.messageQueue,
      checkpointSession: async (history) => {
        // Headless runs need crash recovery mid-turn. Other surfaces own their
        // persistence and last-mile safety policies; ephemeral turns stay in memory.
        if (process.env[clientRuntime.agentEnv.codebuddyHeadless] === 'true'
          && !this.sessionStore.isEphemeral() && this.sessionStore.getCurrentSessionId()) {
          await this.sessionStore.updateCurrentSession(history);
        }
      },
      ...(timelineEnabled
        ? {
            recordTimelineTurn: async (turn) => {
              const sessionId = this.sessionStore.getCurrentSessionId();
              if (!sessionId) return;
              const { SessionTimeline } = await import('../sessions/timeline.js');
              let checkpointId: string | undefined;
              try {
                const { captureAndSaveTimelineSnapshot } = await import('../sessions/timeline-snapshot.js');
                const cwd = this.toolHandler.getWorkingDirectory() || process.cwd();
                checkpointId = captureAndSaveTimelineSnapshot({
                  sessionId,
                  turn: turn.turn,
                  cwd,
                }).id;
              } catch (error) {
                logger.warn('[session-timeline] failed to snapshot working tree', {
                  error: error instanceof Error ? error.message : String(error),
                });
              }
              await new SessionTimeline(sessionId).record({
                turn: turn.turn,
                ts: turn.ts,
                role: turn.role,
                textPreview: turn.text,
                toolCalls: turn.toolCalls,
                filesTouched: turn.filesTouched,
                ...(checkpointId ? { checkpointId } : {}),
              });
            },
          }
        : {}),
      operationalRobotNameProvider: async () => {
        const { getActivePersonaVoiceAsync } = await import(
          '../personas/persona-manager.js'
        );
        return (await getActivePersonaVoiceAsync()).robotName;
      },
      // Phase d.22 — query-aware system prompt rebuild. Called by the
      // executor on toolRounds === 0 so trivial queries on `lite`-profile
      // models (Ollama qwen, llama, deepseek) get a minimal SP (~9 KB)
      // instead of the full 73 KB rich prompt that confuses small models
      // into hallucinating JSON tool calls.
      rebuildSystemPromptForQuery: async (msg: string) => {
        try {
          if (this.customSystemPromptOverride) {
            return this.customSystemPromptOverride;
          }
          if (!this.promptBuilder) return null;
          const customInstructions = loadCustomInstructions();
          if (this.codebuddyClient.isAnthropicNative?.() && getAnthropicCapabilities(this.getCurrentModel(), this.codebuddyClient.getBaseURL?.()).midConversationSystem) {
            const split = await this.promptBuilder.buildNativeForQuery(msg, systemPromptId, this.getCurrentModel(), customInstructions);
            return { ...split, dynamicSuffix: this.applyRuntimeSystemPromptAppend(split.dynamicSuffix) };
          }
          const prompt = await this.promptBuilder.buildForQuery(
            msg,
            systemPromptId,
            this.getCurrentModel(),
            customInstructions,
          );
          return this.applyRuntimeSystemPromptAppend(prompt);
        } catch (err) {
          logger.warn('rebuildSystemPromptForQuery failed', {
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        }
      },
    }, {
      get maxToolRounds(): number {
        return readMaxToolRounds();
      },
      isGrokModel: this.isGrokModel.bind(this),
      recordSessionCost: this.recordSessionCost.bind(this),
      recordTurnProviderUsage: (usage) => {
        this.lastTurnProviderUsage = usage ? { ...usage } : null;
      },
      isSessionCostLimitReached: this.isSessionCostLimitReached.bind(this),
      estimateSessionCostLimitReached: this.estimateSessionCostLimitReached.bind(this),
      getSessionCost: this.getSessionCost.bind(this),
      getSessionCostLimit: this.getSessionCostLimit.bind(this),
    });

    // Wire the ContextEngine provider so multi-agent lifecycle hooks
    // (onSubagentStarted / onSubagentEnded / ownsCompaction, cf. Native Engine Vague 2 Phase 1)
    // can reach the active context engine installed on the ContextManager.
    // Without this, setContextEngineProvider was defined but never called, leaving
    // the three call sites in agent-tools.ts (prepareSubagentSpawn, completeAgent,
    // closeAgent) as no-ops — same dead-wiring pattern as the prior ICM bridge bug.
    import('./multi-agent/agent-tools.js').then(({ setContextEngineProvider }) => {
      setContextEngineProvider(() => this.contextManager.getContextEngine?.() ?? null);
    }).catch(err => {
      logger.warn('Failed to wire ContextEngine provider for sub-agents', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // Initialize default middleware pipeline with WorkflowGuardMiddleware + ReasoningMiddleware
    import('./middleware/index.js').then(async ({ MiddlewarePipeline, WorkflowGuardMiddleware }) => {
      if (!this.executor.getMiddlewarePipeline()) {
        const pipeline = new MiddlewarePipeline();
        // Turn limit middleware (priority 10) — enforces max turns per session
        try {
          const { TurnLimitMiddleware } = await import('./middleware/turn-limit.js');
          pipeline.use(new TurnLimitMiddleware({ warningRatio: () => this.turnWarningRatio }));
          logger.debug('TurnLimitMiddleware registered in pipeline (priority 10)');
        } catch (err) {
          logger.debug('Failed to register TurnLimitMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Cost limit middleware (priority 20) — enforces session cost budget
        try {
          const { CostLimitMiddleware } = await import('./middleware/cost-limit.js');
          pipeline.use(new CostLimitMiddleware({
            isSessionCostLimitReached: this.isSessionCostLimitReached.bind(this),
            warningRatio: () => this.costWarningRatio,
          }));
          logger.debug('CostLimitMiddleware registered in pipeline (priority 20)');
        } catch (err) {
          logger.debug('Failed to register CostLimitMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Context warning middleware (priority 30) — warns when nearing context limits
        try {
          const { ContextWarningMiddleware } = await import('./middleware/context-warning.js');
          pipeline.use(new ContextWarningMiddleware(this.contextManager));
          logger.debug('ContextWarningMiddleware registered in pipeline (priority 30)');
        } catch (err) {
          logger.debug('Failed to register ContextWarningMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Session duration middleware (priority 35) — suggests a clean pause
        // with a fresh resume point past CODEBUDDY_SESSION_PAUSE_HOURS (12 h)
        try {
          const { SessionDurationMiddleware } = await import('./middleware/session-duration.js');
          pipeline.use(new SessionDurationMiddleware({
            takeSnapshot: () => {
              this.contextManager.takeSnapshot?.(this.historyManager.getMessagesRef());
            },
          }));
          logger.debug('SessionDurationMiddleware registered in pipeline (priority 35)');
        } catch (err) {
          logger.debug('Failed to register SessionDurationMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Reasoning middleware (priority 42) — auto-detects complex queries
        try {
          const { createReasoningMiddleware } = await import('./middleware/reasoning-middleware.js');
          pipeline.use(createReasoningMiddleware());
          logger.debug('ReasoningMiddleware registered in pipeline (priority 42)');
        } catch (err) {
          logger.debug('Failed to register ReasoningMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Workflow guard (priority 45)
        pipeline.use(new WorkflowGuardMiddleware());
        // Auto-repair middleware (priority 150) — detects tool failures, invokes repair engine
        try {
          const { createAutoRepairMiddleware } = await import('./middleware/auto-repair-middleware.js');
          pipeline.use(createAutoRepairMiddleware());
          logger.debug('AutoRepairMiddleware registered in pipeline (priority 150)');
        } catch (err) {
          logger.debug('Failed to register AutoRepairMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Verification enforcement (priority 155) — after >= 3 file changes with
        // no task_verify/run_tests, nudges the model to verify before finishing.
        // Closes the "loop completes on no-more-tool-calls without a verify gate"
        // gap surfaced by the Hermes agentic-loop audit (2026-06-16).
        try {
          const { createVerificationEnforcementMiddleware } = await import('./middleware/verification-enforcement.js');
          pipeline.use(createVerificationEnforcementMiddleware());
          logger.debug('VerificationEnforcementMiddleware registered in pipeline (priority 155)');
        } catch (err) {
          logger.debug('Failed to register VerificationEnforcementMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }

        // Visual validation middleware (priority 156) — suggests taking screenshots of generated Office documents
        try {
          const { VisualValidationMiddleware } = await import('./middleware/visual-validation-middleware.js');
          pipeline.use(new VisualValidationMiddleware());
          logger.debug('VisualValidationMiddleware registered in pipeline (priority 156)');
        } catch (err) {
          logger.debug('Failed to register VisualValidationMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Plan completion audit (priority 157) — Manus "todo.md is a verification
        // ledger" pattern: when an active PLAN.md still has open items, nudge the
        // model ONCE to audit its checklist (verify or explicitly skip) before
        // concluding, instead of declaring done from memory. Inert with no plan.
        try {
          const { createPlanCompletionAuditMiddleware } = await import('./middleware/plan-completion-audit.js');
          pipeline.use(createPlanCompletionAuditMiddleware());
          logger.debug('PlanCompletionAuditMiddleware registered in pipeline (priority 157)');
        } catch (err) {
          logger.debug('Failed to register PlanCompletionAuditMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        // Quality gate middleware (priority 200) — auto-delegates to specialized agents
        try {
          const { createQualityGateMiddleware } = await import('./middleware/quality-gate-middleware.js');
          pipeline.use(createQualityGateMiddleware());
          logger.debug('QualityGateMiddleware registered in pipeline (priority 200)');
        } catch (err) {
          logger.debug('Failed to register QualityGateMiddleware (non-critical)', { error: err instanceof Error ? err.message : String(err) });
        }
        this.executor.setMiddlewarePipeline(pipeline);
        logger.debug('WorkflowGuardMiddleware registered in default pipeline');
      }
    }).catch(err => {
      logger.debug('Failed to register middleware pipeline (non-critical)', err);
    });

    // Initialize PromptBuilder with Moltbot hooks for intro injection
    this.promptBuilder = new PromptBuilder({
      yoloMode: this.yoloMode,
      memoryEnabled: this.memoryEnabled && launchOptions?.promptMemory !== false,
      morphEditorEnabled: !!this.toolHandler.morphEditor,
      cwd: initialWorkingDirectory,
    }, this.promptCacheManager, this.memory, this.infrastructure.moltbotHooksManager, getMemoryManager(undefined, undefined, initialWorkingDirectory));

    // Set up executors for the repair coordinator
    this.repairCoordinator.setExecutors({
      commandExecutor: async (cmd: string) => {
        const result = await this.toolHandler.bash.execute(cmd);
        return {
          success: result.success,
          output: result.output || '',
          error: result.error,
        };
      },
      fileReader: async (path: string) => {
        const result = await this.toolHandler.textEditor.view(path);
        return result.output || '';
      },
      fileWriter: async (path: string, content: string) => {
        // Use edit to write file content
        await this.toolHandler.textEditor.create(path, content);
      },
    });

    // Initialize facades (required before initializeMCP)
    this.initializeFacades();

    // Initialize specialized agent registry (PDF, Excel, SQL, etc.)
    import('./specialized/agent-registry.js').then(({ initializeAgentRegistry }) => {
      initializeAgentRegistry().catch(err => {
        logger.debug('Agent registry init skipped', { error: err instanceof Error ? err.message : String(err) });
      });
    }).catch((e) => { logger.debug('Agent registry module load failed (optional)', { error: String(e) }); });

    // Load SKILL.md skills so findSkill() returns results
    this.skillsReady = import('../skills/index.js').then(async ({ initializeSkills }) => {
      try {
        await initializeSkills();
      } catch (e) {
        logger.debug('Skills initialization failed (optional)', { error: String(e) });
      }
    }).catch((e) => { logger.debug('Skills module load failed (optional)', { error: String(e) }); });

    // Initialize MCP servers if configured (can be disabled for headless/one-shot runs).
    if (process.env[clientRuntime.agentEnv.codebuddyDisableMcp] !== 'true') {
      this.initializeMCP();
    }

    // Load custom instructions and generate system prompt
    const customInstructions = loadCustomInstructions();

    // Initialize system prompt (async operation) — track readiness
    this.systemPromptReady = runInSession(this, () => this.initializeAgentSystemPrompt(
      systemPromptId,
      modelToUse,
      customInstructions,
      baseURL ?? this.codebuddyClient.getBaseURL?.(),
      apiKey,
    ));

    // Fire SessionStart user hook (non-blocking)
    getUserHooksManager(initialWorkingDirectory).executeHooks('SessionStart', {}).catch(
      (err) => logger.debug(`[user-hooks] SessionStart error: ${err}`)
    );

    // Wire visual grounding fallback provider into computer-control-tool
    import('../tools/computer-control-tool.js').then(async ({ setVisionGroundingProvider }) => {
      const prompts = await import('../desktop-automation/grounding-prompts.js');
      setVisionGroundingProvider(async (req) => {
        try {
          // Un ancreur séparé (souvent un petit modèle local) peut servir la liste
          // fermée pendant que le modèle principal reste celui de la session.
          const client = await this.getVisionGroundingClient();
          const modelOverride = this.visionGroundingModel ? { model: this.visionGroundingModel } : undefined;
          const imagePart = { type: 'image_url' as const, image_url: { url: `data:image/png;base64,${req.imageBase64}` } };

          if (req.candidates.length === 0) {
            // Repli en coordonnées 0-1000 (arbre ET régions vides). Fragile : la
            // tool ne l'appelle que sous CODEBUDDY_VISION_GROUNDING_COORDS=1.
            const response = await client.chat(
              [{ role: 'user', content: [{ type: 'text' as const, text: prompts.buildCoordinatePrompt(req.intent, req.roleHint) }, imagePart] }],
              undefined,
              modelOverride,
            );
            return prompts.parseCoordinateReply(response.choices[0]?.message?.content);
          }

          // Liste fermée : le modèle rend un numéro PRÉSENT dans la liste. Avec des
          // régions visuelles libellées, un modèle texte seul suffit
          // (CODEBUDDY_VISION_GROUNDING_TEXT_ONLY=1 : aucune image envoyée).
          const textOnly = process.env[clientRuntime.agentEnv.codebuddyVisionGroundingTextOnly] === '1';
          const prompt = prompts.buildClosedListPrompt(req.intent, req.candidates, req.roleHint, !textOnly);
          const response = await client.chat(
            [{ role: 'user', content: textOnly ? prompt : [{ type: 'text' as const, text: prompt }, imagePart] }],
            undefined,
            modelOverride,
          );
          return prompts.parseClosedListReply(
            response.choices[0]?.message?.content,
            req.candidates.map((c) => c.ref),
          );
        } catch (err) {
          logger.error('Error in VisionGroundingProvider execution', { error: err });
        }
        return null;
      });
    }).catch((e) => { logger.debug('setVisionGroundingProvider setup failed', { error: String(e) }); });
  }

  private visionGroundingClient: CodeBuddyClient | null = null;

  /**
   * Client de l'ancrage visuel : celui de la session, sauf si
   * `CODEBUDDY_VISION_GROUNDING_BASE_URL` désigne un serveur séparé (par exemple
   * Ollama local avec `CODEBUDDY_VISION_GROUNDING_MODEL=qwen3:4b-instruct`).
   */
  private async getVisionGroundingClient(): Promise<CodeBuddyClient> {
    const baseURL = process.env[clientRuntime.agentEnv.codebuddyVisionGroundingBaseUrl]?.trim();
    if (!baseURL) return this.codebuddyClient;
    if (!this.visionGroundingClient) {
      const apiKey = process.env[clientRuntime.agentEnv.codebuddyVisionGroundingApiKey]?.trim() || 'ollama';
      this.visionGroundingClient = new CodeBuddyClient(apiKey, this.visionGroundingModel, baseURL);
    }
    return this.visionGroundingClient;
  }

  /** Resolves when the system prompt has been loaded (or failed gracefully). */
  public systemPromptReady: Promise<void>;
  private primarySystemPrompt?: CodeBuddyMessage;
  /** Resolves when the asynchronous skill registry startup has settled. */
  private skillsReady: Promise<void> = Promise.resolve();

  /** Snapshot of the capabilities actually loaded for the session header. */
  public async getSessionBannerInfo(): Promise<{ tools: number; skills: number; mcp: number; contextWindow: number }> {
    await this.skillsReady;
    const [{ getAllCodeBuddyTools, getMCPManager }, { getSkillRegistry }] = await Promise.all([
      import('../codebuddy/tools.js'), import('../skills/registry.js'),
    ]);
    return {
      tools: (await getAllCodeBuddyTools()).length,
      skills: getSkillRegistry().list().filter(skill => skill.enabled !== false).length,
      mcp: getMCPManager().getServers().length,
      contextWindow: getModelToolConfig(this.getCurrentModel(), undefined, this.codebuddyClient.getBaseURL?.()).contextWindow ?? this.getContextStats().maxTokens,
    };
  }

  public getSkillsReady(): Promise<void> {
    return this.skillsReady;
  }

  /**
   * Set the model override to use specifically for visual grounding fallback calls.
   */
  public setVisionGroundingModel(model: string | undefined): void {
    this.visionGroundingModel = model;
  }

  /**
   * Link tool executions to an observability run.
   * Called by dev workflows to associate tool calls with a RunStore run.
   */
  public setRunId(runId: string | undefined): void {
    this.toolHandler.setRunId(runId);
  }

  private memoryBotId: string | undefined;

  /**
   * Multi-bot channels: scope this agent's per-bot state (persistent memory,
   * lessons) to a bot id. Tool-execution contexts get tagged with it so
   * `remember`/`lessons` write under `~/.codebuddy/bots/<botId>/`.
   */
  public getMemoryScope(): { cwd: string; botId?: string } {
    return { cwd: this.toolHandler.getWorkingDirectory(), botId: this.memoryBotId };
  }

  public setChannelBotId(botId: string | undefined): void {
    this.memoryBotId = botId;
    this.toolHandler.setBotId(botId);
    this.promptBuilder.setPersistentMemory(getMemoryManager(undefined, botId, this.toolHandler.getWorkingDirectory()));
  }

  /** Scope raw tool-result recovery to an embedding host's conversation. */
  public setRecoverySessionId(sessionId: string | undefined): void {
    this.toolHandler.setRecoverySessionId(sessionId);
  }

  private async initializeAgentSystemPrompt(
    systemPromptId: string | undefined,
    modelName: string,
    customInstructions: string | null,
    baseURL?: string,
    apiKey?: string,
  ): Promise<void> {
    try {
      await this.primeLocalRuntimeContext(modelName, baseURL, apiKey);
      const hasInitialOverride = !!this.customSystemPromptOverride;
      let systemPrompt = this.customSystemPromptOverride
        ?? await this.promptBuilder.buildSystemPrompt(systemPromptId, modelName, customInstructions);

      // Inject repoProfile.contextPack if available
      if (!hasInitialOverride) {
        try {
          const profiler = getRepoProfiler();
          // The prompt only needs the repository summary. Starting the semantic
          // index here loads optional native modules before the first prompt.
          const profile = await profiler.getProfile({ backgroundIndexing: false });
          if (profile.contextPack) {
            systemPrompt = `${systemPrompt}\n\n[Repo] ${profile.contextPack}`;
            logger.debug('RepoProfiler: injected contextPack into system prompt');
          }
        } catch {
          // Non-fatal — repo profiling is best-effort
        }
      }

      systemPrompt = this.applyRuntimeSystemPromptAppend(systemPrompt);

      // Knowledge base is already injected by PromptBuilder.buildSystemPrompt() — skip duplicate injection here.

      // A resumed Gemini transcript already owns its sealed system prefix.
      if (!(this.codebuddyClient?.isGemini?.() && this.historyManager.getSystemMessage()?.anthropic_stable)) {
        // Head of the list: a session hydrated before the prompt was ready must not end with it.
        this.installPrimarySystemPrompt(systemPrompt);
      }
    } catch (error) {
      logger.error("Failed to initialize system prompt", error as Error);
      // Push a minimal fallback system prompt so the agent is still usable
      this.installPrimarySystemPrompt("You are a helpful AI coding assistant.");
    }
  }

  /** Identify the primary prompt separately from auxiliary system context. */
  private installPrimarySystemPrompt(content: string): void {
    const primary: CodeBuddyMessage = { role: 'system', name: 'codebuddy-system-prompt', content };
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i];
      if (message?.role === 'system' && (message === this.primarySystemPrompt ||
          message.name === 'codebuddy-system-prompt' || message.content === content)) {
        this.messages.splice(i, 1);
      }
    }
    this.primarySystemPrompt = primary;
    this.messages.unshift(primary);
  }

  /** Discovery and personal settings can change between turns, even without a switch. */
  private syncContextWindow(): void {
    const modelName = this.codebuddyClient.getCurrentModel();
    const baseURL = this.codebuddyClient.getBaseURL?.();
    const contextWindow = getModelToolConfig(modelName, undefined, baseURL).contextWindow;
    if (!contextWindow || this.contextManager.getConfig().maxContextTokens === contextWindow) return;
    const contextPatch: {
      maxContextTokens: number;
      responseReserveTokens: number;
      autoCompactThreshold?: number;
    } = {
      maxContextTokens: contextWindow,
      responseReserveTokens: Math.floor(contextWindow * clientRuntime.agentDefaults.responseReserveRatio),
    };
    if (this.explicitAutoCompactTokens === undefined) {
      contextPatch.autoCompactThreshold = Math.min(clientRuntime.agentDefaults.autoCompactTokens, contextWindow);
    }
    this.contextManager.updateConfig(contextPatch);
  }

  private async primeLocalRuntimeContext(
    modelName: string,
    baseURL: string | undefined,
    apiKey: string | undefined,
    refresh = false,
  ): Promise<void> {
    try {
      await primeLocalRuntimeModelConfig({
        refresh: refresh && isLocalRuntimeURL(baseURL),
        model: modelName,
        baseURL,
        apiKey,
      });
      if (this.codebuddyClient.getCurrentModel() !== modelName) return;
      // The output limit may have changed even without a context figure.
      this.codebuddyClient.refreshModelLimits?.();
      // The models installed on a local server: a default is then chosen among them.
      if (isLocalRuntimeURL(baseURL)) void runInSession(this, () => refreshModelChoices()).catch(() => undefined);
      this.syncContextWindow();
    } catch (error) {
      // Discovery must never turn an offline local workstation into a startup
      // failure. Keep the context manager and config cache exactly as built.
      logger.debug('Local runtime context probe skipped', {
        model: modelName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private applyRuntimeSystemPromptAppend(systemPrompt: string): string {
    const append = this.systemPromptAppend?.trim();
    if (!append) {
      return systemPrompt;
    }

    return `${systemPrompt}\n\n<runtime_persona>\n${append}\n</runtime_persona>`;
  }

  private isGrokModel(): boolean {
    const currentModel = this.codebuddyClient.getCurrentModel();
    return currentModel.toLowerCase().includes("grok");
  }

  /**
   * Match the user query against the skill registry and apply the matched
   * skill's context to the tool selection strategy (for tool augmentation)
   * and inject the skill's system prompt into the conversation.
   *
   * This is called at the start of every message processing cycle.
   */
  private _dmProviderWired = false;
  private ensureDecisionMemoryProvider(): void {
    if (this._dmProviderWired) return;
    this._dmProviderWired = true;
    // Skip in test environment to avoid expensive module loading
    if (typeof process !== 'undefined' && process.env[clientRuntime.agentEnv.nodeEnv] === 'test') return;
    // Fire-and-forget: wires the provider once the module is loaded.
    // The executor will skip decision memory injection until the provider is set.
    import('../memory/decision-memory.js').then(({ getDecisionMemory }) => {
      setDecisionContextProvider((query) => getDecisionMemory().buildDecisionContext(query));
    }).catch((e) => { logger.debug('Decision memory module load failed (optional)', { error: String(e) }); });

    // Wire AskUserQuestion readline UI provider (V4.3 ADR-01)
    import('../tools/ask-user-question-tool.js').then(({ setAskUserQuestionUIProvider }) => {
      import('../tools/ask-user-question-readline-provider.js').then(({ getAskUserQuestionReadlineProvider }) => {
        setAskUserQuestionUIProvider(getAskUserQuestionReadlineProvider());
      }).catch((e) => { logger.debug('AskUserQuestion readline provider wire failed (optional)', { error: String(e) }); });
    }).catch((e) => { logger.debug('AskUserQuestion provider register failed (optional)', { error: String(e) }); });

    // Wire ExitPlanMode readline UI provider (V4.4 — mirror of V4.3 ADR-01)
    import('../tools/exit-plan-mode-tool.js').then(({ setExitPlanModeUIProvider, getExitPlanModeUIProvider }) => {
      import('../tools/exit-plan-mode-readline-provider.js').then(({ getExitPlanModeReadlineProvider }) => {
        if (!getExitPlanModeUIProvider()) setExitPlanModeUIProvider(getExitPlanModeReadlineProvider());
      }).catch((e) => { logger.debug('ExitPlanMode readline provider wire failed (optional)', { error: String(e) }); });
    }).catch((e) => { logger.debug('ExitPlanMode provider register failed (optional)', { error: String(e) }); });

    // Wire Advisor tool context + config providers (V4.1)
    import('../tools/advisor-tool.js').then(({ setAdvisorContextProvider }) => {
      setAdvisorContextProvider(() => ({
        messages: this.historyManager.getMessages(),
        recordCost: (part) => this.recordAdvisorCost(part),
      }));
    }).catch((e) => { logger.debug('Advisor context provider wire failed (optional)', { error: String(e) }); });
    import('../tools/registry/advisor-tools.js').then(({ setAdvisorConfigProvider }) => {
      import('../config/toml-config.js').then(({ getConfigManager }) => {
        setAdvisorConfigProvider(() => {
          const cfg = getConfigManager().getConfig().advisor ?? {};
          return {
            enabled: cfg.enabled,
            model: cfg.model,
            api_key_env: cfg.api_key_env,
            base_url: cfg.base_url,
          };
        });
      }).catch((e) => { logger.debug('Advisor toml-config import failed (optional)', { error: String(e) }); });
    }).catch((e) => { logger.debug('Advisor config provider wire failed (optional)', { error: String(e) }); });

    // Wire the Verify tool's LLM bridge so the independent Verifier agent is
    // REACHABLE at runtime: the `verify` tool delegates to
    // `registry.executeOn('verifier', …)` which needs an llmCall (to reason)
    // and an executeTool (to drive read/execute-only oracles). Both are built
    // from the agent's own client + tool executor — the same plumbing the
    // SWE/multi-agent bridges use — so nothing new is stood up. The Verifier's
    // internal toolset gate still refuses writes fail-closed.
    import('../tools/registry/verify-tools.js').then(({ setVerifyToolProvider }) => {
      setVerifyToolProvider(() => ({
        llmCall: async (messages, tools) => {
          const resp = await this.codebuddyClient.chat(
            messages as unknown as CodeBuddyMessage[],
            tools as unknown as CodeBuddyTool[],
          );
          const msg = resp.choices?.[0]?.message;
          return {
            content: msg?.content ?? '',
            tool_calls: msg?.tool_calls ?? [],
          };
        },
        executeTool: async (name, args) => {
          const r = await this.executeToolByName(name, args);
          return { success: r.success, output: r.output, error: r.error };
        },
      }));
    }).catch((e) => { logger.debug('Verify tool provider wire failed (optional)', { error: String(e) }); });

    // Wire the delegate_agent tool's LLM bridge so the built-in specialized
    // agents are REACHABLE at runtime. The deterministic agents (pdf/excel/
    // data_analysis/sql/archive) need no bridge; the LLM-driven SWE agent needs
    // an llmCall + executeTool — built from the agent's own client + tool
    // executor, exactly the same plumbing as the `verify` tool above (this is
    // the single tolerated contact point, identical to setVerifyToolProvider).
    import('../tools/registry/delegate-agent-tools.js').then(({ setDelegateAgentProvider }) => {
      setDelegateAgentProvider(() => ({
        llmCall: async (messages, tools) => {
          const resp = await this.codebuddyClient.chat(
            messages as unknown as CodeBuddyMessage[],
            tools as unknown as CodeBuddyTool[],
          );
          const msg = resp.choices?.[0]?.message;
          return {
            content: msg?.content ?? '',
            tool_calls: msg?.tool_calls ?? [],
          };
        },
        executeTool: async (name, args, executionExtra) => {
          const r = await this.executeToolByName(name, args, executionExtra);
          return { success: r.success, output: r.output, error: r.error };
        },
      }));
    }).catch((e) => { logger.debug('Delegate-agent tool provider wire failed (optional)', { error: String(e) }); });

    // Wire the research-worker factory so WideResearchOrchestrator can spawn
    // sub-agents WITHOUT importing this module (cycle break — same inversion as
    // setDelegateAgentProvider). The tool path always runs inside an agent, so
    // this constructor guarantees the factory is set before any research tool
    // fires. Idempotent (last-writer-wins).
    import('./research-worker-provider.js').then(({ setResearchWorkerFactory }) => {
      setResearchWorkerFactory(({ apiKey, baseURL, model, maxRounds }) =>
        runDetached(() => new CodeBuddyAgent(apiKey, baseURL, model, maxRounds)));
    }).catch((e) => { logger.debug('Research-worker factory wire failed (optional)', { error: String(e) }); });

    // Phase (d).21 ship 3 — wake NotificationManager via default sink.
    // Idempotent. Once wired, anyone in the codebase can call notify()
    // / notifyQuick() and it will gate + log + emit on the manager bus.
    import('./proactive/notification-default-sink.js')
      .then(({ wireDefaultNotificationSink }) => wireDefaultNotificationSink())
      .catch((e) => logger.debug('NotificationManager wire failed (optional)', { error: String(e) }));

    // Phase (d).21 ship 4 — wake ProgressTracker via default sink.
    // Idempotent. Logs at 25/50/75/100 thresholds; consumers can attach
    // additional listeners on getProgressTracker() for richer UX.
    import('./planner/progress-default-sink.js')
      .then(({ wireDefaultProgressSink }) => wireDefaultProgressSink())
      .catch((e) => logger.debug('ProgressTracker wire failed (optional)', { error: String(e) }));

    // Boot-time auto-start of HeartbeatEngine when [heartbeat] enabled=true in TOML.
    // The /heartbeat slash command can also start it manually at runtime.
    // Wired for autonomous fleet support (AUTONOMOUS-FLEET-PROTOCOL v0.1).
    import('../config/toml-config.js').then(({ getConfigManager }) => {
      const hbCfg = getConfigManager().getConfig().heartbeat;
      if (!hbCfg?.enabled) return;
      import('../daemon/heartbeat.js').then(({ getHeartbeatEngine }) => {
        // Pass only defined keys (passing undefined would overwrite engine defaults via spread).
        type HBP = Parameters<typeof getHeartbeatEngine>[0];
        const p: HBP = { enabled: true };
        if (hbCfg.interval_minutes !== undefined) p!.intervalMs = hbCfg.interval_minutes * 60 * 1000;
        if (hbCfg.active_hours_start !== undefined) p!.activeHoursStart = hbCfg.active_hours_start;
        if (hbCfg.active_hours_end !== undefined) p!.activeHoursEnd = hbCfg.active_hours_end;
        if (hbCfg.heartbeat_file !== undefined) p!.heartbeatFilePath = hbCfg.heartbeat_file;
        if (hbCfg.suppression_keyword !== undefined) p!.suppressionKeyword = hbCfg.suppression_keyword;
        if (hbCfg.max_consecutive_suppressions !== undefined) p!.maxConsecutiveSuppressions = hbCfg.max_consecutive_suppressions;
        const engine = getHeartbeatEngine(p);
        if (!engine.isRunning()) engine.start();
        logger.info('HeartbeatEngine auto-started from TOML config');
      }).catch((e) => { logger.debug('HeartbeatEngine module load failed (optional)', { error: String(e) }); });
    }).catch((e) => { logger.debug('Heartbeat config check failed (optional)', { error: String(e) }); });

    // Boot-time auto-start of Autonomous Fleet Protocol v0.1 (Phase d.18).
    // Schedules its own setInterval that runs the fleet tick — pull repo,
    // pick task, claim, exec via in-process agent, append worklog, push.
    // Independent of HeartbeatEngine (different concern, different cadence).
    import('../config/toml-config.js').then(({ getConfigManager }) => {
      const af = getConfigManager().getConfig().autonomous_fleet;
      if (!af?.enabled) return;
      if (!af.repo_path || !af.host) {
        logger.warn('autonomous_fleet enabled but repo_path/host not configured — skipping');
        return;
      }
      import('./autonomous/fleet-tick-handler.js').then(({ runFleetTick }) => {
        const intervalMs = (af.interval_minutes ?? clientRuntime.agentDefaults.autoFileIntervalMinutes) * 60 * 1000;
        const fire = (): void => {
          runFleetTick({
            repoPath: af.repo_path!,
            host: af.host!,
            maxTaskMs: af.max_task_ms,
            priorityThreshold: af.priority_threshold ?? 'high',
            llmProvider: af.llm_provider,
          })
            .then((outcome) => logger.info('Autonomous fleet tick result', { outcome }))
            .catch((e) => logger.error('Autonomous fleet tick threw', { error: String(e) }));
        };
        // First tick after a short warm-up so boot stays fast; then on the
        // configured interval. setInterval is fine — runFleetTick never
        // throws and self-bounds via maxTaskMs.
        setTimeout(fire, clientRuntime.agentDefaults.autoFileInitialDelayMs);
        setInterval(fire, intervalMs);
        logger.info('Autonomous fleet tick scheduled', { intervalMs, host: af.host });
      }).catch((e) => logger.debug('autonomous_fleet module load failed (optional)', { error: String(e) }));
    }).catch((e) => logger.debug('autonomous_fleet config check failed (optional)', { error: String(e) }));

    // Boot-time auto-start of DailyResetManager when [daily_reset] enabled=true.
    // The /daily-reset slash command can also start it manually at runtime.
    // Wired via audit OpenClaw heritage findings (2026-05-02).
    import('../config/toml-config.js').then(({ getConfigManager }) => {
      const drCfg = getConfigManager().getConfig().daily_reset;
      if (!drCfg?.enabled) return;
      import('../daemon/daily-reset.js').then(({ getDailyResetManager }) => {
        type DRP = Parameters<typeof getDailyResetManager>[0];
        const p: DRP = { enabled: true };
        if (drCfg.reset_hour !== undefined) p!.resetHour = drCfg.reset_hour;
        if (drCfg.reset_minute !== undefined) p!.resetMinute = drCfg.reset_minute;
        if (drCfg.timezone !== undefined) p!.timezone = drCfg.timezone;
        if (drCfg.post_summary !== undefined) p!.postSummary = drCfg.post_summary;
        if (drCfg.idle_minutes !== undefined) p!.idleMinutes = drCfg.idle_minutes;
        const engine = getDailyResetManager(p);
        engine.start();
        logger.info('DailyResetManager auto-started from TOML config');
      }).catch((e) => { logger.debug('DailyResetManager module load failed (optional)', { error: String(e) }); });
    }).catch((e) => { logger.debug('Daily reset config check failed (optional)', { error: String(e) }); });

    // Boot-time auto-instantiate of the TeamSessionManager when [team_session]
    // enabled=true. The /session slash command can also instantiate it manually
    // at runtime. Wired via audit OpenClaw heritage findings (2026-05-02 — top 1).
    // V0.1 only instantiates the singleton (local-first); WS sync arrives in V0.2.
    import('../config/toml-config.js').then(({ getConfigManager }) => {
      const tsCfg = getConfigManager().getConfig().team_session;
      if (!tsCfg?.enabled) return;
      import('../collaboration/team-session.js').then(({ getTeamSessionManager }) => {
        type TSP = Parameters<typeof getTeamSessionManager>[0];
        const p: TSP = {};
        if (tsCfg.server_url !== undefined) p!.serverUrl = tsCfg.server_url;
        if (tsCfg.enable_encryption !== undefined) p!.enableEncryption = tsCfg.enable_encryption;
        if (tsCfg.encryption_key !== undefined) p!.encryptionKey = tsCfg.encryption_key;
        if (tsCfg.auto_reconnect !== undefined) p!.autoReconnect = tsCfg.auto_reconnect;
        if (tsCfg.reconnect_interval !== undefined) p!.reconnectInterval = tsCfg.reconnect_interval;
        if (tsCfg.heartbeat_interval !== undefined) p!.heartbeatInterval = tsCfg.heartbeat_interval;
        if (tsCfg.max_reconnect_attempts !== undefined) p!.maxReconnectAttempts = tsCfg.max_reconnect_attempts;
        getTeamSessionManager(p);
        logger.info('TeamSessionManager auto-instantiated from TOML config');
      }).catch((e) => { logger.debug('TeamSessionManager module load failed (optional)', { error: String(e) }); });
    }).catch((e) => { logger.debug('Team session config check failed (optional)', { error: String(e) }); });

    // Boot-time auto-instantiate of MultiAgentSystem when [multi_agent_system]
    // enabled=true. The /agents slash command can also instantiate it manually
    // at runtime. Wired via audit OpenClaw heritage findings (2026-05-02 — top 4).
    // V0.1: only instantiates the singleton (boot does NOT auto-run a workflow).
    // Uses the endpoint of this session; logs a warning and skips without one.
    import('../config/toml-config.js').then(async ({ getConfigManager }) => {
      const masCfg = getConfigManager().getConfig().multi_agent_system;
      if (!masCfg?.enabled) return;
      try {
        const { requireAuxiliaryEndpoint } = await import('../providers/auxiliary-llm.js');
        const { getMultiAgentSystem } = await import('../agent/multi-agent/multi-agent-system.js');
        const { apiKey, baseURL, model } = runInSession(this, () =>
          requireAuxiliaryEndpoint('agents', { purpose: 'the multi-agent system', ownRoleOnly: true }));
        runInSession(this, () => getMultiAgentSystem(apiKey, baseURL, undefined, model))
          .setSessionToolExecutor((call, extra) => runInSession(this, () => this.toolHandler.executeTool(call, extra)));
        logger.info('MultiAgentSystem auto-instantiated from TOML config', {
          default_strategy: masCfg.default_strategy ?? 'hierarchical',
        });
      } catch (e) {
        logger.warn(`MultiAgentSystem boot skipped: ${e instanceof Error ? e.message : String(e)}`);
      }
    }).catch((e) => { logger.debug('Multi-agent system config check failed (optional)', { error: String(e) }); });

    // Boot-time auto-instantiate of EnhancedCoordinator + SessionRegistry
    // when [multi_agent_system.coordination|sessions].enabled = true (Phase F).
    // Independent of MAS — these can be enabled separately to enable the
    // /agents metrics / /agents conflicts / /agents sessions slash actions
    // and to populate the SessionRegistry that the Phase E session_* tools depend on.
    import('../config/toml-config.js').then(({ getConfigManager }) => {
      const cfg = getConfigManager().getConfig().multi_agent_system;
      const coordCfg = cfg?.coordination;
      const sessCfg = cfg?.sessions;

      if (coordCfg?.enabled) {
        import('../agent/multi-agent/enhanced-coordination.js').then(async ({ getEnhancedCoordinator }) => {
          type CC = Parameters<typeof getEnhancedCoordinator>[0];
          const c: CC = {};
          if (coordCfg.enable_adaptive_allocation !== undefined) c!.enableAdaptiveAllocation = coordCfg.enable_adaptive_allocation;
          if (coordCfg.min_assignment_confidence !== undefined) c!.minAssignmentConfidence = coordCfg.min_assignment_confidence;
          if (coordCfg.max_parallel_per_agent !== undefined) c!.maxParallelPerAgent = coordCfg.max_parallel_per_agent;
          if (coordCfg.enable_conflict_resolution !== undefined) c!.enableConflictResolution = coordCfg.enable_conflict_resolution;
          if (coordCfg.conflict_timeout !== undefined) c!.conflictTimeout = coordCfg.conflict_timeout;
          if (coordCfg.enable_learning !== undefined) c!.enableLearning = coordCfg.enable_learning;
          if (coordCfg.history_size !== undefined) c!.historySize = coordCfg.history_size;
          if (coordCfg.checkpoint_interval !== undefined) c!.checkpointInterval = coordCfg.checkpoint_interval;
          if (coordCfg.auto_resolve_enabled !== undefined) c!.autoResolveEnabled = coordCfg.auto_resolve_enabled;
          if (coordCfg.auto_resolve_strategy !== undefined) c!.autoResolveStrategy = coordCfg.auto_resolve_strategy;
          const coordinator = getEnhancedCoordinator(c);
          logger.info('EnhancedCoordinator auto-instantiated from TOML config');

          // Phase N (V0.4.1) — async warm-start from disk if requested.
          // Awaited so logger.info happens after load completes; failure
          // is best-effort (logged inside enablePersistence).
          if (coordCfg.enable_persistence) {
            await coordinator.enablePersistence({
              metricsTtlDays: coordCfg.metrics_ttl_days,
            });
            const savedAt = coordinator.getMetricsSavedAt();
            if (savedAt) {
              logger.info(`EnhancedCoordinator metrics warm-started from disk (savedAt=${savedAt.toISOString()})`);
            }
          }
        }).catch((e) => { logger.debug('EnhancedCoordinator module load failed (optional)', { error: String(e) }); });
      }

      if (sessCfg?.enabled) {
        import('../agent/multi-agent/session-registry.js').then(async ({ getSessionRegistry }) => {
          type SC = Parameters<typeof getSessionRegistry>[0];
          const s: SC = {};
          if (sessCfg.max_sessions !== undefined) s!.maxSessions = sessCfg.max_sessions;
          if (sessCfg.idle_timeout_minutes !== undefined) s!.idleTimeoutMs = sessCfg.idle_timeout_minutes * 60 * 1000;
          const reg = getSessionRegistry(s);
          await reg.start();
          logger.info('SessionRegistry auto-started from TOML config');
          // Phase (d).4 (V0.4.1) — attach session fleet bridge. Listeners are
          // installed unconditionally; the per-emit env gate
          // (CODEBUDDY_FLEET_STREAM=1) decides whether to broadcast. This way
          // toggling at runtime doesn't require re-attaching.
          try {
            const { enableSessionFleetBridge } = await import('../agent/multi-agent/session-fleet-bridge.js');
            enableSessionFleetBridge(reg);
          } catch (err) {
            logger.debug('Session fleet bridge attach skipped (optional)', { error: String(err) });
          }
        }).catch((e) => { logger.debug('SessionRegistry module load failed (optional)', { error: String(e) }); });
      }
    }).catch((e) => { logger.debug('Coordination/sessions config check failed (optional)', { error: String(e) }); });

    // Wire ICM cross-session memory bridge into executor
    import('../memory/icm-bridge.js').then(({ ICMBridge }) => {
      const bridge = new ICMBridge();
      // Initialize once MCP client is available
      if (this.mcpClient) {
        bridge.initialize(this.mcpClient as unknown as import('../memory/icm-bridge.js').MCPToolCaller).catch(err => logger.debug('Optional init failed', { error: String(err) }));
      }
      setICMBridgeProvider(() => bridge);
    }).catch((e) => { logger.debug('ICM bridge module load failed (optional)', { error: String(e) }); });

    // Wire code graph context provider into executor + middleware
    import('../knowledge/code-graph-context-provider.js').then(({ buildCodeGraphContext, warmEmbeddingIndex }) => {
      import('../knowledge/knowledge-graph.js').then(({ getKnowledgeGraph }) => {
        const graph = getKnowledgeGraph();
        setCodeGraphContextProvider((message) => buildCodeGraphContext(graph, message));
        // Pre-warm embedding index in background for semantic fallback
        warmEmbeddingIndex(graph);
        // Wire graph into workflow guard and reasoning middleware
        import('./middleware/workflow-guard.js').then(({ setWorkflowGuardGraphProvider }) => {
          setWorkflowGuardGraphProvider(() => graph);
        }).catch(err => logger.debug('Optional init failed', { error: String(err) }));
        import('./middleware/reasoning-middleware.js').then(({ setReasoningGraphProvider }) => {
          setReasoningGraphProvider(() => graph);
        }).catch(err => logger.debug('Optional init failed', { error: String(err) }));
        // Wire graph into plan tool and fault localizer
        import('../tools/registry/plan-tools.js').then(({ wirePlanToolGraph }) => {
          // The shared graph describes the directory of the process.
          wirePlanToolGraph(graph, process.cwd());
        }).catch(err => logger.debug('Optional init failed', { error: String(err) }));
        if (this.repairCoordinator) {
          try {
            this.repairCoordinator.setFaultLocalizerGraph?.(graph);
          } catch { /* non-critical */ }
        }
      });
    }).catch((e) => { logger.debug('Code graph context provider load failed (optional)', { error: String(e) }); });

    // Wire docs context provider into executor + reasoning middleware
    import('../docs/docs-context-provider.js').then(async ({ getDocsContextProvider }) => {
      const docsProvider = getDocsContextProvider();
      await docsProvider.loadDocsIndex(process.cwd());
      if (docsProvider.isLoaded) {
        const provider = (message: string) => docsProvider.getRelevantContext(message);
        setDocsContextProvider(provider);
        // Also wire into reasoning middleware + workflow guard
        import('./middleware/reasoning-middleware.js').then(({ setReasoningDocsProvider }) => {
          setReasoningDocsProvider(provider);
        }).catch(err => logger.debug('Optional init failed', { error: String(err) }));
        import('./middleware/workflow-guard.js').then(({ setWorkflowGuardDocsProvider }) => {
          setWorkflowGuardDocsProvider(provider);
        }).catch(err => logger.debug('Optional init failed', { error: String(err) }));
        logger.debug('Docs context provider wired into executor + reasoning');
      }
    }).catch(err => logger.debug('Optional init failed', { error: String(err) }));
  }

  private applySkillMatching(message: string): void {
    try {
      // Guard: if the message was already injected by /starter, skip re-matching
      if (message.startsWith('[Starter Pack:')) {
        return;
      }

      // For empty projects, try starter packs first (tag-filtered, lower threshold)
      let match = null;
      const isEmpty = getRepoProfiler().isEmptyProject();
      if (isEmpty) {
        const starterMatch = findStarterPack(message);
        if (starterMatch && starterMatch.confidence >= 0.2) {
          match = starterMatch;
        }
      }

      // Fall back to general skill matching
      if (!match) {
        match = findSkill(message);
        if (match && match.confidence < 0.3) {
          match = null;
        }
      }

      if (match) {
        const unifiedSkill = skillMdToUnified(match.skill);
        let isDisabled = false;
        try {
          const disabledSkills = new Set(
            getSkillsHub()
              .list()
              .filter((s) => s.enabled === false)
              .map((s) => s.name)
          );
          if (disabledSkills.has(unifiedSkill.name)) {
            isDisabled = true;
          }
        } catch {
          // Ignored
        }
        if (match.skill.enabled === false) {
          isDisabled = true;
        }

        if (isDisabled) {
          logger.warn(`Skill matched but was disabled: ${unifiedSkill.name}`);
          this.toolSelectionStrategy.setActiveSkill(null);
          // Also clear any existing skill message
          const existingIdx = this.messages.findIndex(
            m => m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Skill:')
          );
          if (existingIdx >= 0) {
            this.messages.splice(existingIdx, 1);
          }
        } else {
          // Set active skill on the tool selection strategy so required tools are included
          this.toolSelectionStrategy.setActiveSkill(unifiedSkill);

          // Inject skill system prompt into the conversation context
          const skillPrompt = unifiedSkill.systemPrompt || unifiedSkill.description;
          if (skillPrompt) {
            // Find existing skill context message and replace, or insert before the last user message
            const existingIdx = this.messages.findIndex(
              m => m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Skill:')
            );
            const skillMessage = {
              role: 'system' as const,
              content: `[Skill: ${unifiedSkill.name}]\n${skillPrompt}`,
            };

            if (existingIdx >= 0) {
              this.messages[existingIdx] = skillMessage;
            } else {
              // Insert after the main system prompt (index 1)
              const insertIdx = Math.min(1, this.messages.length);
              this.messages.splice(insertIdx, 0, skillMessage);
            }
          }

          logger.debug('Skill matched for query', {
            skill: unifiedSkill.name,
            confidence: match.confidence,
            reason: match.reason,
          });

          try {
            getActiveRunStore()?.appendEvent('skill_selected', {
              skillName: unifiedSkill.name,
              confidence: match.confidence,
              reason: match.reason,
            });
          } catch {
            // Skill usage telemetry is best-effort and must not block a turn.
          }
          recordSkillActivity(unifiedSkill.name, 'use', { source: 'match' });
        }
      } else {
        // No skill matched - clear any previous skill context
        this.toolSelectionStrategy.setActiveSkill(null);
        const existingIdx = this.messages.findIndex(
          m => m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('[Skill:')
        );
        if (existingIdx >= 0) {
          this.messages.splice(existingIdx, 1);
        }
      }
    } catch (error) {
      // Skill matching is best-effort; don't block message processing
      logger.debug('Skill matching failed (non-fatal)', { error: String(error) });
    }
  }

  async processUserMessage(
    message: string,
    options: {
      transientContext?: string;
      relationshipSafety?: boolean;
      surface?: string;
      /** Exact current user utterance when `message` contains a transport preamble. */
      introspectionText?: string;
      /** Rounded `<location_context>` block for this turn only (never stored). */
      locationContext?: string;
      /** Per-request provider output ceiling. */
      maxTokens?: number;
      /** Read-only observer of the turn's streamed events (channel progressive replies). */
      onEvent?: (event: StreamingChunk) => void | Promise<void>;
      /** Transport-owned cancellation; never inferred from model output. */
      signal?: AbortSignal;
    } = {},
  ): Promise<ChatEntry[]> {
    // Published before the first await: abortCurrentOperation() (cron timeout,
    // channel /stop, delegation) must reach a turn that is still preparing.
    const controller = new AbortController();
    this.abortController = controller;
    try {
      return await runInSession(this, () => this.runSequentialTurn(message, options, options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal));
    } finally {
      // A newer overlapping turn keeps its own controller.
      if (this.abortController === controller) this.abortController = null;
    }
  }

  private async runSequentialTurn(
    message: string,
    options: NonNullable<Parameters<CodeBuddyAgent['processUserMessage']>[1]>,
    signal: AbortSignal,
  ): Promise<ChatEntry[]> {
    const turnStartedAt = Date.now();
    const introspectionIntent = classifyLisaIntrospection(
      options.introspectionText ?? message,
    );
    const readOnlySelfInspection =
      introspectionIntent === 'describe' || introspectionIntent === 'inspect';
    // See processUserMessageStream — the system prompt builds async and a
    // first turn must not race it (embedded hosts don't await it themselves).
    await this.systemPromptReady;
    this.syncContextWindow();
    signal.throwIfAborted();

    if (!readOnlySelfInspection) {
      // These global/context services are irrelevant to the deterministic,
      // root-confined self-report and must not observe or influence that turn.
      this.ensureDecisionMemoryProvider();
      this.toolSelectionStrategy.clearCache();
    }

    // Match user query against skill registry
    if (!readOnlySelfInspection) this.applySkillMatching(message);

    // Add user message to conversation
    const userEntry: ChatEntry = {
      type: "user",
      content: message,
      timestamp: new Date(),
    };
    this.chatHistory.push(userEntry);
    this.messages.push({ role: "user", content: message });

    // Trim history to prevent memory bloat
    this.trimHistory();

    const routing = this.prepareTurnRouting(message, readOnlySelfInspection);
    let newEntries: ChatEntry[];
    try {
      const executorArgs = [
        message,
        this.chatHistory,
        this.messages,
        turnStartedAt,
        options.transientContext,
        options.relationshipSafety === true,
        options.surface,
        options.introspectionText,
        options.locationContext,
      ] as const;
      newEntries = options.maxTokens !== undefined
        ? await this.executor.processUserMessage(...executorArgs, options.onEvent, signal, options.maxTokens)
        : await this.executor.processUserMessage(...executorArgs, options.onEvent, signal);
    } finally {
      this.finishTurnRouting(routing);
    }

    // Fire-and-forget Hermes-style post-session learning review (interactive only).
    if (!readOnlySelfInspection) void this.maybeRunBackgroundReview();

    return [userEntry, ...newEntries];
  }

  /**
   * Replace the latest persisted assistant text after a last-mile policy gate.
   * Both projections must change together so a blocked phrase cannot survive
   * in the visible transcript or re-enter a later model turn.
   */
  replaceLastAssistantResponse(expected: string, replacement: string): boolean {
    let chatIndex = -1;
    for (let index = this.chatHistory.length - 1; index >= 0; index -= 1) {
      const entry = this.chatHistory[index];
      if (entry?.type === 'assistant') {
        chatIndex = index;
        break;
      }
    }
    let messageIndex = -1;
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (message?.role === 'assistant') {
        messageIndex = index;
        break;
      }
    }
    if (chatIndex < 0 || messageIndex < 0) return false;
    if (
      this.chatHistory[chatIndex]?.content !== expected ||
      this.messages[messageIndex]?.content !== expected
    ) {
      return false;
    }
    this.chatHistory[chatIndex] = { ...this.chatHistory[chatIndex]!, content: replacement };
    this.messages[messageIndex] = { ...this.messages[messageIndex]!, content: replacement };
    return true;
  }

  /**
   * Record a deterministic response produced by a trusted local companion
   * source (for example a dated prefetch digest) without invoking the LLM.
   * Both projections are updated together so persistence and later follow-ups
   * see exactly what the person received.
   */
  recordTrustedExternalConversationTurn(
    userContent: string,
    assistantContent: string,
  ): boolean {
    const user = userContent.trim();
    const assistant = assistantContent.trim();
    if (!user || !assistant) return false;
    const now = new Date();
    this.chatHistory.push({ type: 'user', content: user, timestamp: now });
    this.chatHistory.push({ type: 'assistant', content: assistant, timestamp: now });
    this.messages.push({ role: 'user', content: user });
    this.messages.push({ role: 'assistant', content: assistant });
    this.trimHistory();
    return true;
  }

  /** Both public entry points resolve and publish the same facade decision. */
  private prepareTurnRouting(message: string, skip: boolean) {
    if (skip || !this.isModelRoutingEnabled()) return { originalModel: null, decision: null };
    const context = this.chatHistory.slice(-5).map(e => e.content)
      .filter((value): value is string => typeof value === 'string');
    const current = this.codebuddyClient.getCurrentModel();
    const decision = this.routingFacade.routeForTurn(message, context, current);
    const originalModel = decision.recommendedModel !== current ? current : null;
    if (originalModel) {
      this.codebuddyClient.setModel(decision.recommendedModel, false);
      this.streamingHandler.setModel(decision.recommendedModel);
    }
    return { originalModel, decision };
  }

  private finishTurnRouting(routing: ReturnType<CodeBuddyAgent['prepareTurnRouting']>): void {
    const { originalModel, decision } = routing;
    if (!decision) return;
    if (originalModel && this.codebuddyClient.getCurrentModel() === decision.recommendedModel) {
      this.codebuddyClient.setModel(originalModel, false);
    }
    const inputTokens = this.tokenCounter.countMessageTokens(this.messages as Parameters<typeof this.tokenCounter.countMessageTokens>[0]);
    this.modelRouter.recordUsage(decision.recommendedModel, inputTokens + (this.streamingHandler.getTokenCount() || 0), decision.estimatedCost);
    if (originalModel) this.streamingHandler.setModel(this.codebuddyClient.getCurrentModel());
  }

  async *processUserMessageStream(
    message: string,
    options: {
      transientContext?: string;
      relationshipSafety?: boolean;
      surface?: string;
      /** Exact current user utterance when `message` contains a transport preamble. */
      introspectionText?: string;
      /** Rounded `<location_context>` block for this turn only (never stored). */
      locationContext?: string;
      /** Per-request provider output ceiling. */
      maxTokens?: number;
    } = {},
  ): AsyncGenerator<StreamingChunk, void, unknown> {
    // Published before the first await, as in processUserMessage().
    const controller = new AbortController();
    this.abortController = controller;
    try {
      yield* streamInSession(this, this.runStreamingTurn(message, options, controller));
    } finally {
      // A newer overlapping turn keeps its own controller.
      if (this.abortController === controller) this.abortController = null;
    }
  }

  private async *runStreamingTurn(
    message: string,
    options: NonNullable<Parameters<CodeBuddyAgent['processUserMessageStream']>[1]>,
    controller: AbortController,
  ): AsyncGenerator<StreamingChunk, void, unknown> {
    const turnStartedAt = Date.now();
    const introspectionIntent = classifyLisaIntrospection(
      options.introspectionText ?? message,
    );
    const readOnlySelfInspection =
      introspectionIntent === 'describe' || introspectionIntent === 'inspect';
    // The system prompt is built ASYNC at construction. The CLI awaits
    // systemPromptReady before its first turn, but embedded hosts (Cowork's
    // engine adapter) did not — a turn fired right after agent creation went
    // to the LLM with NO system message and no settled tool selection
    // (observed live: 23-77 input tokens, "je ne peux pas générer d'image").
    // Await here so every host is covered; resolved-promise cost is ~zero.
    await this.systemPromptReady;
    this.syncContextWindow();
    if (controller.signal.aborted) {
      yield { type: 'content', content: '\n\n[Operation cancelled by user]' };
      yield { type: 'done' };
      return;
    }

    if (!readOnlySelfInspection) {
      // Keep mutable decision/tool context out of deterministic self-reports.
      this.ensureDecisionMemoryProvider();
    }

    if (!readOnlySelfInspection) this.toolSelectionStrategy.clearCache();

    // Match user query against skill registry
    if (!readOnlySelfInspection) this.applySkillMatching(message);

    // Add user message to conversation
    const userEntry: ChatEntry = {
      type: "user",
      content: message,
      timestamp: new Date(),
    };
    this.chatHistory.push(userEntry);
    this.messages.push({ role: "user", content: message });

    // Trim history to prevent memory bloat
    this.trimHistory();

    if (!readOnlySelfInspection) {
      // A local deterministic report makes no provider request, so predicting
      // or warning about provider cost would be both wasteful and false.
      const currentModel = this.codebuddyClient.getCurrentModel();
      const prediction = this.costPredictor.predict(
        this.messages as Array<{ role: string; content: string }>,
        currentModel
      );
      logger.debug('Cost prediction', {
        model: prediction.model,
        estimatedCost: `$${prediction.estimatedCost.toFixed(6)}`,
        estimatedInputTokens: prediction.estimatedInputTokens,
        estimatedOutputTokens: prediction.estimatedOutputTokens,
        confidence: prediction.confidence,
      });

      // Warn if predicted cost would exceed remaining budget
      const remainingBudget = this.sessionCostLimit - this.sessionCost;
      if (
        this.sessionCostLimit !== Infinity &&
        prediction.estimatedCost > remainingBudget
      ) {
        yield {
          type: 'content',
          content: `\nWarning: Estimated cost ($${prediction.estimatedCost.toFixed(4)}) may exceed remaining budget ($${remainingBudget.toFixed(4)}).\n`,
        };
      }
    }

    const routing = this.prepareTurnRouting(message, readOnlySelfInspection);

    try {
      yield* this.executor.processUserMessageStream(
        message,
        this.chatHistory,
        this.messages,
        controller,
        turnStartedAt,
        options.transientContext,
        options.relationshipSafety === true,
        options.surface,
        options.introspectionText,
        options.locationContext,
        ...(options.maxTokens === undefined ? [] as const : [options.maxTokens] as const),
      );
    } finally {
      this.finishTurnRouting(routing);
    }

    // Fire-and-forget Hermes-style post-session learning review (interactive only).
    if (!readOnlySelfInspection) void this.maybeRunBackgroundReview();
  }

  protected async executeTool(toolCall: CodeBuddyToolCall): Promise<ToolResult> {
    return this.toolHandler.executeTool(toolCall);
  }

  isAutoRepairEnabled(): boolean {
    return this.repairCoordinator.isRepairEnabled();
  }

  setAutoRepair(enabled: boolean): void {
    this.repairCoordinator.setRepairEnabled(enabled);
  }

  async attemptAutoRepair(errorOutput: string, command?: string): Promise<{
    attempted: boolean;
    success: boolean;
    fixes: unknown[];
    message?: string;
  }> {
    return this.repairCoordinator.attemptRepair(errorOutput, command);
  }

  getChatHistory(): ChatEntry[] {
    return super.getChatHistory();
  }

  /** Snapshot only mutable conversation state for HTTP session swapping. */
  exportConversationState(): {
    messages: CodeBuddyMessage[];
    chatHistory: ChatEntry[];
    sessionCost: number;
    routingSessionCost: number;
    contextManagerState: import('../context/context-manager-v2.js').ContextManagerConversationState;
    workingDirectory: string;
    workspaceRoot: string;
  } {
    return structuredClone({
      messages: this.historyManager.getMessages(),
      chatHistory: this.historyManager.getChatHistory(),
      sessionCost: this.sessionCost,
      routingSessionCost: this.routingFacade.getSessionCost(),
      contextManagerState: this.contextManager.exportConversationState(),
      workingDirectory: this.toolHandler.getWorkingDirectory(),
      workspaceRoot: this.toolHandler.getSessionWorkspaceRoot(),
    });
  }

  /** Restore a snapshot while the HTTP session mutex is held. */
  importConversationState(state: {
    messages: CodeBuddyMessage[];
    chatHistory: ChatEntry[];
    sessionCost: number;
    routingSessionCost: number;
    contextManagerState: import('../context/context-manager-v2.js').ContextManagerConversationState;
    workingDirectory: string;
    workspaceRoot?: string;
  }): void {
    ConfirmationService.getInstance().beginNewConversation();
    const cloned = structuredClone(state);
    this.historyManager.setMessages(cloned.messages);
    this.historyManager.setChatHistory(cloned.chatHistory);
    this.sessionCost = cloned.sessionCost;
    this.routingFacade.setSessionCost(cloned.routingSessionCost);
    this.contextManager.importConversationState(cloned.contextManagerState);
    this.toolHandler.restoreWorkingDirectory(cloned.workingDirectory, cloned.workspaceRoot);
    this.rebindProjectLimits(cloned.workingDirectory);
    this.promptBuilder.updateConfig({ cwd: cloned.workingDirectory });
    this.promptBuilder.setPersistentMemory(getMemoryManager(undefined, this.memoryBotId, cloned.workingDirectory));
  }

  getCurrentDirectory(): string {
    return this.toolHandler.bash.getCurrentDirectory();
  }

  /**
   * Set the working directory used to scope tool execution contexts. The
   * Cowork embedded engine calls this with the active project's
   * `workspacePath` so `.codebuddy/`-backed tools (`lessons_propose`,
   * `user_model_observe`, …) target the project instead of the Electron
   * process directory. `undefined` restores the `process.cwd()` default.
   */
  setWorkingDirectory(dir: string | undefined): void {
    this.toolHandler.setWorkingDirectory(dir);
    this.rebindProjectLimits(dir || process.cwd());
    this.promptBuilder.updateConfig({ cwd: dir || process.cwd() });
    this.promptBuilder.setPersistentMemory(getMemoryManager(undefined, this.memoryBotId, dir));
  }

  /**
   * Le projet de la session change (reprise, Cowork, restauration HTTP) :
   * [middleware] est relu dans ce projet, une fois par projet. Le même
   * projet n'est pas relu, un fichier modifié en cours de session reste
   * donc sans effet.
   */
  private rebindProjectLimits(dir: string): void {
    const next = projectIdentity(dir);
    if (next === this.limitsDirectory) return;
    this.limitsDirectory = next;
    this.fileMiddlewareLimits = loadExplicitMiddlewareLimits({ cwd: next });
    this.applySessionLimits(this.yoloMode);
  }

  /** Rehydrate chat and LLM history from a persisted session (headless --resume). */
  hydratePersistedSession(session: Session): void {
    ConfirmationService.getInstance().beginNewConversation();
    // Optional: test doubles call this method without an executor.
    this.executor?.resetSessionHandoff();
    const entries = this.sessionStore.convertMessagesToChatEntries(session.messages);
    const nativeTranscript = (this.codebuddyClient?.isAnthropicNative?.() || this.codebuddyClient?.isGemini?.()) && session.model === this.getCurrentModel()
      ? session.messages.at(-1)?.anthropicTranscript
      : undefined;
    const llmMessages = nativeTranscript && Array.isArray(nativeTranscript)
      ? structuredClone(nativeTranscript)
      : restoreSessionHistory(entries);
    this.historyManager.setChatHistory(entries, { trim: false });
    const sealedGemini = this.codebuddyClient?.isGemini?.() === true
      && llmMessages[0]?.role === 'system' && llmMessages[0].anthropic_stable === true;
    if (sealedGemini) {
      // A sealed Gemini transcript owns its system prefix: restore it unchanged.
      this.historyManager.setMessages(llmMessages);
    } else {
      // A native transcript can contain auxiliary system context. It must not
      // displace the live prompt. Tagged primary prompts (or identical legacy
      // copies) are replaced; unrelated system messages remain in order.
      const primary = this.primarySystemPrompt ?? this.messages?.find(m => m.role === 'system');
      const restored = llmMessages.filter(m => m.role !== 'system' ||
        (m.name !== 'codebuddy-system-prompt' && (!primary || m.content !== primary.content)));
      this.historyManager.setMessages([...(primary ? [primary] : []), ...restored]);
    }
    if (session.workingDirectory) {
      this.setWorkingDirectory(session.workingDirectory);
    }
  }

  setSystemPromptAppend(append: string | undefined): void {
    this.systemPromptAppend = append;
  }

  /** Keep periodic persistence from observing a host-buffered assistant draft. */
  suspendTranscriptSnapshots(): void {
    this.transcriptSnapshotSuspensions += 1;
    if (this.transcriptSnapshotSuspensions === 1) {
      this.contextManager.stopPeriodicSnapshot?.();
    }
  }

  /** Resume periodic persistence once every nested draft gate has committed. */
  resumeTranscriptSnapshots(): void {
    if (this.transcriptSnapshotSuspensions <= 0) return;
    this.transcriptSnapshotSuspensions -= 1;
    if (this.transcriptSnapshotSuspensions === 0) {
      this.contextManager.startPeriodicSnapshot?.(
        () => this.historyManager.getMessagesRef(),
        undefined,
        this.toolHandler.getWorkingDirectory(),
      );
    }
  }

  async executeBashCommand(command: string): Promise<ToolResult> {
    return await this.toolHandler.bash.execute(command);
  }

  async executeToolByName(
    name: string,
    parameters: Record<string, unknown> = {},
    executionExtra?: Record<string, unknown>,
  ): Promise<ToolResult> {
    return runInSession(this, () => this.toolHandler.executeTool({
      id: `server_tool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type: 'function',
      function: {
        name,
        arguments: JSON.stringify(parameters),
      },
    }, executionExtra));
  }

  getCurrentModel(): string {
    return this.codebuddyClient.getCurrentModel();
  }

  /**
   * Provider-level billing context derived from the REAL client, so cost
   * classification never relies on the model slug alone. A paid aggregator
   * model such as `deepseek/deepseek-v4.1-flash` served by OpenRouter must not
   * be reported as a flat-fee subscription.
   */
  private getCostBillingContext(): CostBillingContext {
    return {
      subscriptionAuth: this.codebuddyClient.isSubscriptionAuth?.() ?? false,
      localTarget: this.codebuddyClient.isEffectiveTargetLocal?.() ?? false,
    };
  }

  /**
   * Token counters as reported by the PROVIDER for the last completed turn.
   * Returns `undefined` when the provider reported none, so a consumer never
   * mistakes an estimate for a measurement.
   */
  getLastTurnUsage(): { promptTokens: number; completionTokens: number; cost?: number } | undefined {
    return this.lastTurnProviderUsage ? { ...this.lastTurnProviderUsage } : undefined;
  }

  /**
   * Get extended cost information for the current session.
   * Returns metadata about whether the cost is based on provider usage or local estimates,
   * the pricing model used, and billing type.
   */
  getSessionCostExtended(): ExtendedCostInfo {
    const model = this.getCurrentModel();
    const report = this.costTracker.getReport();
    const lastProviderUsage = this.lastTurnProviderUsage;

    this.syncCostBillingContext();
    const details = this.costTracker.calculateCostExtended(report.sessionTokens.input, report.sessionTokens.output, model, 0, lastProviderUsage ?? undefined);
    const { billing, pricing } = details;
    const estimated = this.sessionCostEstimated || details.estimated;

    return {
      total: this.sessionCost,
      estimated,
      pricing,
      billing,
      inputTokens: report.sessionTokens.input,
      outputTokens: report.sessionTokens.output,
      ...(typeof details.apiEquivalentUsd === 'number' ? { apiEquivalentUsd: details.apiEquivalentUsd } : {}),
    };
  }

  override saveCurrentSession(): Promise<void> | void {
    const report = this.costTracker.getReport();
    const sessionTokens = report.sessionTokens ?? { input: 0, output: 0 };
    const currentModel = this.getCurrentModel();
    const model = typeof currentModel === 'string' && currentModel.trim()
      ? currentModel
      : 'unknown';
    const provider = process.env[clientRuntime.agentEnv.codebuddyProvider]?.trim() || inferCostProvider(model);
    const sessionUsage = typeof this.costTracker.getSessionUsage === 'function'
      ? this.costTracker.getSessionUsage()
      : [];
    const turns = sessionUsage.map((row) => ({
      timestamp: row.timestamp.toISOString(),
      ...(row.role ? { costRole: row.role } : {}),
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      costUsd: row.cost,
      model: row.model,
      provider: process.env[clientRuntime.agentEnv.codebuddyProvider]?.trim() || inferCostProvider(row.model),
    }));
    return this.sessionFacade.saveCurrentSession(this.historyManager.getChatHistory(), {
      provider,
      model,
      inputTokens: sessionTokens.input,
      outputTokens: sessionTokens.output,
      totalCost: this.getSessionCost(),
      turns,
    }, (this.codebuddyClient?.isAnthropicNative?.() || this.codebuddyClient?.isGemini?.())
      ? this.historyManager.getMessages() : undefined);
  }

  /**
   * Persist the interactive (TUI) conversation after a completed turn.
   *
   * The headless path creates its session up front and saves once; the TUI
   * used to do neither, so interactive turns never reached the session file
   * and `--resume` had nothing to continue. The first turn with a user message
   * creates the session (named from that message); every later turn rewrites
   * the session from the agent's chat history, which is idempotent: no turn is
   * appended twice. Calls are serialized; `--ephemeral` stores nothing.
   */
  persistInteractiveSession(): Promise<void> {
    this.interactivePersistence = this.interactivePersistence.then(async () => {
      const store = this.sessionStore;
      if (store.isEphemeral()) return;
      const history = this.historyManager.getChatHistory();
      const firstUser = history.find((entry) => entry.type === 'user');
      if (!firstUser) return;
      if (!store.getCurrentSessionId()) {
        const { generateSessionTitle } = await import('../utils/conversation-title.js');
        await store.createSession(await generateSessionTitle(firstUser.content), this.getCurrentModel());
      }
      await this.saveCurrentSession();
    }).catch((error: unknown) => {
      logger.warn('[session] interactive turn not persisted', { error: error instanceof Error ? error.message : String(error) });
    });
    return this.interactivePersistence;
  }

  getCurrentSessionId(): string | null {
    return this.sessionStore.getCurrentSessionId();
  }

  getClient(): CodeBuddyClient {
    return this.codebuddyClient;
  }

  /** Déclare la route réelle du client pour les fonctions annexes de cette session. */
  private publishSessionRoute(): void {
    const client = this.codebuddyClient;
    if (!client?.getApiKey || !client.getBaseURL || !client.getCurrentModel) return;
    publishSessionLlmRoute(this, () => ({
      apiKey: client.getApiKey(),
      baseURL: client.getBaseURL(),
      model: client.getCurrentModel(),
    }));
  }

  setModel(model: string): Promise<void> {
    this.codebuddyClient.setModel(model);
    // Update token counter for new model
    this.tokenCounter.dispose();
    this.tokenCounter = createTokenCounter(model);
    this.streamingHandler.setModel(model);
    // A model change refreshes the window. An explicit file threshold stays:
    // updateConfig would otherwise replace it with min(200000, window).
    const contextPatch: { model: string; autoCompactThreshold?: number } = { model };
    if (this.explicitAutoCompactTokens !== undefined) {
      contextPatch.autoCompactThreshold = this.explicitAutoCompactTokens;
    }
    this.contextManager.updateConfig(contextPatch);
    const client = this.codebuddyClient;
    const pending = this.primeLocalRuntimeContext(model, client.getBaseURL?.(), client.getApiKey?.(), true);
    this.systemPromptReady = Promise.all([this.systemPromptReady, pending]).then(() => undefined);
    return pending;
  }

  /**
   * Probe the model to check if it supports function calling
   * Makes a quick test request with a simple tool
   */
  async probeToolSupport(): Promise<boolean> {
    return this.codebuddyClient.probeToolSupport();
  }

  switchToChatOnlyMode(): void {
    const customInstructions = loadCustomInstructions();
    const chatOnlyPrompt = getChatOnlySystemPrompt(process.cwd(), customInstructions || undefined);

    // Replace the system message
    const firstMessage = this.messages[0];
    if (firstMessage && firstMessage.role === 'system') {
      firstMessage.content = chatOnlyPrompt;
    } else {
      // Insert at the beginning if no system message exists
      this.messages.unshift({
        role: 'system',
        content: chatOnlyPrompt,
      });
    }
  }

  abortCurrentOperation(): void {
    if (this.abortController) {
      this.abortController.abort();
    }
  }

  requestManualCompaction(): void {
    this.contextManager.requestManualCompaction();
  }

  // Clear chat and reset. The saved session is left as it was: the next
  // interactive turn creates a new one instead of overwriting it. Chained on
  // the persistence queue so a save already queued still targets the old id.
  clearChat(): void {
    ConfirmationService.getInstance().beginNewConversation();
    super.clearChat();
    this.codebuddyClient.resetAdvisorConversation?.();
    // A new conversation gets the previous-session handoff on its first turn.
    this.executor?.resetSessionHandoff();
    const store = this.sessionStore;
    // A test double, or a store built before this method existed, must not reject
    // the persistence queue: the rejection is otherwise unhandled and the next
    // save is skipped. detach is a no-op when the conversation was never saved.
    this.interactivePersistence = this.interactivePersistence.then(() => {
      store.detachCurrentSession?.();
    }).catch((error: unknown) => {
      logger.warn('[session] clear did not detach the saved session', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  // Image methods
  async processImage(imagePath: string): Promise<ToolResult> {
    return this.toolHandler.imageTool.processImage({ type: 'file', data: imagePath });
  }

  isImageFile(filePath: string): boolean {
    return this.toolHandler.imageTool.isImage(filePath);
  }

  // RAG Tool Selection methods

  /**
   * Enable or disable RAG-based tool selection
   *
   * When enabled, only semantically relevant tools are sent to the LLM,
   * reducing prompt bloat and improving tool selection accuracy.
   *
   * @param enabled - Whether to enable RAG tool selection
   */
  setRAGToolSelection(enabled: boolean): void {
    this.useRAGToolSelection = enabled;
    this.toolSelectionStrategy.updateConfig({ useRAG: enabled });
  }

  /**
   * Check if RAG tool selection is enabled
   */
  isRAGToolSelectionEnabled(): boolean {
    return this.useRAGToolSelection;
  }

  /**
   * Get the last tool selection result
   *
   * Contains information about which tools were selected,
   * their scores, and token savings.
   */
  getLastToolSelection(): ToolSelectionResult | null {
    return this.toolSelectionStrategy.getLastSelection();
  }

  /**
   * Get a formatted summary of the last tool selection
   */
  formatToolSelectionStats(): string {
    return this.toolSelectionStrategy.formatLastSelectionStats();
  }

  /**
   * Classify a query to understand what types of tools might be needed
   */
  classifyUserQuery(query: string) {
    return this.toolSelectionStrategy.classifyQuery(query);
  }

  /**
   * Get tool selection metrics (success rates, missed tools, etc.)
   */
  getToolSelectionMetrics() {
    return this.toolSelectionStrategy.getSelectionMetrics();
  }

  /**
   * Format tool selection metrics as a readable string
   */
  formatToolSelectionMetrics(): string {
    return this.toolSelectionStrategy.formatSelectionMetrics();
  }

  /**
   * Get most frequently missed tools for debugging
   */
  getMostMissedTools(limit: number = clientRuntime.diagnostics.missedToolLimit) {
    return this.toolSelectionStrategy.getMostMissedTools(limit);
  }

  /**
   * Reset tool selection metrics
   */
  resetToolSelectionMetrics(): void {
    this.toolSelectionStrategy.resetMetrics();
  }

  /**
   * Get cache statistics
   */
  getCacheStats() {
    return this.toolSelectionStrategy.getCacheStats();
  }

  /**
   * Clear all caches
   */
  clearCaches(): void {
    this.toolSelectionStrategy.clearAllCaches();
  }

  // Parallel Tool Execution methods

  /**
   * Enable or disable parallel tool execution
   *
   * When enabled, multiple read-only tool calls (view_file, search, web_search, etc.)
   * will be executed in parallel for faster response times.
   *
   * Write operations are automatically serialized to prevent conflicts.
   *
   * @param enabled - Whether to enable parallel tool execution
   */
  setParallelToolExecution(enabled: boolean): void {
    this.parallelToolExecution = enabled;
  }

  /**
   * Enable or disable self-healing for bash commands
   *
   * When enabled, failed bash commands will attempt automatic remediation.
   * When disabled (via --no-self-heal flag), commands fail without auto-fix attempts.
   *
   * @param enabled - Whether to enable self-healing
   */
  setSelfHealing(enabled: boolean): void {
    this.toolHandler.bash.setSelfHealing(enabled);
  }

  /**
   * Add context files content to the agent's message history.
   * Inserted as a system message after the main system prompt.
   */
  addSystemContext(contextContent: string): void {
    const systemIdx = this.messages.findIndex(m => m.role === 'system');
    const insertAt = systemIdx >= 0 ? systemIdx + 1 : 0;
    this.messages.splice(insertAt, 0, {
      role: 'system',
      content: contextContent,
    });
  }

  /**
   * Check if self-healing is enabled for bash commands
   */
  isSelfHealingEnabled(): boolean {
    return this.toolHandler.bash.isSelfHealingEnabled();
  }

  /**
   * Set a custom system prompt (for custom agents)
   *
   * This replaces the current system prompt with a custom one.
   * Used by --agent flag to load custom agent configurations.
   *
   * @param prompt - The custom system prompt content
   */
  setSystemPrompt(prompt: string): void {
    this.customSystemPromptOverride = prompt;
    this.installPrimarySystemPrompt(prompt);
  }

  /**
   * Get the current system prompt
   */
  getSystemPrompt(): string | null {
    const systemMessage = this.messages.find(m => m.role === 'system');
    return systemMessage?.content as string || null;
  }

  /**
   * Check if parallel tool execution is enabled
   */
  isParallelToolExecutionEnabled(): boolean {
    return this.parallelToolExecution;
  }

  // YOLO Mode methods

  /**
   * Enable or disable YOLO mode
   *
   * YOLO mode enables full autonomy with:
   * - 400 max tool rounds (vs 50 in normal mode)
   * - $100 default session cost limit, configurable up to $1,000
   * - Aggressive system prompt for autonomous operation
   *
   * @param enabled - Whether to enable YOLO mode
   */
  /**
   * Applique [middleware] sans prendre les défauts du schéma pour des choix.
   * L'argument du constructeur et --max-price passent avant le fichier.
   */
  /** Desktop override. Validated with the same hard cap as CLI limits. */
  private sessionCostOverrideUsd?: number;

  setSessionCostOverride(maxCostUsd?: number): void {
    this.sessionCostOverrideUsd = maxCostUsd !== undefined && Number.isFinite(maxCostUsd) && maxCostUsd >= 0
      ? maxCostUsd : undefined;
    this.applySessionLimits(this.yoloMode);
  }

  private applySessionLimits(yolo: boolean): void {
    const cliPrice = readCliFlagValue(process.argv, '--max-price');
    const cliMaxCost = cliPrice === undefined ? undefined : Number(cliPrice);
    const envText = process.env[clientRuntime.agentEnv.maxCost];
    const envMaxCost = envText === undefined || envText.trim() === '' ? undefined : Number(envText);
    const resolved = resolveSessionLimits({
      cliMaxToolRounds: this.callerMaxToolRounds,
      cliMaxCost: this.sessionCostOverrideUsd ?? (cliMaxCost !== undefined && Number.isFinite(cliMaxCost) ? cliMaxCost : undefined),
      envMaxCost: envMaxCost !== undefined && Number.isFinite(envMaxCost) ? envMaxCost : undefined,
      toml: this.fileMiddlewareLimits,
      yolo,
    });
    this.maxToolRounds = resolved.maxToolRounds;
    this.sessionCostLimit = resolved.sessionCostUsd;
    this.turnWarningRatio = resolved.turnWarningRatio;
    this.costWarningRatio = resolved.costWarningRatio;
    const hadExplicitCompact = this.explicitAutoCompactTokens !== undefined;
    this.explicitAutoCompactTokens = resolved.autoCompactTokens;
    if (!this.contextManager) return;
    if (this.explicitAutoCompactTokens !== undefined) {
      this.contextManager.updateConfig({ autoCompactThreshold: this.explicitAutoCompactTokens });
    } else if (hadExplicitCompact) {
      // Le nouveau projet n'écrit plus de seuil : retour au seuil historique.
      const window = this.contextManager.getConfig().maxContextTokens;
      this.contextManager.updateConfig({ autoCompactThreshold: Math.min(clientRuntime.agentDefaults.autoCompactTokens, window) });
    }
  }

  setYoloMode(enabled: boolean): void {
    if (enabled && isPermissionBypassDisabled()) return;
    this.yoloMode = enabled;
    this.applySessionLimits(enabled);

    // Update prompt builder config
    this.promptBuilder.updateConfig({ yoloMode: enabled });

    // Update system prompt for new mode — track readiness
    const customInstructions = loadCustomInstructions();

    this.systemPromptReady = (async () => {
      const systemPrompt = this.applyRuntimeSystemPromptAppend(
        await this.promptBuilder.buildSystemPrompt(undefined, this.getCurrentModel(), customInstructions)
      );

      this.installPrimarySystemPrompt(systemPrompt);
    })().catch(error => {
      logger.error("Failed to update system prompt for YOLO mode", error as Error);
    });
  }

  /**
   * Enable auto-observation middleware for the computer-use verify loop.
   * Lazily imports and adds AutoObservationMiddleware to the executor's pipeline.
   * Called automatically when a profile with metadata.enableAutoObservation is active.
   */
  async enableAutoObservation(config?: Partial<import('./middleware/auto-observation.js').AutoObservationConfig>): Promise<void> {
    // Ensure the executor has a middleware pipeline
    if (!this.executor.getMiddlewarePipeline()) {
      const { MiddlewarePipeline } = await import('./middleware/index.js');
      this.executor.setMiddlewarePipeline(new MiddlewarePipeline());
    }

    // Lazily import and add the middleware
    try {
      const { AutoObservationMiddleware } = await import('./middleware/auto-observation.js');
      const pipeline = this.executor.getMiddlewarePipeline();
      if (!pipeline) return;
      // Don't add if already present
      if (pipeline.getMiddlewareNames().includes('auto-observation')) return;
      pipeline.use(new AutoObservationMiddleware(config));
      logger.info('Auto-observation middleware enabled');
    } catch (err) {
      logger.error('Failed to enable auto-observation middleware', err as Error);
    }
  }

  /**
   * Opt this agent into the Hermes-style post-session background self-learning
   * review. Set ONLY by the interactive entrypoint so cron/headless/sub-agent
   * agents never trigger a review (recursion + cost safety). The review itself
   * is additionally gated by the `CODEBUDDY_LEARNING_BACKGROUND_REVIEW` env flag.
   */
  enableBackgroundReview(): void {
    this.backgroundReviewEnabled = true;
  }

  /**
   * Fire a one-shot restricted-toolset learning review over the recent
   * transcript. Fire-and-forget: callers do NOT await it on the response path.
   * No-ops unless opted in (interactive flag) AND the env flag is on AND we are
   * not already inside a review (sentinel), so a review can never recurse.
   */
  private async maybeRunBackgroundReview(): Promise<void> {
    // Wrap everything: this is invoked fire-and-forget, so an unhandled rejection
    // here (including a dynamic-import failure) must never escape.
    try {
      // Snapshot the recent transcript synchronously before any async work.
      const transcript = this.chatHistory.slice(-20).map((entry) => ({
        role: typeof entry.type === 'string' ? entry.type : 'assistant',
        content: typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content ?? ''),
      }));

      const { shouldTriggerBackgroundReview, runBackgroundReview } = await import(
        './learning/background-review-agent.js'
      );
      if (
        !shouldTriggerBackgroundReview({
          interactiveOptIn: this.backgroundReviewEnabled,
          envFlag: process.env[clientRuntime.agentEnv.codebuddyLearningBackgroundReview],
          sentinel: process.env[clientRuntime.agentEnv.codebuddyBackgroundReview],
          transcriptLength: transcript.length,
        })
      ) {
        return;
      }

      type ReviewClient = import('./learning/background-review-agent.js').BackgroundReviewClient;
      const result = await runBackgroundReview({
        client: this.codebuddyClient as unknown as ReviewClient,
        transcript,
        mode: 'combined',
        workDir: this.getCurrentDirectory(),
      });
      if (!result.skipped && result.summary) {
        logger.info(`[background-review] ${result.summary}`);
      }
    } catch (err) {
      logger.debug('[background-review] post-session review failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Record cost for current request
   * @param inputTokens - Number of input tokens (local estimate)
   * @param outputTokens - Number of output tokens (local estimate)
   * @param providerUsage - Optional provider-reported usage (takes precedence over local estimates)
   */
  private syncCostBillingContext(): void {
    this.costTracker.setBillingContext({
      // An injected model client (MCP server, tests) may omit both probes.
      local: this.codebuddyClient.isEffectiveTargetLocal?.() ?? false,
      subscription: this.codebuddyClient.isSubscriptionAuth?.() ?? false,
    });
  }

  getAdvisorCostBreakdown(): { executor: number; advisor: number } | undefined {
    const rows = this.costTracker.getSessionUsage();
    if (!rows.some(row => row.role === 'advisor')) return undefined;
    return rows.reduce((sum, row) => {
      sum[row.role === 'advisor' ? 'advisor' : 'executor'] += row.cost;
      return sum;
    }, { executor: 0, advisor: 0 });
  }

  private recordAdvisorCost(part: import('../codebuddy/providers/anthropic-advisor.js').AdvisorCostPart): number {
    const row = this.costTracker.recordUsage(part.promptTokens, part.completionTokens, part.model,
      { localTarget: false, subscriptionAuth: false }, { ...part, reportedCostUsd: part.cost });
    this.sessionCost += row.cost;
    this.routingFacade?.addSessionCost(row.cost);
    return row.cost;
  }

  private async chatForSubagent(...args: Parameters<SubagentClient['chat']>): Promise<CodeBuddyResponse> {
    if (this.isSessionCostLimitReached()) {
      throw new Error('Session cost limit reached before the next subagent request.');
    }

    const response = await this.codebuddyClient.chat(...args);
    const usage = response.usage;
    if (usage) {
      this.recordSessionCost(usage.prompt_tokens, usage.completion_tokens, {
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? usage.cache_read_input_tokens,
        reportedCostUsd: usage.cost,
        costParts: usage.costParts,
      });
    } else {
      const input = this.tokenCounter.countMessageTokens(
        args[0].map(message => ({ ...message, content: message.content ?? null })),
      );
      const output = response.choices.reduce((tokens, choice) =>
        tokens + this.tokenCounter.countTokens(JSON.stringify(choice.message)), 0);
      this.recordSessionCost(input, output);
    }
    return response;
  }

  private recordSessionCost(
    inputTokens: number,
    outputTokens: number,
    providerUsage?: ProviderReportedUsage
  ): number {
    if (providerUsage?.costParts?.length) {
      const cost = providerUsage.costParts.reduce((sum, part) => sum + this.recordAdvisorCost(part), 0);
      this.lastTurnProviderUsage = { ...providerUsage, cost };
      return cost;
    }
    const model = this.codebuddyClient.getCurrentModel();
    this.syncCostBillingContext();
    const details = this.costTracker.calculateCostExtended(inputTokens, outputTokens, model, 0, providerUsage);
    const cost = details.total;
    this.sessionCostEstimated ||= details.estimated;
    this.sessionCost += cost;
    this.routingFacade?.addSessionCost(cost);

    // Record usage with effective tokens (provider if available, otherwise local estimate)
    const effectiveInput = providerUsage?.promptTokens ?? inputTokens;
    const effectiveOutput = providerUsage?.completionTokens ?? outputTokens;
    this.costTracker.recordUsage(effectiveInput, effectiveOutput, model, providerUsage);

    // Store provider usage for extended cost info retrieval
    if (providerUsage) {
      this.lastTurnProviderUsage = { ...providerUsage };
    }

    const activeRun = getActiveRunStore();
    const runId = activeRun?.getCurrentRunId();
    if (activeRun && runId) {
      const report = this.costTracker.getReport();
      activeRun.updateMetrics(runId, {
        promptTokens: report.sessionTokens.input,
        completionTokens: report.sessionTokens.output,
        totalTokens: report.sessionTokens.input + report.sessionTokens.output,
        totalCost: this.sessionCost,
      });
    }

    // Check budget alerts after recording cost
    if (this.sessionCostLimit !== Infinity) {
      this.budgetAlertManager.check(this.sessionCost, this.sessionCostLimit);
    }
    return cost;
  }

  /**
   * Estimate session cost after hypothetically recording the given tokens.
   * Does NOT mutate state — safe for pre-checks.
   */
  protected override estimateSessionCostAfter(inputTokens: number, outputTokens: number): number {
    const model = this.codebuddyClient.getCurrentModel();
    this.syncCostBillingContext();
    const cost = this.costTracker.calculateCost(inputTokens, outputTokens, model);
    return this.sessionCost + cost;
  }

  /**
   * Format cost status for display
   */
  formatCostStatus(): string {
    const limitStr = this.sessionCostLimit === Infinity
      ? "unlimited"
      : `$${this.sessionCostLimit.toFixed(2)}`;
    const modeStr = this.yoloMode ? "🔥 YOLO" : "🛡️ Safe";

    const unpriced = this.costTracker.modelsWithoutPrice?.() ?? [];
    const session = unpriced.length > 0
      ? `price of ${unpriced.join(', ')} unknown, $${this.sessionCost.toFixed(4)} counted`
      : `$${this.sessionCost.toFixed(4)}`;

    return `${modeStr} | Session: ${session} / ${limitStr} | Rounds: ${this.maxToolRounds} max`;
  }

  // =========================================================================
  // Peer Routing
  // =========================================================================

  /**
   * Apply peer routing configuration to the agent.
   *
   * When a message is resolved to a specific route via the PeerRouter,
   * the resulting RouteAgentConfig can be applied here to override model,
   * system prompt, temperature, and tool constraints for that session.
   *
   * @param config - The route agent config from peer routing resolution
   */
  /**
   * Set the message queue mode (steer/followup/collect)
   */
  setMessageQueueMode(mode: MessageQueueMode): void {
    this.messageQueue.setMode(mode);
  }

  /**
   * Get the message queue instance for external enqueuing
   */
  getMessageQueue(): MessageQueue {
    return this.messageQueue;
  }

  applyPeerRouting(config: RouteAgentConfig): void {
    this.peerRoutingConfig = config;

    // Apply model override
    if (config.model) {
      this.setModel(config.model);
      logger.debug(`Peer routing: model set to ${config.model}`);
    }

    // Apply system prompt override
    if (config.systemPrompt) {
      this.setSystemPrompt(config.systemPrompt);
      logger.debug('Peer routing: system prompt overridden');
    }

    // Apply max tool rounds
    if (config.maxToolRounds !== undefined) {
      this.maxToolRounds = config.maxToolRounds;
      // Rang d'une option de construction : /yolo ou un changement de projet ne l'effacent pas.
      if (Number.isFinite(config.maxToolRounds) && config.maxToolRounds > 0) {
        this.callerMaxToolRounds = config.maxToolRounds;
      }
      logger.debug(`Peer routing: max tool rounds set to ${config.maxToolRounds}`);
    }

    this.emit('peer-routing:applied', config);
  }

  /**
   * Get the currently applied peer routing configuration.
   *
   * @returns The current peer routing config, or null if none is applied
   */
  getPeerRoutingConfig(): RouteAgentConfig | null {
    return this.peerRoutingConfig;
  }

  /**
   * Clear peer routing configuration, reverting to defaults.
   */
  clearPeerRouting(): void {
    this.peerRoutingConfig = null;
    this.emit('peer-routing:cleared');
  }

  /**
   * Check if a message should be forwarded to a different agent
   * based on the peer routing config.
   *
   * @returns The target agent ID if message should be forwarded, null otherwise
   */
  shouldForwardToAgent(): string | null {
    if (!this.peerRoutingConfig?.agentId) {
      return null;
    }
    return this.peerRoutingConfig.agentId;
  }

  // =========================================================================
  // Task Planning (Phase 4 - Iteration 2)
  // =========================================================================

  /**
   * Check if a request is complex enough to warrant planning
   */
  async needsPlanning(request: string): Promise<boolean> {
    const { TaskPlanner } = await import('./planner/index.js');
    const planner = new TaskPlanner();
    return planner.needsPlanning(request);
  }

  /**
   * Execute a complex request via task planning and DAG execution
   */
  async executePlan(request: string): Promise<ChatEntry[]> {
    const { TaskPlanner, TaskGraph, DelegationEngine } = await import('./planner/index.js');
    const { ProgressTracker } = await import('./planner/progress-tracker.js');

    const planner = new TaskPlanner();
    const decompose = async (prompt: string): Promise<string> => {
      const entries = await this.processUserMessage(prompt);
      return entries.filter(e => e.type === 'assistant').map(e => e.content).join('\n');
    };
    const plan = await planner.createPlan(request, decompose);

    const graph = new TaskGraph(plan.tasks);
    const tracker = new ProgressTracker();
    tracker.start(plan.tasks.length);
    const delegationEngine = new DelegationEngine();
    const entries: ChatEntry[] = [];

    const _result = await graph.execute(async (task) => {
      tracker.update(task.id, 'running');
      const progress = tracker.getProgress();
      this.emit('plan:progress', {
        taskId: task.id,
        status: 'running',
        total: progress.total,
        completed: progress.completed,
      });

      try {
        delegationEngine.matchSubagent(task);
        const agentResult = await this.processUserMessage(task.description);
        entries.push(...agentResult);

        tracker.update(task.id, 'completed');
        return { success: true, output: agentResult.map(e => e.content).join('\n'), duration: 0 };
      } catch (error) {
        tracker.update(task.id, 'failed');
        return { success: false, output: String(error), duration: 0 };
      }
    });

    return entries;
  }

  // =========================================================================
  // Orchestration (Phase 4 - Iteration 5)
  // =========================================================================

  /**
   * Check if a request needs multi-agent orchestration
   */
  needsOrchestration(request: string): boolean {
    const keywords = [
      'and also', 'while also', 'in parallel',
      'simultaneously', 'at the same time',
      'review and fix', 'test and deploy',
      'refactor and test', 'build and test',
    ];
    const lower = request.toLowerCase();
    const matchCount = keywords.filter(k => lower.includes(k)).length;
    // Also check for multiple distinct actions (3+ verbs)
    const verbs = lower.match(/\b(create|fix|update|test|deploy|review|refactor|build|add|remove|delete|install|run|check)\b/g);
    return matchCount >= 1 || (verbs ? new Set(verbs).size >= 3 : false);
  }

  /**
   * Handle a canvas event from the A2UI server.
   * Converts the event into a user message and processes it through the agent.
   */
  async onCanvasEvent(event: {
    surfaceId: string;
    componentId?: string;
    name: string;
    context?: Record<string, unknown>;
  }): Promise<void> {
    const message = `[Canvas Event] ${event.name} on component "${event.componentId || 'unknown'}" in surface "${event.surfaceId}"${event.context ? `: ${JSON.stringify(event.context)}` : ''}`;
    try {
      await this.processUserMessage(message);
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Add a message to the agent's conversation history.
   * Used by the desktop engine adapter to restore session context
   * when creating a new agent for an existing session.
   */
  addToHistory(message: { role: 'user' | 'assistant' | 'system'; content: string }): void {
    this.messages.push({ role: message.role, content: message.content });
    if (message.role === 'user') {
      this.chatHistory.push({
        type: 'user',
        content: message.content,
        timestamp: new Date(),
      });
    } else if (message.role === 'assistant') {
      this.chatHistory.push({
        type: 'assistant',
        content: message.content,
        timestamp: new Date(),
      });
    }
  }

  /**
   * Remove only the forwarding listeners this instance attached (the
   * RepairCoordinator is a process-wide singleton: other listeners stay).
   */
  private detachInstanceListeners(): void {
    const { start, success, failed, error } = this.repairListeners;
    if (start) {
      this.repairCoordinator.off('repair:start', start);
      if (success) this.repairCoordinator.off('repair:success', success);
      if (failed) this.repairCoordinator.off('repair:failed', failed);
      if (error) this.repairCoordinator.off('repair:error', error);
    }
    if (this._budgetAlertListener) {
      this.budgetAlertManager.off('alert', this._budgetAlertListener);
      this._budgetAlertListener = undefined;
    }
  }

  /**
   * Release what this instance holds in process-wide objects, WITHOUT the
   * global side effects of `dispose()` (no SessionEnd hook, no session
   * learning, no reset of the shared ContextEngine provider, no disposal of
   * the RepairCoordinator / EnhancedMemory singletons). Meant for short-lived
   * agents in a long-running process (cron daemon) where other agents may run
   * concurrently. Idempotent.
   */
  releaseInstanceResources(): void {
    this.detachInstanceListeners();
    this.contextManager.stopPeriodicSnapshot?.();
    releaseSessionLlmRoute(this);
  }

  /**
   * Clean up all resources
   * Should be called when the agent is no longer needed
   */
  dispose(options: { skipSessionLearning?: boolean } = {}): void {
    // The session's directory, not process.cwd(): Cowork, MCP and the builtin
    // `cd` never chdir, and the next turn reads HANDOFF.md from this one.
    const sessionDir = this.toolHandler.getWorkingDirectory() || process.cwd();
    // Fire SessionEnd user hook (non-blocking). Shutdown errors should be
    // visible (warn, not debug) — silent debug logs masked prior bugs.
    getUserHooksManager(sessionDir).executeHooks('SessionEnd', {}).catch(
      (err) => logger.warn(`[user-hooks] SessionEnd error: ${err instanceof Error ? err.message : String(err)}`)
    );
    const headlessProcess =
      process.env[clientRuntime.agentEnv.codebuddyHeadless] === 'true' ||
      process.env[clientRuntime.agentEnv.codebuddyHeadless] === '1';
    const skipAsyncSessionLearning =
      options.skipSessionLearning === true || headlessProcess;

    if (!skipAsyncSessionLearning && isFeatureEnabled('USER_MODEL_DIALECTIC_ON_SESSION_END')) {
      const chatHistory = this.historyManager.getChatHistory();
      if (chatHistory && chatHistory.length > 0) {
        import('../memory/user-model.js')
          .then(({ runUserDialecticInference }) => {
            return runUserDialecticInference(chatHistory, sessionDir, this.codebuddyClient);
          })
          .then((proposed) => {
            if (proposed.length > 0) {
              logger.info(`[user-model] Auto dialectic inference proposed ${proposed.length} new preference(s).`);
            }
          })
          .catch((err) => {
            logger.debug('[user-model] Dialectic session-end inference failed', { error: String(err) });
          });
      }
    }
    // WS3-T1 — session-end flush: handoff + review-gated lesson candidates.
    // Fire-and-forget like the dialectic above; callers that need the flush
    // to complete before process exit await runSessionEndFlush directly.
    if (!skipAsyncSessionLearning) {
      const chatHistory = this.historyManager.getChatHistory();
      if (chatHistory && chatHistory.length > 0) {
        import('./session-end-flush.js')
          .then(({ runSessionEndFlush }) =>
            runSessionEndFlush({ chatHistory, client: this.codebuddyClient, workDir: sessionDir }),
          )
          .catch((err) => {
            logger.debug('[session-end-flush] dispose-path flush failed', { error: String(err) });
          });
      }
    }
    this.detachInstanceListeners();
    // Release the ContextEngine provider to avoid retaining this agent instance
    // via the agent-tools module-level closure.
    import('./multi-agent/agent-tools.js').then(({ setContextEngineProvider }) => {
      setContextEngineProvider(() => null);
    }).catch(err => {
      logger.warn('Failed to release ContextEngine provider on dispose', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this.contextManager.stopPeriodicSnapshot?.();
    this.peerRoutingConfig = null;
    releaseSessionLlmRoute(this);
    super.dispose();
    if (headlessProcess) {
      cleanupHeadlessSingletonWatchers();
    }
  }
}

registerCronAgentFactory((apiKey, baseURL, model, maxToolRounds, useRag) =>
  runDetached(() => new CodeBuddyAgent(apiKey, baseURL, model, maxToolRounds, useRag,
    undefined, undefined, undefined, undefined, { enableFallbacks: false })),
);

function cleanupHeadlessSingletonWatchers(): void {
  for (const cleanup of [
    resetSkillRegistry,
    resetIdentityManager,
    resetPersonaManager,
    resetEnhancedMemory,
    resetPluginMarketplace,
  ]) {
    try {
      cleanup();
    } catch (error) {
      logger.debug('Headless watcher cleanup skipped', { error: String(error) });
    }
  }
}
