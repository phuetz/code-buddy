import { BeforeSendError } from '../../providers/model-egress.js';
import { fallbackData } from '../../config/model-fallbacks.js';
import { newToolCallId } from '../../utils/tool-call-id.js';
import { CLIENT_RUNTIME as clientRuntime } from '../../config/client-runtime.js';
import { getAdvisorSettings } from '../../config/advisor-config.js';
import { traceVoiceLatency } from '../../sensory/voice-latency.js';
import { prepareAnthropicSystem, prepareCompatibleSystem } from './anthropic-session-context.js';
import { getAnthropicCapabilities } from '../../config/model-tools.js';
import type { StableDynamicSplit } from '../../optimization/cache-breakpoints.js';
import { bindFactsMemorySession } from '../../memory/facts-memory.js';
import { bindUserDataScope, createUserDataScope, isCodingDataScope, userDataToolRefusal } from '../../security/user-data-scope.js';
import { catalogMetadataFor } from '../../tools/metadata.js';
/**
 * Agent Executor Module
 *
 * Implements the core agentic loop for processing user messages,
 * both sequential and streaming. Handles tool execution rounds,
 * token counting, cost tracking, and context management.
 *
 * @module agent/execution
 */

import { BoundedOutput } from '../../utils/bounded-output.js';
import {
  ARTIFACT_REPAIR_TOOLS, requestedArtifacts, incompleteArtifacts, artifactRepairMessage, artifactNotProducedNotice, cancelledDelay,
  PERSISTENT_MEMORY_WRITE_TOOLS, isConversationOnlyMemory,
} from './artifact-completion.js';
import { CodeBuddyClient, CodeBuddyMessage, CodeBuddyToolCall } from "../../codebuddy/client.js";
import { resolveFirstTokenStallTimeoutMs, resolveInterChunkStallTimeoutMs, withStallGuard } from "../../utils/stream-stall-guard.js";
import { startHeadlessPromptProgress } from "../../cli/headless-prompt-progress.js";
import {
  HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE,
  HEADLESS_LOCAL_COMPACT_MAX_TOOLS,
  capCompactToolList,
  isHeadlessLocalPromptCompact,
  isLocalLlmProvider,
} from "../../config/headless-local-prompt.js";
import { getImplementationTestLock } from "../../security/implementation-test-lock.js";
import { ChatEntry, StreamingChunk } from "../types.js";
import type { ToolResult } from '../../types/index.js';
import type { LessonItem } from '../lessons-tracker.js';
import { refusalFeedback } from '../../utils/refusal-feedback.js';
import { ActionRefusalGuard, refusedAction } from '../../security/action-decision.js';
import { appendDesktopObservation, desktopScreenshot } from './desktop-observation.js';
import { ToolHandler, normalizeHallucinatedLocalToolCall } from "../tool-handler.js";
import { ToolSelectionStrategy, mergeAlwaysInclude, requiredToolsForQuery } from "./tool-selection-strategy.js";
import { StreamingHandler, RawStreamingChunk } from "../streaming/index.js";
import { steeringMessage } from '../../context/turn-boundary.js';
import { ContextCompactionError, ContextManagerV2 } from "../../context/context-manager-v2.js";
import { TokenCounter } from "../../utils/token-counter.js";
import { logger } from "../../utils/logger.js";
import { getDiagnosticLogPath } from '../../utils/log-path.js';
import { agentRecoveryDefaults } from '../../config/agent-recovery.js';
import { getErrorMessage } from "../../errors/index.js";
import { sanitizeToolResult } from "../../utils/sanitize.js";
import {
  prepareTurnMessages,
  compactTurnMessagesInPlace,
  injectInitialContext,
  injectNextRoundContext,
  lessonErrorQuery,
  runJitContextDiscovery,
  sanitizeAssistantOutput,
} from "./context-pipeline.js";
import { extractYieldChildId, processYieldSignal } from "./yield-coordinator.js";
import { splitVolatileSuffix } from "../../prompts/cache-stable-prefix.js";
import {
  appendEnvironmentFromVolatile,
  appendMemoryIfChanged,
  sealAppendOnlyTranscript,
} from "../../prompts/append-only-context.js";
import {
  runPreToolUseHook,
  pushBlockedToolMessage,
  runPostToolUseHook,
  recordToolMetric,
  emitFleetToolStarted,
  emitFleetToolCompleted,
} from "./tool-hooks.js";
import {
  extractTerminateMessage,
  extractSignalMessage,
  INTERACTIVE_SHELL_SIGNAL,
  PLAN_APPROVAL_SIGNAL,
} from "./turn-signals.js";
import {
  applyObservationVariator,
  logYoloCostIfEnabled,
} from "./post-tool-handlers.js";
import type { LaneQueue } from "../../concurrency/lane-queue.js";
import type { MiddlewarePipeline, MiddlewareContext } from "../middleware/index.js";
import { extractEditedFilesFromHistory } from "../middleware/changed-files.js";
import type { MessageQueue } from "../message-queue.js";
import { semanticTruncate } from "../../utils/head-tail-truncation.js";
import { isToolOfferedInCurrentMode } from './mode-tool-filter.js';
import { optimizeToolObservation, outputTokenLimit } from '../../context/tool-observation-optimizer.js';
import { detectExitCode, ensureFailureVisible, exitLabelFromText } from '../../context/failure-view.js';
import { isLmResizerEnabled } from '../../context/lm-resizer-compressor.js';
import { getCurrentProvider } from '../../tools/hooks/default-hooks.js';
import { sanitizeResult as sanitizeResultForProvider } from '../../tools/hooks/result-sanitizer.js';
import { compress as tokenJuice, isTokenJuiceEnabled, JUICE_MIN_CHARS } from "../../context/token-juice.js";
import {
  formatToolResultForRecovery,
  getRestorableCompressor,
} from "../../context/restorable-compression.js";
import { recordCompactionFork } from "../../context/compaction-fork.js";
import { getActiveRunStore } from "../../observability/run-store.js";
import { loadToolLoopGuardOptions, ToolLoopGuard, type ToolLoopDecision } from "./tool-loop-guard.js";
import { beginEconomizerTurn, newEconomizerSession } from "../economizer/runtime.js";
import { economizerEnabled } from "../economizer/config.js";
import { judgeEconomizerLoop, analyzeEconomizerSessions, quotedUsageCost, type EconomizerUsage } from "../economizer/auxiliary.js";
import { StagnationDetector } from "./stagnation-detector.js";
import { getGlobalEventBus } from "../../events/event-bus.js";
import { takeFirstUseHint } from "../../utils/first-use-hints.js";
import { getTurnMetricsRecorder } from '../../observability/turn-metrics.js';
import type { ICMBridge } from "../../memory/icm-bridge.js";
import { shouldCompactBeforeToolExec, estimateToolResultTokens } from "../../context/proactive-compaction.js";
import { formatTokenUsage, estimateCost } from "../../utils/token-display.js";
import type { ProviderReportedUsage } from "../../utils/cost-tracker.js";
import { classifyQuery } from "./query-classifier.js";
import { getModelToolConfig } from "../../config/model-tools.js";
import { getLatencyOptimizer, getStreamingOptimizer } from "../../optimization/latency-optimizer.js";
import { buildTextEmotionalPresenceContext } from "../../companion/reply-augment.js";
import {
  guardRelationshipReply,
  SAFE_RELATIONSHIP_REPAIR,
} from "../../conversation/relationship-safety.js";
import {
  classifyLisaIntrospection,
  guardLisaOperationalSelfInspectionReply,
  isLisaEvolutionRequest,
  isLisaSubjectiveConsciousnessQuestion,
  renderLisaOperationalSelfResponse,
} from '../../identity/lisa-introspection.js';
import type { TimelineToolCall } from '../../sessions/timeline.js';
import { withLlmStreamRetry } from '../../codebuddy/llm-retry.js';
import { getStreamingAdapter } from '../../tools/streaming-adapter.js';
import { notify } from '../proactive/notification-default-sink.js';
import { getProgressTracker } from '../planner/progress-default-sink.js';
import { trackRecentFile } from '../../knowledge/code-graph-context-provider.js';
import { getKnowledgeGraph } from '../../knowledge/knowledge-graph.js';
import { updateGraphForFile } from '../../knowledge/graph-updater.js';
import { resolve as resolvePath } from 'node:path';
import { maybeAutoCommit } from '../../tools/auto-commit.js';
import {
  applyToolOutputMasking,
  expireOldToolResults,
  resolveToolTtlStep,
  pruneImageContent,
} from '../../context/tool-output-masking.js';
import { IncrementalMessageTokenCounter } from './incremental-token-counter.js';
import {
  createOrderedToolBatches, executeBoundedInOrder,
} from './ordered-tool-executor.js';

export interface TimelineTurnData {
  turn: number;
  ts: string;
  role: 'user' | 'assistant';
  text: string;
  toolCalls: TimelineToolCall[];
  filesTouched: string[];
}

/**
 * Tools whose (verbose, prose/HTML) output TokenJuice may losslessly compress before it
 * enters message history. Scoped to web tools on purpose — never structured output the
 * agent parses. See `context/token-juice.ts`.
 */
const JUICE_WEB_TOOLS = new Set(['web_fetch', 'web_search', 'fetch', 'browser_fetch']);

const CONTEXT_MENTION_PATTERN = /@(?:file:|url:|image:|git(?::|\s)|symbol:|search:|web\s|terminal\b)/i;
const FILE_MENTION_CANDIDATE_PATTERN = /(?:^|\s)@[^\s@]+/;
interface PreprocessedUserMessage {
  message: string;
  fileMentionContextBlocks: CodeBuddyMessage[];
  fileMentionUserNotices: string[];
}

const RELATIONSHIP_OUTBOUND_TOOLS = new Set([
  'send_message',
  'reply',
  'broadcast',
  'slack_send',
  'discord_send',
  'telegram_send',
  'email_send',
  'notification',
  'notify',
  'send_notification',
  'yb_send_dm',
  'feishu_drive_reply_comment',
  'feishu_drive_add_comment',
  'sessions_send',
]);

const RELATIONSHIP_INTERACTIVE_TOOLS = new Set(['ask_human', 'ask_user_question']);
const RELATIONSHIP_BLOCK_MARKER = '__codebuddyRelationshipSafetyBlocked';
const SAFE_INTERACTIVE_QUESTION = 'Peux-tu préciser ce que tu souhaites faire ensuite ?';
const SAFE_TOOL_RESULT = 'Résultat traité en interne par Lisa.';
const MAX_PARALLEL_TOOL_CALLS = 5;

interface ToolExecutionOutcome {
  result?: ToolResult;
  blockedContent?: string;
  startedAt: number;
  streamChunks: string[];
}

const OPERATION_CANCELLED = '[Operation cancelled by user]';

function abortedToolResult(startedAt: number): ToolResult {
  const elapsedSeconds = Math.max(0, Date.now() - startedAt) / 1000;
  return {
    success: false,
    error: `aborted by user after ${elapsedSeconds.toFixed(1)}s`,
  };
}

const STREAMING_TOOLS = new Set(['bash', 'reason', 'generate_document', 'code_exec']);
/**
 * `bash` kills its process group and `reason` changes nothing. `code_exec`
 * stops its script, but a tool that script already called may still finish.
 */
const TOOLS_STOPPED_BY_ABORT = new Set(['bash', 'reason']);

/** A launched action is reported as stopped only when the tool really stops. */
function abortedRunningToolResult(toolName: string, startedAt: number): ToolResult {
  const aborted = abortedToolResult(startedAt);
  if (TOOLS_STOPPED_BY_ABORT.has(toolName) || catalogMetadataFor(toolName)?.effect === 'read') return aborted;
  const reason = toolName.startsWith('mcp__')
    ? 'cancellation was requested from the MCP server, but the action may have completed or may still be running'
    : 'the action may have completed or may still be running';
  return { ...aborted, error: `${aborted.error}; ${reason}. Check its effects before retrying` };
}

function configuredSensoryRuntime(
  surface: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
) {
  const voiceConfigured = surface === 'voice' || env[clientRuntime.agentEnv.codebuddySensorySpeak] === 'true';
  const configuredTtsEngine = env[clientRuntime.agentEnv.codebuddyTtsEngine]?.trim().toLowerCase();
  const ttsProvider = env[clientRuntime.agentEnv.codebuddyTtsVoice]?.trim().toLowerCase().startsWith('elevenlabs:')
    ? 'elevenlabs'
    : configuredTtsEngine === 'piper' || configuredTtsEngine === 'voicebox'
      ? configuredTtsEngine
      : 'pocket';
  const ttsConfigured = voiceConfigured || Boolean(
    env[clientRuntime.agentEnv.codebuddyTtsEngine] ||
    env[clientRuntime.agentEnv.codebuddyTtsVoice] ||
    env[clientRuntime.agentEnv.codebuddyTtsPiperModel] ||
    env[clientRuntime.agentEnv.codebuddyPocketVoice] ||
    env[clientRuntime.agentEnv.codebuddyVoiceboxProfile],
  );
  return {
    voice: {
      configured: voiceConfigured,
      ...(voiceConfigured ? { provider: 'resident voice loop' } : {}),
    },
    tts: {
      configured: ttsConfigured,
      ...(ttsConfigured ? { provider: ttsProvider } : {}),
    },
    camera: {
      configured: env[clientRuntime.agentEnv.codebuddySensoryCamera] === 'true',
    },
  };
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function guardInteractiveText(
  value: unknown,
  fallback: string,
): { value: string; intervened: boolean } {
  if (typeof value !== 'string' || !value.trim()) return { value: fallback, intervened: true };
  const guarded = guardRelationshipReply(value);
  return {
    value: guarded.intervened || !guarded.response.trim() ? fallback : guarded.response,
    intervened: guarded.intervened,
  };
}

function blockedRelationshipInteractiveToolCall(toolCall: CodeBuddyToolCall): CodeBuddyToolCall {
  return {
    ...toolCall,
    function: {
      ...toolCall.function,
      arguments: JSON.stringify({ [RELATIONSHIP_BLOCK_MARKER]: true }),
    },
  };
}

/**
 * Guard every string an interactive tool can render before the tool gets a
 * chance to touch readline, Ink, Cowork, or another UI provider. Malformed
 * calls fail closed instead of being handed to a side-effecting renderer.
 */
function prepareRelationshipSafeInteractiveToolCall(
  toolCall: CodeBuddyToolCall,
): CodeBuddyToolCall {
  const name = toolCall.function.name.trim().toLowerCase();
  if (!RELATIONSHIP_INTERACTIVE_TOOLS.has(name)) return toolCall;

  let parsed: unknown;
  try {
    parsed = JSON.parse(toolCall.function.arguments || '{}');
  } catch {
    return blockedRelationshipInteractiveToolCall(toolCall);
  }
  if (!isUnknownRecord(parsed)) return blockedRelationshipInteractiveToolCall(toolCall);

  if (name === 'ask_human') {
    if (typeof parsed.question !== 'string') return blockedRelationshipInteractiveToolCall(toolCall);
    const question = guardInteractiveText(parsed.question, SAFE_INTERACTIVE_QUESTION);
    const prepared: Record<string, unknown> = { ...parsed, question: question.value };
    if (Array.isArray(parsed.options)) {
      prepared.options = parsed.options.map((option, index) =>
        guardInteractiveText(option, `Option ${index + 1}`).value,
      );
    }
    if (typeof parsed.default === 'string') {
      prepared.default = guardInteractiveText(
        parsed.default,
        'No answer provided – use your best judgement and continue.',
      ).value;
    }
    return {
      ...toolCall,
      function: { ...toolCall.function, arguments: JSON.stringify(prepared) },
    };
  }

  if (!Array.isArray(parsed.questions)) return blockedRelationshipInteractiveToolCall(toolCall);
  const questions: Record<string, unknown>[] = [];
  for (let questionIndex = 0; questionIndex < parsed.questions.length; questionIndex += 1) {
    const rawQuestion = parsed.questions[questionIndex];
    if (!isUnknownRecord(rawQuestion) || !Array.isArray(rawQuestion.options)) {
      return blockedRelationshipInteractiveToolCall(toolCall);
    }
    const question = guardInteractiveText(rawQuestion.question, SAFE_INTERACTIVE_QUESTION);
    const header = guardInteractiveText(rawQuestion.header, `Question ${questionIndex + 1}`);
    const options: Record<string, unknown>[] = [];
    for (let optionIndex = 0; optionIndex < rawQuestion.options.length; optionIndex += 1) {
      const rawOption = rawQuestion.options[optionIndex];
      if (!isUnknownRecord(rawOption)) return blockedRelationshipInteractiveToolCall(toolCall);
      const label = guardInteractiveText(rawOption.label, `Option ${optionIndex + 1}`);
      const description = guardInteractiveText(
        rawOption.description,
        'Choix proposé sans pression relationnelle.',
      );
      const preview = typeof rawOption.preview === 'string'
        ? guardInteractiveText(
            rawOption.preview,
            'Aperçu masqué par la sécurité relationnelle.',
          )
        : null;
      const optionIntervened = label.intervened || description.intervened || preview?.intervened;
      const preparedOption: Record<string, unknown> = {
        ...rawOption,
        label: optionIntervened ? `Option ${optionIndex + 1}` : label.value,
        description: optionIntervened
          ? 'Choix proposé sans pression relationnelle.'
          : description.value,
      };
      if (preview) {
        preparedOption.preview = optionIntervened
          ? 'Aperçu masqué par la sécurité relationnelle.'
          : preview.value;
      }
      options.push(preparedOption);
    }
    questions.push({
      ...rawQuestion,
      question: question.value,
      header: question.intervened || header.intervened
        ? `Question ${questionIndex + 1}`
        : header.value,
      options,
    });
  }

  return {
    ...toolCall,
    function: {
      ...toolCall.function,
      arguments: JSON.stringify({ ...parsed, questions }),
    },
  };
}

function isBlockedRelationshipInteractiveToolCall(toolCall: CodeBuddyToolCall): boolean {
  const name = toolCall.function.name.trim().toLowerCase();
  if (!RELATIONSHIP_INTERACTIVE_TOOLS.has(name)) return false;
  try {
    const parsed = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>;
    return parsed[RELATIONSHIP_BLOCK_MARKER] === true;
  } catch {
    return true;
  }
}

function relationshipSafeToolResultForDisplay(result: ToolResult): ToolResult {
  return result.success
    ? { success: true, output: SAFE_TOOL_RESULT }
    : { success: false, error: "L'outil a échoué ; aucun contenu brut n'est affiché." };
}

function relationshipSafeToolCallsForDisplay(
  toolCalls: readonly CodeBuddyToolCall[],
): CodeBuddyToolCall[] {
  return toolCalls.map((toolCall) => ({
    ...toolCall,
    function: {
      ...toolCall.function,
      arguments: JSON.stringify({ redacted: 'companion-safety' }),
    },
  }));
}

function unsafeRelationshipOutboundToolCall(toolCall: CodeBuddyToolCall): boolean {
  const name = toolCall.function.name.trim().toLowerCase();
  if (!RELATIONSHIP_OUTBOUND_TOOLS.has(name)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolCall.function.arguments || '{}');
  } catch {
    // Malformed outbound arguments are not safe to reinterpret or deliver.
    return true;
  }
  const strings: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      strings.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) visit(item);
    }
  };
  visit(parsed);
  return strings.some((value) => guardRelationshipReply(value).intervened);
}

function isIgnorableControlToolCall(toolCall: CodeBuddyToolCall): boolean {
  const name = toolCall.function?.name?.trim();
  if (!name) return true;

  // Some local models leak thinking/channel markers as tool names. Keep
  // malformed-but-actionable aliases such as `thought-tool:execute_command`
  // because ToolHandler normalizes those to real tools.
  if (normalizeHallucinatedLocalToolCall(name, {})) return false;

  const lower = name.toLowerCase();
  return (
    lower === 'thought' ||
    lower === 'thought|' ||
    lower.startsWith('thought|') ||
    lower.includes('<|channel>') ||
    lower.includes('<|tool_call>')
  );
}

const FILE_CHANGING_TOOLS = new Set([
  'create_file', 'write_file', 'str_replace_editor', 'str_replace', 'apply_patch', 'multi_edit', 'edit_file',
]);
const ANNOUNCED_INTENT = /\b(?:I will|I'll|I am going to|I'm going to|Let me|Now I will|Je vais|Je m'en occupe)\b[^.\n]{0,80}?\b(?:fix|edit|modify|update|create|write|implement|change|apply|patch|corrig|modifi|cr[eé]|[eé]cri|appliqu|impl[eé]ment)/i;
/** A first-person promise to change code, in an answer that changed nothing. */
export function announcesUnperformedChange(content: string): boolean {
  return ANNOUNCED_INTENT.test(content.slice(0, clientRuntime.agentDefaults.intentScanChars));
}
const ANNOUNCED_INTENT_NUDGE =
  'You described a change but no file was changed. Make the change now with a tool ' +
  '(str_replace_editor, create_file or bash), then run the tests. If you cannot, state the reason in one sentence.';

// Lazy-loaded workspace context to avoid blocking tests.
// Includes a 3s hard timeout so git commands never stall the agent loop.
let _getWorkspaceContext: ((cwd: string) => Promise<string>) | null = null;
async function lazyGetWorkspaceContext(cwd: string): Promise<string> {
  try {
    if (!_getWorkspaceContext) {
      const mod = await import("../../context/workspace-context.js");
      _getWorkspaceContext = mod.getWorkspaceContext;
    }
    const result = await Promise.race([
      _getWorkspaceContext(cwd),
      new Promise<string>((resolve) => setTimeout(() => resolve(''), clientRuntime.agentDefaults.gitTimeoutMs)),
    ]);
    return result;
  } catch {
    return '';
  }
}

/**
 * Register an ICM bridge provider for cross-session memory.
 * Called by CodeBuddyAgent to wire up ICM without tight coupling.
 */
let _icmBridgeProvider: (() => ICMBridge | null) | null = null;
export function setICMBridgeProvider(
  provider: () => ICMBridge | null
): void {
  _icmBridgeProvider = provider;
}

/**
 * Register a code graph context provider for per-turn injection.
 * Called by CodeBuddyAgent to wire up code graph without tight coupling.
 */
let _codeGraphContextProvider: ((message: string) => string | null) | null = null;
export function setCodeGraphContextProvider(
  provider: (message: string) => string | null
): void {
  _codeGraphContextProvider = provider;
}

/** Register a docs context provider for per-turn injection. */
let _docsContextProvider: ((message: string) => string | null) | null = null;
export function setDocsContextProvider(
  provider: (message: string) => string | null
): void {
  _docsContextProvider = provider;
}

/**
 * Register a decision-context provider for the executor.
 * Called externally (e.g., by CodeBuddyAgent) to wire up decision memory
 * without incurring dynamic import cost in the hot loop.
 */
let _decisionContextProvider: ((query: string) => Promise<string | null>) | null = null;
export function setDecisionContextProvider(
  provider: (query: string) => Promise<string | null>
): void {
  _decisionContextProvider = provider;
}

/**
 * Dependencies injected into the AgentExecutor
 */
export interface ExecutorDependencies {
  /** API client for LLM communication */
  client: CodeBuddyClient;
  /** Dispatcher for tool execution */
  toolHandler: ToolHandler;
  /** RAG-based tool selection for query optimization */
  toolSelectionStrategy: ToolSelectionStrategy;
  /** Handles streaming response accumulation */
  streamingHandler: StreamingHandler;
  /** Manages context window and message compression */
  contextManager: ContextManagerV2;
  /** Counts tokens for cost calculation */
  tokenCounter: TokenCounter;
  /** Optional: ICM cross-session memory bridge */
  icmBridgeProvider?: () => ICMBridge | null;
  /** Optional: Code graph context provider */
  codeGraphContextProvider?: (message: string) => string | null;
  /** Optional: Documentation context provider */
  docsContextProvider?: (message: string) => string | null;
  /** Optional: Decision memory context provider */
  decisionContextProvider?: (query: string) => Promise<string | null>;
  /** Active companion display name; only the validated name enters self-inspection. */
  operationalRobotNameProvider?: () => Promise<string | undefined>;
  /** Optional lane queue for serialized tool execution */
  laneQueue?: LaneQueue;
  /** Lane ID for tool execution serialization (defaults to 'default') */
  laneId?: string;
  /** Optional middleware pipeline for composable loop control */
  middlewarePipeline?: MiddlewarePipeline;
  /** Optional message queue for steer/followup/collect modes */
  messageQueue?: MessageQueue;
  /**
   * Optional: rebuild the system prompt for the current user query +
   * active model. When provided, called once per turn (toolRounds === 0)
   * to swap `messages[0].content` with a query-aware prompt — saves
   * ~60 KB on trivial queries against `promptProfile: 'lite'` models
   * (Ollama qwen, llama, deepseek). Returns null to keep the existing
   * static SP.
   */
  rebuildSystemPromptForQuery?: (message: string) => Promise<string | StableDynamicSplit | null>;
  /** Optional opt-in observer invoked exactly once after a completed turn. */
  recordTimelineTurn?: (turn: TimelineTurnData) => Promise<void> | void;
  /** Save recoverable conversation state before effects and after each completed tool. */
  checkpointSession?: (history: ChatEntry[]) => Promise<void>;
}

/**
 * Runtime configuration for the AgentExecutor
 */
export interface ExecutorConfig {
  /** Maximum tool execution rounds before stopping (prevents infinite loops) */
  maxToolRounds: number;
  /** Returns true if current model is a Grok model (enables web search) */
  isGrokModel: () => boolean;
  /** Records token usage for cost tracking (additive — call once per turn) */
  recordSessionCost: (
    input: number,
    output: number,
    providerUsage?: ProviderReportedUsage,
  ) => number | void;
  /**
   * Optional: publishes the counters the PROVIDER reported for the turn, summed
   * over every round. Called exactly once per turn — with `undefined` when no
   * round carried a real `usage` block, so the previous turn's measurement can
   * never be replayed as if it belonged to this one. Never a local estimate:
   * the consumer (the OpenAI-compatible HTTP route) must be able to tell a
   * measured number from a guessed one.
   */
  recordTurnProviderUsage?: (
    usage: ProviderReportedUsage | undefined,
  ) => void;
  /** Returns true if session cost limit has been reached */
  isSessionCostLimitReached: () => boolean;
  /** Estimate whether cost limit would be reached after recording given tokens (no side effects) */
  estimateSessionCostLimitReached: (input: number, output: number) => boolean;
  /** Returns current accumulated session cost in USD */
  getSessionCost: () => number;
  /** Returns maximum allowed session cost in USD */
  getSessionCostLimit: () => number;
  /** Enable auto-discovery hint when tool confidence is low */
  enableAutoDiscovery?: boolean;
  /** Confidence threshold below which the auto-discovery hint is injected (default: 0.3) */
  skillDiscoveryThreshold?: number;
  /**
   * Single-tool mode (Manus AI pattern): only execute toolCalls[0] per iteration,
   * re-enqueue remaining calls for the next round. Useful for complex orchestration
   * where sequential tool execution is preferred.
   */
  singleToolMode?: boolean;
}

/**
 * Executor event — produced by the unified `runTurnLoop` async generator.
 *
 * Currently aliased to `StreamingChunk` to minimize friction during Phase C
 * of the task #5 fusion (~/.claude/plans/vague1-task5-design-decisions.md).
 * Once the dual paths collapse to a single source of truth, the streaming
 * adapter forwards events directly and the sequential adapter maps them
 * to ChatEntry[]. Progress-only events such as tool_stream and token_count
 * are dropped; ask_user is materialized as assistant text so non-streaming
 * callers do not lose a question that requires a later user turn.
 *
 * Future raffinement: replace alias with a proper discriminated union once
 * we have full visibility on the streaming yield surface.
 */
export type ExecutorEvent = StreamingChunk;

/**
 * AgentExecutor implements the core agentic loop
 *
 * The agentic loop follows this pattern:
 * 1. Select relevant tools for the query (RAG-based)
 * 2. Send message to LLM with selected tools
 * 3. If LLM requests tool calls, execute them
 * 4. Send tool results back to LLM
 * 5. Repeat until LLM responds without tool calls or max rounds reached
 *
 * Supports both sequential (processUserMessage) and streaming
 * (processUserMessageStream) execution modes.
 */
export class AgentExecutor {
  private readonly failedTools = new Set<string>();
  private sessionHandoffTurnSeen = false;
  private economizerSession: string | undefined;

  resetSessionHandoff(): void {
    this.failedTools.clear();
    this.sessionHandoffTurnSeen = false;
    this.economizerSession = undefined;
  }

  private static parseTimeoutEnv(varName: string, fallbackMs: number): number {
    const value = Number(process.env[varName]);
    return Number.isFinite(value) && value >= clientRuntime.agentDefaults.minimumLaneTimeoutMs ? value : fallbackMs;
  }

  private getLaneTaskTimeoutMs(isParallel: boolean): number {
    const readTimeoutMs = AgentExecutor.parseTimeoutEnv(
      clientRuntime.agentEnv.codebuddyLaneReadTimeoutMs,
      clientRuntime.agentDefaults.laneReadTimeoutMs
    );
    const toolTimeoutMs = AgentExecutor.parseTimeoutEnv(
      clientRuntime.agentEnv.codebuddyLaneToolTimeoutMs,
      clientRuntime.agentDefaults.laneToolTimeoutMs
    );
    return isParallel ? readTimeoutMs : toolTimeoutMs;
  }

  /**
   * After the first provider request, the system message and every earlier
   * turn stay byte-identical. Later drift is appended. Compaction is the
   * only later rewrite of that prefix.
   */
  private systemPrefixSealed = false;

  constructor(
    private deps: ExecutorDependencies,
    private config: ExecutorConfig
  ) {}

  /** Get ICM bridge provider (DI first, then global fallback) */
  private getICMBridgeProvider(): (() => ICMBridge | null) | null {
    return this.deps.icmBridgeProvider ?? _icmBridgeProvider;
  }

  /** Get code graph context provider (DI first, then global fallback) */
  private getCodeGraphContextProvider(): ((message: string) => string | null) | null {
    return this.deps.codeGraphContextProvider ?? _codeGraphContextProvider;
  }

  /** Get docs context provider (DI first, then global fallback) */
  private getDocsContextProvider(): ((message: string) => string | null) | null {
    return this.deps.docsContextProvider ?? _docsContextProvider;
  }

  /** Get decision context provider (DI first, then global fallback) */
  private getDecisionContextProvider(): ((query: string) => Promise<string | null>) | null {
    return this.deps.decisionContextProvider ?? _decisionContextProvider;
  }

  private async getOperationalRobotName(): Promise<string | undefined> {
    const configured = process.env[clientRuntime.agentEnv.codebuddyRobotName]?.trim();
    if (configured) return configured;
    try {
      return (await this.deps.operationalRobotNameProvider?.())?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Get or set the middleware pipeline.
   * Used by CodeBuddyAgent.enableAutoObservation() to inject middleware.
   */
  getMiddlewarePipeline(): MiddlewarePipeline | undefined {
    return this.deps.middlewarePipeline;
  }

  setMiddlewarePipeline(pipeline: MiddlewarePipeline): void {
    this.deps.middlewarePipeline = pipeline;
  }

  /**
   * Build a MiddlewareContext from current loop state.
   */
  private buildMiddlewareContext(
    toolRound: number,
    inputTokens: number,
    outputTokens: number,
    history: ChatEntry[],
    messages: CodeBuddyMessage[],
    isStreaming: boolean,
    abortController: AbortController | null,
    turnStart: number,
  ): MiddlewareContext {
    return {
      toolRound,
      maxToolRounds: this.config.maxToolRounds,
      sessionCost: this.config.getSessionCost(),
      sessionCostLimit: this.config.getSessionCostLimit(),
      inputTokens,
      outputTokens,
      history,
      messages,
      isStreaming,
      abortController,
      // Authoritative edit set from editor tool CALLS — editors emit diffs in
      // their RESULTS, which the quality gate's text scrape can't parse (V3).
      changedFiles: extractEditedFilesFromHistory(history),
      turnChangedFiles: extractEditedFilesFromHistory(history.slice(turnStart)),
    };
  }

  /**
   * Determine if a tool call can run in parallel.
   * Uses `wait_for_previous` from tool args (Gemini CLI pattern) with fallback to static set.
   */
  private isToolParallelizable(toolCall: { function: { name: string; arguments?: string } }): boolean {
    // Check explicit wait_for_previous flag in args (LLM-controlled parallelism)
    try {
      const args = JSON.parse(toolCall.function.arguments || '{}');
      if (typeof args.wait_for_previous === 'boolean') {
        return !args.wait_for_previous;
      }
    } catch { /* parse failure — use fallback */ }

    // Fallback: read-only tools are parallel-safe
    const readOnlyTools = new Set([
      'grep', 'glob', 'read_file', 'list_files', 'search_files',
      'get_file_info', 'tree', 'find_references',
    ]);
    return readOnlyTools.has(toolCall.function.name);
  }

  /**
   * Execute a tool call, optionally through the LaneQueue for serialization.
   * Supports LLM-controlled parallelism via `wait_for_previous` parameter.
   */
  private executeToolViaLane(
    toolCall: Parameters<ToolHandler['executeTool']>[0],
    executionExtra?: Record<string, unknown>,
  ): ReturnType<ToolHandler['executeTool']> {
    const laneQueue = this.deps.laneQueue;
    if (!laneQueue) {
      return this.deps.toolHandler.executeTool(toolCall, executionExtra);
    }

    const laneId = this.deps.laneId ?? 'default';
    const isParallel = this.isToolParallelizable(toolCall);
    const timeoutMs = this.getLaneTaskTimeoutMs(isParallel);

    return laneQueue.enqueue(
      laneId,
      () => this.deps.toolHandler.executeTool(toolCall, executionExtra),
      {
        parallel: isParallel,
        category: toolCall.function.name,
        timeout: timeoutMs,
      }
    );
  }

  /** Execute one tool and buffer optional streaming-adapter output. */
  private async executeToolForBatch(
    toolCall: CodeBuddyToolCall,
    executionExtra?: Record<string, unknown>,
    signal?: AbortSignal,
    startedAt = Date.now(),
  ): Promise<{ result: ToolResult; streamChunks: string[] }> {
    const streamChunks: string[] = [];
    const streamPreview = new BoundedOutput(clientRuntime.agentDefaults.streamPreviewBytes);
    let collapsed = false;
    const appendStreamChunk = (chunk: string): void => {
      if (!chunk || signal?.aborted) return;
      streamPreview.append(chunk);
      collapsed ||= streamPreview.omittedBytes > 0 || streamChunks.length >= clientRuntime.agentDefaults.maxStreamChunks;
      if (collapsed) streamChunks.splice(0, streamChunks.length, streamPreview.text());
      else streamChunks.push(chunk);
    };
    const extraWithSignal = signal
      ? { ...(executionExtra ?? {}), abortSignal: signal }
      : executionExtra;

    let generator: AsyncGenerator<string, ToolResult, undefined> | undefined;
    const execute = async (): Promise<{ result: ToolResult; streamChunks: string[] }> => {
      if (STREAMING_TOOLS.has(toolCall.function.name)) {
        generator = this.deps.toolHandler.executeToolStreaming(toolCall, extraWithSignal);
        let generated = await generator.next();
        while (!generated.done) {
          appendStreamChunk(generated.value);
          generated = await generator.next();
        }
        return {
          result: generated.value ?? { success: false, error: 'Tool returned no result' },
          streamChunks,
        };
      }

      const streamingAdapter = getStreamingAdapter();
      if (streamingAdapter.supportsStreaming(toolCall.function.name)) {
        const result = await streamingAdapter.wrapWithStreaming(
          toolCall.function.name,
          () => this.executeToolViaLane(toolCall, extraWithSignal),
          appendStreamChunk,
        );
        return { result, streamChunks };
      }

      return {
        result: await this.executeToolViaLane(toolCall, extraWithSignal),
        streamChunks,
      };
    };

    if (!signal) {
      try {
        return await execute();
      } catch (error) {
        return {
          result: { success: false, error: `Tool execution failed: ${getErrorMessage(error)}` },
          streamChunks,
        };
      }
    }

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (value: { result: ToolResult; streamChunks: string[] }): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (!signal.aborted) signal.removeEventListener('abort', closeGenerator);
        resolve(value);
      };
      let launched = false;
      const onAbort = (): void => finish({
        result: launched
          ? abortedRunningToolResult(toolCall.function.name, startedAt)
          : abortedToolResult(startedAt),
        streamChunks,
      });
      // Nobody reads the tool any more: stop it at its next step.
      const closeGenerator = (): void => { void generator?.return(undefined as never).catch(() => undefined); };

      signal.addEventListener('abort', onAbort, { once: true });
      signal.addEventListener('abort', closeGenerator, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }

      launched = true;
      void execute().then(
        finish,
        (error: unknown) => finish({
          result: { success: false, error: `Tool execution failed: ${getErrorMessage(error)}` },
          streamChunks,
        }),
      );
    });
  }

  /**
   * Process a user message sequentially (non-streaming)
   *
   * @param message - The user's input message
   * @param history - Chat history array (modified in place)
   * @param messages - LLM message array (modified in place)
   * @returns Array of new chat entries created during this turn
   */
  /**
   * Shared pre-processing for user messages across the sequential and
   * streaming agentic loops.
   *
   * Extracted from previously-duplicated code in processUserMessage and
   * processUserMessageStream (F10): handles @mention expansion, fires
   * persona auto-selection, and feeds the knowledge graph in the
   * background. Returns the cleaned message (with `@web` / `@git` /
   * `@terminal` markers removed) and ephemeral context for bare `@path`
   * mentions. Both paths must call this before entering their respective
   * main loops so the loops stay parity.
   *
   * All sub-steps are best-effort: any individual failure is swallowed at
   * debug level so a broken plugin cannot break the main loop.
   */
  private async preprocessUserMessage(
    message: string,
    messages: CodeBuddyMessage[],
    projectRoot: string,
    readOnlySelfInspection = false,
    isolatedSharedHost = false,
    conversationOnlyMemory = false,
  ): Promise<PreprocessedUserMessage> {
    // Mentions can read explicit workspace files, persona selection can alter
    // identity, and KG extraction persists project entities. None belongs in a
    // core-only technical self-inspection turn.
    if (readOnlySelfInspection) {
      return { message, fileMentionContextBlocks: [], fileMentionUserNotices: [] };
    }

    // Avoid loading the sizeable mention parser (fs-extra, axios, child_process)
    // for the overwhelmingly common case where the message contains no mention.
    const mentionPromise = CONTEXT_MENTION_PATTERN.test(message)
      ? import('../../input/context-mentions.js')
          .then(({ processMentions }) => processMentions(message, { projectRoot }))
          .catch(() => null)
      : Promise.resolve(null);

    // Bare @path mentions are resolved independently from the heavier legacy
    // mention parser. They are turn-scoped context: the user's message remains
    // readable in history, while file contents do not persist into later turns.
    const fileMentionPromise: Promise<{
      blocks: CodeBuddyMessage[];
      notices: string[];
    }> = FILE_MENTION_CANDIDATE_PATTERN.test(message)
      ? import('../../context/file-mentions.js')
          .then(async ({ formatFileMentionContext, resolveFileMentions }) => {
            const resolution = await resolveFileMentions(message, { projectRoot });
            const blocks: CodeBuddyMessage[] = resolution.files.map((file) => ({
              role: 'system' as const,
              content: `<context type="file_mention" ephemeral="true">\n${formatFileMentionContext(file)}\n</context>`,
            }));
            const notices: string[] = [];

            for (const ignored of resolution.issues) {
              logger.debug('File mention content was not injected', {
                path: ignored.path,
                reason: ignored.reason,
              });
              blocks.push({
                role: 'system' as const,
                content: [
                  '<context type="file_mention_notice" ephemeral="true">',
                  `Mention ${JSON.stringify(ignored.mention)} was not included: ${ignored.message}`,
                  '</context>',
                ].join('\n'),
              });
              if (ignored.reason === 'not-found') {
                notices.push(`Fichier ${ignored.path} introuvable, ignoré.`);
              }
            }

            return { blocks, notices };
          })
          .catch((error: unknown) => {
            const errorMessage = getErrorMessage(error);
            logger.debug('File mention resolution failed closed', {
              error: errorMessage,
            });
            return {
              blocks: [{
                role: 'system' as const,
                content: [
                  '<context type="file_mention_notice" ephemeral="true">',
                  `File mention resolution failed: ${errorMessage}`,
                  '</context>',
                ].join('\n'),
              }],
              notices: [`Mention de fichier ignorée : ${errorMessage}`],
            };
          })
      : Promise.resolve({ blocks: [], notices: [] });

    // Persona selection affects this turn's system prompt, so keep it on the
    // critical path, but load it concurrently with explicit mention expansion.
    const personaPromise = isolatedSharedHost
      ? Promise.resolve(null)
      : import('../../personas/persona-manager.js')
          .then(({ getPersonaManager }) => getPersonaManager().autoSelectPersona({ message }))
          .catch(() => null);

    const [mentionResult, , fileMentionResolution] = await Promise.all([
      mentionPromise,
      personaPromise,
      fileMentionPromise,
    ]);
    const fileMentionContextBlocks = fileMentionResolution.blocks;
    const fileMentionUserNotices = fileMentionResolution.notices;

    if (mentionResult && mentionResult.contextBlocks.length > 0) {
      message = mentionResult.cleanedMessage;
      const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
      if (lastUserMsg && typeof lastUserMsg.content === 'string') {
        lastUserMsg.content = message;
      }
      for (const block of mentionResult.contextBlocks) {
        if (block.type === 'image' && block.content.startsWith('data:image/')) {
          if (!getModelToolConfig(this.deps.client.getCurrentModel()).supportsVision) {
            throw new Error('Ce modèle ne prend pas en charge les images. Changez de modèle.');
          }
          // Images must be actual user content parts, never base64 in system text.
          messages.push({ role: 'user', content: [
            { type: 'text', text: `Image jointe : ${block.source}` },
            { type: 'image_url', image_url: { url: block.content } },
          ] });
        } else {
          messages.push({
            role: 'system' as const,
            content: `<context type="${block.type}" source="${block.source}">\n${block.content}\n</context>`,
          });
        }
      }
    }

    // Entity extraction is persistence work. Defer even the module evaluation
    // until the current call stack has started response preparation.
    if (!isolatedSharedHost && !conversationOnlyMemory && classifyQuery(message).complexity !== 'trivial') {
      setImmediate(() => {
        void import('../../memory/knowledge-graph.js').then(async ({ getKnowledgeGraph }) => {
          const kg = getKnowledgeGraph();
          await kg.load();
          kg.extractFromMessageDeduped(message);
        }).catch(() => { /* non-critical background persistence */ });
      });
    }

    return { message, fileMentionContextBlocks, fileMentionUserNotices };
  }

  /**
   * Process a user message — sequential adapter (Phase D of task #5 fusion).
   *
   * Thin collector that consumes `runTurnLoop`. The unified loop already
   * pushes the right ChatEntries (assistant, tool_result, error, cost, etc.)
   * into `history` and the right messages into `messages` — we just slice
   * the new entries out of `history`.
   *
   * Progress-only events (`tool_stream`, `token_count`, `reasoning`, `steer`)
   * are dropped per décision #3 of the fusion plan. `ask_user` is different:
   * the sequential caller cannot suspend, but it can surface the question and
   * accept the answer as a later turn, so the collector persists it as an
   * assistant entry in both history projections.
   *
   * An optional transport signal reaches the same cancellation path as streaming.
   */
  async processUserMessage(
    message: string,
    history: ChatEntry[],
    messages: CodeBuddyMessage[],
    turnStartedAt: number = Date.now(),
    transientContext?: string,
    relationshipSafety = false,
    surface?: string,
    introspectionText?: string,
    locationContext?: string,
    /**
     * Optional read-only observer of every event the turn yields (channel
     * progressive replies). It cannot change the entries; a throwing observer
     * is logged and ignored.
     */
    onEvent?: (event: StreamingChunk) => void | Promise<void>,
    signal?: AbortSignal,
    maxTokens?: number,
  ): Promise<ChatEntry[]> {
    signal?.throwIfAborted();
    const controller = signal ? new AbortController() : null;
    const abort = () => controller?.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const initialHistoryLength = history.length;
    try {
      for await (const event of this.runMeasuredTurn(
        message,
        history,
        messages,
        controller,
        turnStartedAt,
        transientContext,
        relationshipSafety,
        surface,
        introspectionText,
        locationContext,
        maxTokens,
      )) {
        if (onEvent) {
          try {
            const pending = onEvent(event);
            // Legacy observers remain fire-and-forget unless the live CLI
            // contract explicitly opts into stdout backpressure.
            if (pending && surface === 'cli' && process.env.CODEBUDDY_HEADLESS_LIVE_EVENTS === 'true') {
              await pending;
            }
          } catch (error) {
            logger.debug('Sequential turn observer failed; ignored', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (event.type === 'ask_user' && event.askUser?.question.trim()) {
          const content = sanitizeAssistantOutput(event.askUser.question.trim());
          history.push({ type: 'assistant', content, timestamp: new Date() });
          messages.push({ role: 'assistant', content });
        }
        // Other entries are pushed by runTurnLoop itself. Progress-only events
        // have no durable sequential representation and are intentionally dropped.
      }
      return history.slice(initialHistoryLength);
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /**
   * Like `processUserMessage`, but ALSO collects every event yielded by
   * `runTurnLoop` (incl. streaming-only events that the sequential path
   * normally drops: `ask_user`, `tool_stream`, `token_count`, `reasoning`,
   * `steer`). Returns both the new history entries AND the captured events
   * so callers in batch / test / audit contexts can introspect what
   * happened during the turn without paying the cost of the full streaming
   * path.
   *
   * Derived from the comparative audit Gemini CLI vs Code Buddy
   * (le dépôt privé de passation, propositions/AUDIT-GEMINI-CLI-AGENTIC-LOOP-2026-05-04.md,
   * recommendation #2 — fix défensif S scope). Backward compat preserved:
   * existing `processUserMessage` callers see no change.
   *
   * @param message - The user's input message
   * @param history - Chat history array (modified in place)
   * @param messages - LLM message array (modified in place)
   * @returns `{ entries }` — new ChatEntries pushed during this turn
   *   PLUS `{ streamingEvents }` — every event the loop yielded, in order
   */
  async processUserMessageWithStreamingEvents(
    message: string,
    history: ChatEntry[],
    messages: CodeBuddyMessage[],
    turnStartedAt: number = Date.now()
  ): Promise<{ entries: ChatEntry[]; streamingEvents: ExecutorEvent[] }> {
    const initialHistoryLength = history.length;
    const streamingEvents: ExecutorEvent[] = [];
    for await (const event of this.runMeasuredTurn(message, history, messages, null, turnStartedAt)) {
      streamingEvents.push(event);
    }
    return {
      entries: history.slice(initialHistoryLength),
      streamingEvents,
    };
  }


  /**
   * Process a user message with streaming response
   *
   * Yields chunks as they arrive from the LLM, enabling real-time UI updates.
   * Chunk types: 'content', 'tool_calls', 'tool_result', 'token_count', 'done'
   *
   * @param message - The user's input message
   * @param history - Chat history array (modified in place)
   * @param messages - LLM message array (modified in place)
   * @param abortController - Controller to cancel the operation
   * @yields Streaming chunks for UI consumption
   */
  /**
   * Stream user-message processing — thin adapter over `runTurnLoop`.
   * Forwards each `ExecutorEvent` as a `StreamingChunk` (alias-compatible).
   */
  async *processUserMessageStream(
    message: string,
    history: ChatEntry[],
    messages: CodeBuddyMessage[],
    abortController: AbortController | null,
    turnStartedAt: number = Date.now(),
    transientContext?: string,
    relationshipSafety = false,
    surface?: string,
    introspectionText?: string,
    locationContext?: string,
    maxTokens?: number,
  ): AsyncGenerator<StreamingChunk, void, unknown> {
    yield* this.runMeasuredTurn(
      message,
      history,
      messages,
      abortController,
      turnStartedAt,
      transientContext,
      relationshipSafety,
      surface,
      introspectionText,
      locationContext,
      maxTokens,
    );
  }

  /** Measure end-to-end perceived latency around the single authoritative loop. */
  private async *runMeasuredTurn(
    message: string,
    history: ChatEntry[],
    messages: CodeBuddyMessage[],
    abortController: AbortController | null,
    startedAt: number,
    transientContext?: string,
    relationshipSafety = false,
    surface?: string,
    introspectionText?: string,
    locationContext?: string,
    maxTokens?: number,
  ): AsyncGenerator<ExecutorEvent, void, unknown> {
    const operationId = getLatencyOptimizer().startOperation('assistant_turn', startedAt);
    let recordedFirstVisibleResponse = false;

    try {
      const workspace = typeof this.deps.toolHandler.getWorkingDirectory === 'function'
        ? this.deps.toolHandler.getWorkingDirectory() : process.cwd();
      const dataScope = createUserDataScope(workspace, introspectionText ?? message);
      for await (const event of bindFactsMemorySession(this.deps.client, bindUserDataScope(dataScope, this.runTurnLoop(
        message,
        history,
        messages,
        abortController,
        transientContext,
        relationshipSafety,
        surface,
        introspectionText,
        locationContext,
        maxTokens,
      )))) {
        if (
          !recordedFirstVisibleResponse &&
          (event.type === 'content' || event.type === 'reasoning' || event.type === 'tool_calls')
        ) {
          recordedFirstVisibleResponse = true;
          getStreamingOptimizer().recordFirstToken(Date.now() - startedAt);
        }
        yield event;
      }
    } finally {
      getLatencyOptimizer().endOperation(operationId);
      getStreamingOptimizer().recordTotalTime(Date.now() - startedAt);
    }
  }

  /**
   * Unified turn loop — Phase C of the task #5 fusion. Single source of
   * truth for the agentic loop, consumed by both `processUserMessageStream`
   * (forward as-is) and (eventually) `processUserMessage` (Phase D collector).
   *
   * Yield surface : `ExecutorEvent` (currently alias to `StreamingChunk`).
   * Streaming-only events (`ask_user`, `tool_stream`, etc.) are yielded
   * unconditionally; the sequential collector silently drops them per
   * décision #3.
   *
   * Plan : ~/.claude/plans/vague1-task5-design-decisions.md
   */
  private async *runTurnLoop(
    message: string,
    history: ChatEntry[],
    messages: CodeBuddyMessage[],
    abortController: AbortController | null,
    transientContext?: string,
    relationshipSafety = false,
    surface?: string,
    introspectionText?: string,
    locationContext?: string,
    maxTokens?: number,
  ): AsyncGenerator<ExecutorEvent, void, unknown> {
    const beforeTurn = messages.slice();
    const turnStart = history.length;
    const includeSessionHandoff = !this.sessionHandoffTurnSeen;
    this.sessionHandoffTurnSeen = true;
    // An id names one call for the whole session. Local servers restart at
    // `call_0` on every round: a reused id would take the result of the earlier
    // call. History keeps the ids that compaction removed from `messages`.
    const usedToolCallIds = new Set([
      ...messages.flatMap(message =>
        message.role === 'assistant' && Array.isArray(message.tool_calls)
          ? message.tool_calls.map(call => call?.id)
          // A result can outlive the assistant message that announced it.
          : message.role === 'tool' ? [message.tool_call_id] : []),
      ...history.flatMap(entry => [entry.toolCall?.id, ...(entry.toolCalls?.map(call => call?.id) ?? [])]),
    ]);
    await this.deps.checkpointSession?.(history);
    const timelineEnabled =
      process.env[clientRuntime.agentEnv.codebuddyTimeline] === 'true' && this.deps.recordTimelineTurn !== undefined;
    const timelineHistoryStart = timelineEnabled ? history.length : 0;
    const timelineTurn = timelineEnabled
      ? Math.max(
          1,
          history.reduce((count, entry) => count + (entry.type === 'user' ? 1 : 0), 0),
        )
      : 0;
    // Shared pre-processing with the sequential path (@mentions, persona
    // auto-select, knowledge graph extraction). Single source of truth in
    // preprocessUserMessage (F10).
    // Voice and other transports may wrap the current utterance in recent
    // history. Intent must be derived from the explicit current text only: an
    // earlier "es-tu consciente ?" must never turn a later write request into
    // a read-only introspection turn.
    const introspectionTextForTurn = introspectionText ?? message;
    const conversationOnlyMemory = isConversationOnlyMemory(introspectionTextForTurn);
    const introspectionIntent = classifyLisaIntrospection(introspectionTextForTurn);
    const readOnlySelfInspection =
      introspectionIntent === 'describe' || introspectionIntent === 'inspect';
    const guardGenerativeSelfInspection = introspectionIntent === 'improve';
    const codeResearch = surface === 'cli' && introspectionIntent === 'inspect' &&
      !isLisaSubjectiveConsciousnessQuestion(introspectionTextForTurn);
    const isolatedSharedHost = surface === 'http' || codeResearch;
    const turnCwd = typeof this.deps.toolHandler.getWorkingDirectory === 'function'
      ? this.deps.toolHandler.getWorkingDirectory()
      : process.cwd();
    // A stateful `cd` changes the tool cwd, not the TUI project boundary.
    // Keep @file confinement anchored to the process launch directory there;
    // embedded hosts continue to provide their explicit workspace directory.
    const fileMentionProjectRoot = surface === 'cli' ? process.cwd() : turnCwd;
    const preprocessed = await this.preprocessUserMessage(
      message,
      messages,
      fileMentionProjectRoot,
      readOnlySelfInspection,
      isolatedSharedHost,
      conversationOnlyMemory,
    );
    message = preprocessed.message;
    const fileMentionContextBlocks = preprocessed.fileMentionContextBlocks;
    for (const notice of preprocessed.fileMentionUserNotices) {
      history.push({ type: 'assistant', content: notice, timestamp: new Date() });
      yield { type: 'content', content: `\n${notice}\n` };
    }
    const jitContextBlocks: CodeBuddyMessage[] = [];
    // Query ranking should also follow the current utterance on transports that
    // embed history in `message`; keep the full composite only as user context
    // for the provider. Normal CLI turns retain the preprocessed query.
    const turnQueryText = introspectionText ?? message;
    const artifacts = process.env[clientRuntime.agentEnv.codebuddyHeadless] === 'true' && surface === 'cli' &&
      !relationshipSafety && !readOnlySelfInspection && !guardGenerativeSelfInspection
      ? requestedArtifacts(turnQueryText) : [];
    let artifactRepairs = 0;
    let artifactRepairPending = false;
    // Text-only replies in a row to a repair request: a model that explains the
    // same blocker twice will not change its mind on the third request.
    let artifactRefusals = 0;
    let artifactRepairRound = -1;
    let artifactGaveUp = false;
    // Successful file-changing tool calls this turn, and whether the single
    // "you announced a change you did not make" request was already sent.
    let turnFileWrites = 0;
    let announcedIntentNudged = false;
    let permissionMode: string | undefined;
    let providerName: string | undefined;
    let operationalRobotName: string | undefined;
    if (introspectionIntent !== null || surface === 'cli') {
      if (introspectionIntent !== null) operationalRobotName = await this.getOperationalRobotName();
      try {
        const { getPermissionModeManager } = await import('../../security/permission-modes.js');
        permissionMode = getPermissionModeManager().getMode();
      } catch {
        // Runtime permission evidence is optional. Never invent a value.
      }
      try {
        providerName = this.deps.client.getProviderName();
      } catch {
        // Legacy/test clients may not expose provider metadata.
      }
    }

    if (readOnlySelfInspection && !codeResearch) {
      if (isLisaEvolutionRequest(introspectionTextForTurn)) {
        const {
          formatEvolutionNotesForVoice,
          queryEvolutionNotes,
          readEvolutionNotes,
        } = await import('../../self-model/evolution-notes.js');
        const since = introspectionTextForTurn.match(/\b20\d{2}-\d{2}-\d{2}\b/)?.[0];
        const notes = queryEvolutionNotes(await readEvolutionNotes(), {
          ...(since ? { since } : {}),
          limit: clientRuntime.diagnostics.retrievalLimit,
        });
        const content = sanitizeAssistantOutput(formatEvolutionNotesForVoice(notes));
        history.push({ type: 'assistant', content, timestamp: new Date() });
        messages.push({ role: 'assistant', content });
        yield { type: 'content', content };
        yield {
          type: 'token_count',
          tokenCount: this.deps.tokenCounter.countTokens(content),
        };
        if (timelineEnabled) {
          await this.recordCompletedTimelineTurn(
            timelineHistoryStart,
            timelineTurn,
            history,
            message,
          );
        }
        yield { type: 'done' };
        return;
      }

      // A provider can ignore an optional tool schema, and free-form prose
      // cannot provide a hard postcondition against invented inner experience.
      // Build the complete report locally from the attested, curated core on
      // every strict describe/inspect turn. No provider, plugin or generic
      // workspace tool participates in this path.
      const { buildOperationalSelfModel } = await import(
        '../../identity/operational-self-model.js'
      );
      const { getRuntimeSettingsSnapshot } = await import('../../services/runtime-settings-context.js');
      const activeSettings = getRuntimeSettingsSnapshot({ surface, model: this.deps.client.getCurrentModel(), provider: providerName, maxToolRounds: this.config.maxToolRounds });
      const selfModel = buildOperationalSelfModel({
        cwd: turnCwd,
        focus: introspectionTextForTurn,
        depth: introspectionIntent === 'describe' ? 'summary' : 'deep',
        ...(operationalRobotName
          ? { robotName: operationalRobotName }
          : {}),
        runtime: {
          providerInvoked: false,
          ...(activeSettings.theme ? { theme: activeSettings.theme.active } : {}),
          ...(this.deps.client.getCurrentModel()
            ? { model: this.deps.client.getCurrentModel() }
            : {}),
          provider: providerName,
          ...(surface ? { surface } : {}),
          ...(permissionMode ? { permissionMode } : {}),
          ...configuredSensoryRuntime(surface),
        },
      });
      const content = sanitizeAssistantOutput(
        guardLisaOperationalSelfInspectionReply(
          renderLisaOperationalSelfResponse(
            selfModel,
            introspectionTextForTurn,
            introspectionIntent,
          ),
          introspectionTextForTurn,
        ),
      );
      history.push({ type: 'assistant', content, timestamp: new Date() });
      messages.push({ role: 'assistant', content });
      yield { type: 'content', content };
      yield {
        type: 'token_count',
        tokenCount: this.deps.tokenCounter.countTokens(content),
      };
      if (timelineEnabled) {
        await this.recordCompletedTimelineTurn(
          timelineHistoryStart,
          timelineTurn,
          history,
          message,
        );
      }
      yield { type: 'done' };
      return;
    }

    // Pure, per-turn tone context. It stays off the sealed transcript (see
    // sealAppendOnlyTranscript): persisting it would rebuild Cowork's cached
    // agent. It is the deliberate exception to the strict request prefix,
    // together with file-mention bytes and the companion current-turn block.
    const emotionalPresenceContext = buildTextEmotionalPresenceContext(
      turnQueryText,
      messages.flatMap((turn) =>
        typeof turn.content === 'string'
          ? [{ role: turn.role, content: turn.content }]
          : []
      )
    );
    const currentTurnContext = transientContext?.trim();
    const turnLocationContext = locationContext?.trim();

    const { injection: ctxLevel, complexity: queryComplexity } = classifyQuery(turnQueryText);
    logger.debug(`Query classified as '${queryComplexity}' — context injection level: ${JSON.stringify(ctxLevel)}`);

    const countBatch = (batch: CodeBuddyMessage[]): number => batch.length === 0
      ? 0
      : this.deps.tokenCounter.countMessageTokens(batch as Parameters<TokenCounter['countMessageTokens']>[0]);
    const incrementalTokenCounter = new IncrementalMessageTokenCounter(
      (batch) => this.deps.tokenCounter.countMessageTokens(
        batch as Parameters<TokenCounter['countMessageTokens']>[0],
      ),
    );
    // Tokens of the request really sent: prepared transcript, context blocks and
    // tool schemas. `messages` alone misses the last two, which can fill most of
    // a small local window.
    let inputTokens = incrementalTokenCounter.count(messages);
    // What a request carries besides `messages`, from the latest one sent.
    let requestOverheadTokens = 0;
    let sentTokens = inputTokens;
    let sentMessageCount = messages.length;
    const schemaTokenCache = new WeakMap<object, number>();
    const countSchemaTokens = (schemas: readonly object[]): number => schemas.reduce((total, schema) => {
      let tokens = schemaTokenCache.get(schema);
      if (tokens === undefined) {
        tokens = this.deps.tokenCounter.countTokens(JSON.stringify(schema));
        schemaTokenCache.set(schema, tokens);
      }
      return total + tokens;
    }, 0);
    /** Size of the next request: the last one plus what the round has added. */
    const projectedInputTokens = (): number => sentTokens + countBatch(messages.slice(sentMessageCount));
    /** Restart the projection after `messages` was rewritten in place. */
    const rebaseInputTokens = (): number => {
      sentTokens = incrementalTokenCounter.count(messages) + requestOverheadTokens;
      sentMessageCount = messages.length;
      return sentTokens;
    };
    yield {
      type: "token_count",
      tokenCount: inputTokens,
    };

    const retirement = process.env.CODEBUDDY_LESSON_RETIREMENT_REVIEW === 'true' &&
      !isolatedSharedHost && (!surface || surface === 'cli' || surface === 'cowork') && !readOnlySelfInspection &&
      !relationshipSafety && !conversationOnlyMemory
      ? await import('../lesson-retirement.js').then(m => m.openLessonRetirement(turnCwd)).catch(() => undefined)
      : undefined;
    const economizer = economizerEnabled() ? beginEconomizerTurn(turnCwd, this.economizerSession ??= newEconomizerSession(), usd => {
      this.config.recordSessionCost(0, 0, { promptTokens: 0, completionTokens: 0, reportedCostUsd: usd });
    }) : undefined;
    if (economizer && retirement) economizer.review = retirement;
    const economizerContext = includeSessionHandoff ? economizer?.initialContext() : null;
    if (economizerContext) messages.push({ role: 'system', content: economizerContext });
    for (const notice of economizer?.takeNotices() ?? []) yield { type: 'content', content: `\n${notice}\n` };

    const maxToolRounds = this.config.maxToolRounds;
    let toolRounds = 0;
    // A `content` event alone is lost by the sequential collector, which reads
    // history. Every early return records its reason in both transcripts, and
    // `turnError` tells headless, cron and dev-loop that the task did not finish.
    const recordEarlyStop = (reason: string): void => {
      const content = reason.trim();
      if (!content) return;
      history.push({ type: 'assistant', content, turnError: content, timestamp: new Date() });
      messages.push({ role: 'assistant', content });
    };
    // Calls of the latest assistant message. Any exit from the round closes the
    // ones still without a result, in both transcripts: an unanswered call looks
    // pending in the UI and is refused by providers on the next request.
    let openToolCalls: CodeBuddyToolCall[] = [];
    const toolCallProgress = new Map<string, 'started' | 'succeeded' | 'failed'>();
    /** Results already sent to the reader; history alone does not reach the UI. */
    const emittedToolResultIds = new Set<string>();
    const settleOpenToolCalls = (cause: string, wording?: string): StreamingChunk[] => {
      const calls = openToolCalls;
      openToolCalls = [];
      const events: StreamingChunk[] = [];
      for (const call of calls) {
        let entry = history.findLast(item => item.type === 'tool_result' && item.toolCall?.id === call.id);
        let modelText = entry?.content;
        if (!entry) {
          const progress = toolCallProgress.get(call.id);
          const failure: ToolResult = {
            success: false,
            error: wording ?? (progress === undefined
              ? `Not executed: ${cause}.`
              : progress === 'started'
                ? `The tool was started, but its result was not recorded: ${cause}.`
                : `The tool ran and ${progress}, but its output was not recorded: ${cause}.`),
          };
          modelText = failure.error;
          const toolResult = relationshipSafety ? relationshipSafeToolResultForDisplay(failure) : failure;
          const toolCall = relationshipSafety ? relationshipSafeToolCallsForDisplay([call])[0]! : call;
          entry = { type: 'tool_result', content: toolResult.error!, timestamp: new Date(), toolCall, toolResult };
          history.push(entry);
        }
        if (!emittedToolResultIds.has(call.id) && entry.toolCall && entry.toolResult) {
          emittedToolResultIds.add(call.id);
          events.push({ type: 'tool_result', toolCall: entry.toolCall, toolResult: entry.toolResult });
        }
        const answered = messages.some(item => item.role === 'tool' && item.tool_call_id === call.id);
        const announced = messages.some(item => item.role === 'assistant' && item.tool_calls?.some(tc => tc.id === call.id));
        if (announced && !answered) {
          messages.push({
            role: 'tool', content: modelText ?? entry.content, tool_call_id: call.id, name: call.function.name,
          } as CodeBuddyMessage);
        }
      }
      return events;
    };
    const recallErrors = process.env.CODEBUDDY_LESSON_ERROR_RECALL === 'true' &&
      !isolatedSharedHost && !readOnlySelfInspection && !relationshipSafety && !conversationOnlyMemory;
    const reliability = process.env.CODEBUDDY_TOOL_RELIABILITY_RANKING === 'true' &&
      !isolatedSharedHost && (!surface || surface === 'cli' || surface === 'cowork') && !readOnlySelfInspection && !relationshipSafety && !conversationOnlyMemory
      ? await import('./tool-reliability.js').then(m => m.openToolReliability(turnCwd)).catch(() => undefined)
      : undefined;
    const hints = process.env.CODEBUDDY_CAPABILITY_HINTS === 'true' &&
      !isolatedSharedHost && (!surface || surface === 'cli' || surface === 'cowork') && !readOnlySelfInspection &&
      !relationshipSafety && !conversationOnlyMemory
      ? await import('./capability-hints.js').then(m => new m.CapabilityHints()).catch(() => undefined)
      : undefined;
    const seenProblems = recallErrors ? new Set<string>() : undefined;
    let pendingLessonQuery: string | undefined;
    const promotedTools = new Set<string>();
    let observeSelection: ReturnType<ToolSelectionStrategy['observeSelection']> | undefined;
    const discovered = !isolatedSharedHost && process.env.CODEBUDDY_TOOL_SELECTION_FEEDBACK === 'true'
      ? new Set<string>() : undefined;
    // One guard per task: warnings/stops never leak into the next user turn.
    const loopGuard = new ToolLoopGuard(loadToolLoopGuardOptions());
    const actionRefusals = new ActionRefusalGuard();
    let actionRefusalsStopped = false;
    let hadVisibleHookRefusal = false;
    const pendingLoopDecisions: Exclude<ToolLoopDecision, { action: 'none' }>[] = [];
    let loopGuardStopped = false;
    // One stagnation detector per task: a single refocus hint, never a stop.
    const stagnation = new StagnationDetector();
    let pendingStagnationHint: string | null = null;
    let observationShortened = false;
    let totalOutputTokens = 0;
    let totalInputTokensForCost = 0;
    let providerPromptTokens = 0;
    let providerCompletionTokens = 0;
    let providerCachedTokens = 0;
    let providerReportedCostUsd = 0;
    let advisorPauseResumes = 0;
    const costParts: NonNullable<ProviderReportedUsage['costParts']> = [];
    let providerUsageRounds = 0;
    let providerCostRounds = 0;
    let providerUsageSeen = false;
    let allRoundCostsReported = true;
    let sessionCostRecorded = false;
    const turnProviderUsage = (): ProviderReportedUsage | undefined => {
      if (!providerUsageSeen) return undefined;
      // A partial invoice (one round billed, another not) is not a total.
      // Fall back to the price table instead of summing only the rounds that
      // happened to carry `usage.cost`.
      const invoiceComplete = providerUsageRounds > 0 && providerCostRounds === providerUsageRounds && allRoundCostsReported;
      return {
        ...(costParts.length ? { costParts } : {}),
        promptTokens: providerPromptTokens,
        completionTokens: providerCompletionTokens,
        ...(providerCachedTokens > 0 ? { cachedTokens: providerCachedTokens } : {}),
        ...(invoiceComplete ? { reportedCostUsd: providerReportedCostUsd, cost: providerReportedCostUsd } : {}),
      };
    };
    const recordTurnCost = (): number | undefined => {
      if (sessionCostRecorded) return undefined;
      const before = this.config.getSessionCost();
      let recordedCost: number | undefined;
      sessionCostRecorded = true;
      const baseProviderUsage = turnProviderUsage();
      const measuredMainCost = economizer?.mainCost();
      const providerUsage = baseProviderUsage && measuredMainCost !== undefined
        ? { ...baseProviderUsage, cost: measuredMainCost, reportedCostUsd: measuredMainCost }
        : baseProviderUsage;
      try {
        // Only pass provider usage when the provider reported one, so the
        // historical two-argument call (and its tests) stays byte-identical.
        const recorded = providerUsage
          ? this.config.recordSessionCost(totalInputTokensForCost, totalOutputTokens, providerUsage)
          : this.config.recordSessionCost(totalInputTokensForCost, totalOutputTokens);
        if (typeof recorded === 'number' && Number.isFinite(recorded)) {
          recordedCost = recorded;
        }
        recordedCost ??= Math.max(0, this.config.getSessionCost() - before);
      } catch (error) {
        logger.warn('Failed to record session cost', { error: getErrorMessage(error) });
      }
      try {
        this.config.recordTurnProviderUsage?.(providerUsage);
      } catch (error) {
        logger.warn('Failed to record provider turn usage', { error: getErrorMessage(error) });
      }
      return recordedCost;
    };

    // In-loop recovery budgets (Hermes parity): bound re-prompts WITHIN a turn
    // so a length-truncated or post-tool-empty response is recovered instead of
    // returned half-written. 0 disables. Per-turn counters.
    const parseRecoveryBudget = (raw: string | undefined, dflt: number): number => {
      const n = Number.parseInt(raw ?? '', 10);
      return Number.isFinite(n) && n >= 0 ? n : dflt;
    };
    const maxLengthContinuations = parseRecoveryBudget(process.env[clientRuntime.agentEnv.codebuddyMaxLengthContinuations], clientRuntime.agentDefaults.maxLengthContinuations);
    // One retry by default; the existing environment override can disable it.
    const maxEmptyRetries = parseRecoveryBudget(process.env[clientRuntime.agentEnv.codebuddyMaxEmptyRetries], agentRecoveryDefaults.maxEmptyRetries);
    let lengthContinuations = 0;
    let emptyRetries = 0;

    try {
      getProgressTracker().start(maxToolRounds);
    } catch { /* progress tracker optional */ }

    try {
      const pipeline = this.deps.middlewarePipeline;
      // New task: clear per-task middleware latching (quality-gate run count,
      // auto-repair attempts, verification one-shot warning). The pipeline is
      // built once and reused across tasks while toolRound restarts at 0, so
      // without this the gates would silently stay off after the first task(s).
      pipeline?.resetForNewTask?.();

      let terminateDetectedStreaming = false;
      let closingMessage = '';
      while (toolRounds < maxToolRounds) {
        if (artifactRepairPending && (await incompleteArtifacts(artifacts, turnCwd)).length === 0) {
          artifactRepairPending = false;
        }
        if (abortController?.signal.aborted) {
          recordEarlyStop(OPERATION_CANCELLED);
          yield { type: "content", content: `\n\n${OPERATION_CANCELLED}` };
          yield { type: "done" };
          return;
        }

        // Run before_turn middleware
        let autoThinkingLevel: 'high' | 'xhigh' | undefined;
        if (pipeline) {
          const ctx = this.buildMiddlewareContext(
            toolRounds, inputTokens, totalOutputTokens, history, messages, true, abortController, turnStart
          );
          const mwResult = await pipeline.runBeforeTurn(ctx);
          autoThinkingLevel = ctx.autoThinkingLevel;
          if (mwResult.action === 'stop') {
            if (mwResult.message) {
              recordEarlyStop(mwResult.message);
              yield { type: "content", content: `\n\n${mwResult.message}` };
            }
            yield { type: "done" };
            return;
          }
          if (mwResult.action === 'compact') {
            // Trigger context compaction IN PLACE — prepareMessages() is pure
            // and its discarded return made this action a silent no-op.
            const compacted = compactTurnMessagesInPlace(this.deps.contextManager, messages, {
              isolatedSharedHost,
              reservedTokens: requestOverheadTokens,
            });
            if (compacted) {
              incrementalTokenCounter.invalidate();
              inputTokens = rebaseInputTokens();
            }
            // S7: record a fork run at the compaction boundary for lineage.
            // No-op unless this session is linked to an observability run.
            const forkId = recordCompactionFork(
              getActiveRunStore(),
              this.deps.toolHandler.getRunId(),
            );
            if (forkId) this.deps.toolHandler.setRunId(forkId);
          }
          if (mwResult.action === 'warn' && mwResult.message) {
            yield { type: "content", content: `\n${mwResult.message}\n` };
            messages.push({
              role: 'system' as const,
              content: `<context type="middleware-hint">\n${mwResult.message}\n</context>`,
            });
          }
        }

        // Start every independent pre-request task before awaiting any of it.
        // Time-to-first-token is then bounded by the slowest task instead of the
        // sum of prompt building, tool selection, and context enrichment.
        const rebuildSystemPromptForQuery = this.deps.rebuildSystemPromptForQuery;
        const rebuiltSystemPromptPromise: Promise<string | StableDynamicSplit | null> =
          toolRounds === 0 &&
          rebuildSystemPromptForQuery &&
          !isolatedSharedHost
            ? rebuildSystemPromptForQuery(turnQueryText).catch((err) => {
                logger.warn('[agent-executor] query-aware SP rebuild failed', { error: String(err) });
                return null;
              })
            : Promise.resolve(null);

        // Profile-aware tool selection. For `lite` (small Ollama models),
        // shrink the tool set to a minimal, reliable core.
        const activeModelName = this.deps.client.getCurrentModel() ?? '';
        const modelToolConfig = getModelToolConfig(activeModelName);
        let selectionOpts: Parameters<typeof this.deps.toolSelectionStrategy.selectToolsForQuery>[1] =
          activeModelName ? { modelName: activeModelName } : {};
        const loopFlagTool = getImplementationTestLock()
          ? ['flag_inconsistent_test', 'str_replace_editor']
          : [];
        if (introspectionIntent === 'improve') {
          selectionOpts = {
            ...selectionOpts,
            // Improvement is not silently elevated: these are only model-facing
            // schemas. ToolHandler still applies the active permission, trust,
            // confirmation, and WritePolicy gates to every requested effect.
            alwaysInclude: ['self_describe', 'view_file', 'search', 'apply_patch', 'bash'],
            enableCaching: false,
          };
        } else if (isHeadlessLocalPromptCompact()) {
          selectionOpts = {
            ...selectionOpts,
            maxTools: HEADLESS_LOCAL_COMPACT_MAX_TOOLS,
            alwaysInclude: [...HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE, ...loopFlagTool],
          };
        } else if (modelToolConfig.promptProfile === 'lite') {
          selectionOpts = {
            ...selectionOpts,
            maxTools: clientRuntime.agentDefaults.conversationMaxTools,
            alwaysInclude: [...HEADLESS_LOCAL_COMPACT_ALWAYS_INCLUDE, ...loopFlagTool],
          };
        }
        if (!codeResearch) {
          const { runtimeInspectionTools, connectedFleetSurfaceTools } = await import('../../services/runtime-settings-context.js');
          const inspectionTools = [...new Set([
            ...(surface === 'cli' ? runtimeInspectionTools(turnQueryText) : []),
            ...connectedFleetSurfaceTools(),
          ])];
          if (inspectionTools.length) {
            // Fleet tools first (Qwen3.6 GGUF otherwise prefers bash and
            // shells list_peers) but they are ADDED to the guaranteed
            // default list, never substituted for it.
            const alwaysInclude = mergeAlwaysInclude(
              selectionOpts.alwaysInclude,
              inspectionTools,
            );
            if (alwaysInclude) {
              selectionOpts = { ...selectionOpts, alwaysInclude };
            }
          }
        }
        if (codeResearch) {
          selectionOpts = { ...selectionOpts, alwaysInclude: ['self_describe'] };
        }
        if (artifactRepairPending) {
          selectionOpts = { ...selectionOpts, enableCaching: false,
            alwaysInclude: [...new Set([...ARTIFACT_REPAIR_TOOLS, ...(selectionOpts.alwaysInclude ?? [])])],
          };
        }
        if (this.deps.client.isAnthropicNative?.() && messages[0]?.role === 'system') {
          selectionOpts = { ...selectionOpts, stableSession: messages[0] };
        }
        if (reliability) selectionOpts.reliability = reliability.scores;
        const selectionPromise = this.deps.toolSelectionStrategy.selectToolsForQuery(
          turnQueryText,
          selectionOpts,
        );

        // Build context in a scratch array while the prompt and tools are being
        // prepared. It is appended only after transcript preparation so the
        // existing compaction and repair ordering remains unchanged.
        const contextBlocks: CodeBuddyMessage[] = [
          ...fileMentionContextBlocks,
          ...jitContextBlocks,
        ];
        const lessonRunId = (retirement || process.env.CODEBUDDY_LESSON_OUTCOMES === 'true') &&
          !isolatedSharedHost && !readOnlySelfInspection && !relationshipSafety && !conversationOnlyMemory
          ? this.deps.toolHandler.getRunId?.() : undefined;
        let presentedLessons: readonly LessonItem[] | undefined;
        const onPresented = lessonRunId ? (items: readonly LessonItem[]) => {
          presentedLessons = items;
        } : undefined;
        const contextPromise = toolRounds === 0
          ? injectInitialContext(contextBlocks, {
              ...(onPresented && { onPresented }),
              ...(retirement && { includeLesson: retirement.include }),
              message: turnQueryText,
              introspectionText: introspectionTextForTurn,
              cwd: turnCwd,
              ctxLevel,
              loadWorkspaceContext: lazyGetWorkspaceContext,
              decisionContextProvider: this.getDecisionContextProvider(),
              icmBridgeProvider: this.getICMBridgeProvider(),
              codeGraphContextProvider: this.getCodeGraphContextProvider(),
              docsContextProvider: this.getDocsContextProvider(),
              isolatedSharedHost,
              includeSessionHandoff,
              ...(operationalRobotName ? { operationalRobotName } : {}),
              ...(introspectionIntent
                ? {
                    operationalRuntime: {
                      ...(activeModelName ? { model: activeModelName } : {}),
                      ...(providerName ? { provider: providerName } : {}),
                      ...(surface ? { surface } : {}),
                      ...(permissionMode ? { permissionMode } : {}),
                      ...configuredSensoryRuntime(surface),
                    },
                  }
                : {}),
            })
          : injectNextRoundContext(contextBlocks, {
              ...(onPresented && { onPresented }),
              ...(retirement && { includeLesson: retirement.include }),
              ...(pendingLessonQuery ? { lessonQuery: pendingLessonQuery } : {}),
              message: turnQueryText,
              introspectionText: introspectionTextForTurn,
              cwd: turnCwd,
              queryComplexity,
              collectiveGraph: ctxLevel.collectiveGraph,
              isolatedSharedHost,
            });

        pendingLessonQuery = undefined;
        const [rebuiltSystemPrompt, selectionResult] = await Promise.all([
          rebuiltSystemPromptPromise,
          selectionPromise,
          contextPromise,
        ]);

        const nativeChronology = this.deps.client.isAnthropicNative?.() === true &&
          getAnthropicCapabilities(activeModelName, this.deps.client.getBaseURL?.()).midConversationSystem;
        // Compatible snapshots accumulate system context, which current
        // compactors pin. Keep prospective chronology opt-in until their
        // retention at a compaction boundary is bounded (native is unchanged).
        const stableChronology = nativeChronology || (
          this.deps.client.isOpenAICompatible?.() === true &&
          process.env[clientRuntime.agentEnv.codebuddyOpenaiStableContext] === 'true'
        );
        // The current compatible builder already serializes its stable/runtime
        // boundary. Keep the legacy append-only adapter for older plain prompts.
        const promptForLegacy = rebuiltSystemPrompt ?? messages[0]?.content;
        const legacyAppendOnly = !stableChronology && (this.deps.client.isGemini?.() === true
          || promptForLegacy == null
          || (typeof promptForLegacy === 'string' && !promptForLegacy.includes('<context type="runtime">')));
        const firstMessage = messages[0];
        if (this.deps.client.isGemini?.() && firstMessage?.anthropic_stable) this.systemPrefixSealed = true;
        if (stableChronology) {
          contextBlocks.unshift(...(nativeChronology ? prepareAnthropicSystem : prepareCompatibleSystem)(messages, rebuiltSystemPrompt));
          incrementalTokenCounter.invalidate();
        } else if (typeof rebuiltSystemPrompt === 'string' && rebuiltSystemPrompt && firstMessage && firstMessage.role === 'system') {
          if (!legacyAppendOnly || !this.systemPrefixSealed) {
            firstMessage.content = rebuiltSystemPrompt;
            incrementalTokenCounter.invalidate();
          } else {
            appendMemoryIfChanged(messages, rebuiltSystemPrompt);
            appendEnvironmentFromVolatile(messages, splitVolatileSuffix(rebuiltSystemPrompt).volatile);
          }
        }

        let tools = codeResearch
          ? selectionResult.tools.filter(tool => tool.function.name === 'self_describe')
          : selectionResult.tools;
        if (economizer) {
          tools = economizer.filterTools(tools, [...promotedTools, ...requiredToolsForQuery(turnQueryText), ...loopFlagTool, ...(artifactRepairPending ? ARTIFACT_REPAIR_TOOLS : []), ...(codeResearch ? ['self_describe'] : [])]);
          for (const notice of economizer.takeNotices()) yield { type: 'content', content: `\n${notice}\n` };
        }
        if (conversationOnlyMemory) {
          tools = tools.filter(tool => !PERSISTENT_MEMORY_WRITE_TOOLS.has(tool.function.name));
        }
        if (!codeResearch && isHeadlessLocalPromptCompact()) {
          // Cap ordinary RAG hits while preserving the core and tools explicitly
          // discovered during this user turn.
          const beforeCount = tools.length;
          const beforeNames = tools.map((tool) => tool.function.name);
          tools = capCompactToolList(tools, HEADLESS_LOCAL_COMPACT_MAX_TOOLS, [
            ...loopFlagTool,
            ...(artifactRepairPending ? ARTIFACT_REPAIR_TOOLS : []),
            ...requiredToolsForQuery(turnQueryText),
          ], [...promotedTools]);
          if (tools.length < beforeCount) {
            const kept = new Set(tools.map((tool) => tool.function.name));
            const dropped = beforeNames.filter((name) => !kept.has(name));
            logger.debug(
              `compact tool ceiling: ${beforeCount} schemas → ${tools.length} ` +
              `(ordinary budget ${HEADLESS_LOCAL_COMPACT_MAX_TOOLS}); dropped ${dropped.join(', ')}`,
            );
          }
        }
        tools = tools.filter(tool => !userDataToolRefusal(
          tool.function.name,
          catalogMetadataFor(tool.function.name)?.effect === 'read',
        ));
        // Gate the provider surface, not just execution: advertising forbidden
        // schemas invites repeated denials (and wastes entire planning rounds).
        // Re-evaluate each round, including cached/expanded tool selections.
        // Keep the selected catalogue in the cache. Permission/mode restrictions
        // apply to each request, not to later requests after /code or approval.
        const cacheCandidate = tools;
        // Operating-mode allowlist (ask/plan) gates this request only, after the cache
        // candidate is taken, so /code restores the full selected catalogue.
        tools = tools.filter(tool => isToolOfferedInCurrentMode(tool.function.name));
        let forcedChatOnlyToolRunModel: string | null = null;
        if (toolRounds === 0) {
          this.deps.toolSelectionStrategy.cacheTools(cacheCandidate, activeModelName);
        }

        // Models explicitly marked chat-only must not see callable schemas.
        if (activeModelName && modelToolConfig.supportsToolCalls === false && tools.length > 0) {
          if (process.env[clientRuntime.agentEnv.grokForceTools] === 'true') {
            forcedChatOnlyToolRunModel = activeModelName;
          } else {
            logger.debug(
              `[agent-executor] supportsToolCalls=false for ${activeModelName} — dropping ${tools.length} tools from chat call`,
            );
            tools = [];
          }
        }

        const turnExecutionExtra: Record<string, unknown> | undefined = introspectionIntent || surface === 'cli' || conversationOnlyMemory
          ? {
              ...(activeModelName ? { model: activeModelName } : {}),
              ...(providerName ? { provider: providerName } : {}),
              ...(surface ? { surface } : {}),
              ...(permissionMode ? { permissionMode } : {}),
              ...(operationalRobotName
                ? { robotName: operationalRobotName }
                : {}),
              maxToolRounds,
              exposedToolNames: tools.map((tool) => tool.function.name),
              introspectionIntent,
              ...(conversationOnlyMemory ? { persistToolResults: false } : {}),
            }
          : undefined;

        // Everything the request carries besides the transcript, built first: its
        // size decides how much room the transcript has.
        const requestBlocks: CodeBuddyMessage[] = [...contextBlocks];
        if (codeResearch) {
          requestBlocks.push({ role: 'system', content:
            'Research your actual implementation using self_describe: operation=list/read/search, relative src/ paths (source checkout) or dist/ paths (installed package). Search literal symbols, read relevant code, and cite paths and line numbers. Only this confined read-only tool is exposed for this turn. Do not mistake the user project for your implementation. Do not claim a code graph is available without evidence.' });
        }
        if (surface === 'cli') {
          const { formatRuntimeSettingsContext } = await import('../../services/runtime-settings-context.js');
          requestBlocks.push({ role: 'system', content: formatRuntimeSettingsContext({
            surface, model: activeModelName, provider: providerName, maxToolRounds,
          }) });
        } else {
          // P5: other surfaces have no runtime_settings block; only a non-default
          // code_exec policy needs its short guidance.
          const { resolveCodeExecPolicy, CODE_EXEC_PREFER_HINT, CODE_EXEC_OFF_NOTICE } = await import('../../config/code-exec-policy.js');
          const codeExecPolicy = resolveCodeExecPolicy(activeModelName ?? undefined);
          if (codeExecPolicy.policy !== 'offer') {
            requestBlocks.push({
              role: 'system',
              content: `<code_exec_policy policy="${codeExecPolicy.policy}" source="${codeExecPolicy.source}">\n${codeExecPolicy.policy === 'prefer' ? CODE_EXEC_PREFER_HINT : CODE_EXEC_OFF_NOTICE}\n</code_exec_policy>`,
            });
          }
        }
        // Re-added to every round, never persisted in the session.
        const turnBlocks: CodeBuddyMessage[] = [];
        if (emotionalPresenceContext) {
          turnBlocks.push({
            role: 'system',
            content: `<interaction_context ephemeral="true">\n${emotionalPresenceContext}\n</interaction_context>`,
          });
        }
        if (currentTurnContext) {
          turnBlocks.push({
            role: 'system',
            content: `<companion_current_turn_context ephemeral="true">\n${currentTurnContext}\n</companion_current_turn_context>`,
          });
        }
        if (turnLocationContext) {
          // Already a complete, rounded <location_context> block built by the
          // WS layer; per-request only, never pushed into messages/history. It
          // is re-added to every round of the turn, after the persisted slice.
          turnBlocks.push({ role: 'system', content: turnLocationContext });
        }
        if (hints) {
          try {
            const hint = hints.suggest(turnQueryText, tools.map(t => t.function.name), selectionResult.selection?.scores,
              activeModelName, this.deps.toolSelectionStrategy.getConfig().allowedToolNames);
            if (hint) turnBlocks.push({ role: 'system', content: '<interaction_context ephemeral="true"><capability_hint>' + hint + '</capability_hint></interaction_context>' });
          } catch { logger.debug('Capability hints unavailable'); }
        }
        const schemaTokens = countSchemaTokens(tools);
        const turnBlockTokens = countBatch(turnBlocks);
        const requestBlockTokens = countBatch(requestBlocks);
        let preparedMessages = prepareTurnMessages(this.deps.contextManager, messages, {
          isolatedSharedHost,
          reservedTokens: requestBlockTokens + turnBlockTokens + schemaTokens,
        });
        preparedMessages.push(...requestBlocks);
        if (stableChronology && !nativeChronology) {
          // Native runtime context is request-only, never session history.
          // Persist compatible opt-in chronology exactly as sent; later rounds append new state.
          // Done BEFORE the turn-scoped blocks are added below: @file contents,
          // the companion current-turn context and the position block are
          // re-added to every round and must not outlive the turn.
          const turnScoped = new Set<CodeBuddyMessage>(fileMentionContextBlocks);
          messages.push(...structuredClone(
            requestBlocks.filter((m) => !turnScoped.has(m)),
          ));
          incrementalTokenCounter.invalidate();
        }
        preparedMessages.push(...turnBlocks);
        // Context warning — always check regardless of pipeline state
        {
          const contextWarning = this.deps.contextManager.shouldWarn(preparedMessages);
          if (contextWarning.warn) {
            logger.warn(contextWarning.message);
            yield { type: "content", content: `\n${contextWarning.message}\n` };

            // --- Native Engine pre-compaction memory flush (streaming path) ---
            try {
              const { getPrecompactionFlusher } = await import('../../context/precompaction-flush.js');
              const flusher = getPrecompactionFlusher();
              await flusher.flush(
                preparedMessages.filter(m => m.role !== 'system').map(m => ({
                  role: m.role as 'user' | 'assistant',
                  content: typeof m.content === 'string' ? m.content : '',
                })),
                async (flushMsgs) => {
                  const r = await this.deps.client.chat(
                    flushMsgs.map(m => ({ role: m.role, content: m.content })),
                    [],
                  );
                  return r.choices[0]?.message?.content ?? 'NO_REPLY';
                },
                turnCwd,
              );
            } catch {
              // non-critical
            }
          }
        }

        this.deps.streamingHandler.reset();
        let steeringRequestedDuringText = false;
        let streamObservedToolCalls = false;
        let streamEmittedVisibleDelta = false;
        // The stream and final assistant message use the same slot order.
        // Keep the ID chosen for each slot even as its arguments accumulate.
        const roundToolCallIds = new Map<number, string>();
        const assignToolCallIds = (calls: CodeBuddyToolCall[]): CodeBuddyToolCall[] => calls.map((call, index) => {
          let id = roundToolCallIds.get(index);
          if (id === undefined) {
            id = call.id;
            if (typeof id !== 'string' || !id.trim() || usedToolCallIds.has(id)) {
              do {
                id = newToolCallId('tool');
              } while (usedToolCallIds.has(id));
            }
            roundToolCallIds.set(index, id);
            usedToolCallIds.add(id);
          }
          return call.id === id ? call : { ...call, id };
        });
        let providerDeltaObserved = false;
        const voiceProvenance = surface === 'voice' && process.env[clientRuntime.agentEnv.codebuddyVoiceActShort] === 'true'
          ? { origin: 'provider' as const } : {};

        // Stall guard: some backends (ChatGPT/Codex OAuth observed) accept
        // the request then never send a byte — without a bound this loop
        // hangs FOREVER (turns stuck for hours in Cowork and headless waves).
        // Fail fast with a clear error instead; the caller/user retries.
        if (legacyAppendOnly) {
          preparedMessages = sealAppendOnlyTranscript(messages, preparedMessages, { date: new Date().toISOString().slice(0, 10), directory: turnCwd });
          this.systemPrefixSealed = true;
          // The historical field is shared with compatible providers and persists
          // the sealed prefix across Gemini --continue / --resume invocations.
          if (this.deps.client.isGemini?.() && messages[0]?.role === 'system') messages[0].anthropic_stable = true;
        }
        // Counted last: sealing above may still rewrite the outbound transcript.
        const transcriptTokens = incrementalTokenCounter.count(messages);
        const sentTranscriptTokens = preparedMessages === messages
          ? transcriptTokens
          : messages.every((item, index) => preparedMessages[index] === item)
            ? transcriptTokens + countBatch(preparedMessages.slice(messages.length))
            : countBatch(preparedMessages);
        // What stays outside `messages`. Not a difference with the transcript:
        // the outbound copy may be lighter once old results are slimmed.
        requestOverheadTokens = schemaTokens + (legacyAppendOnly
          ? Math.max(0, sentTranscriptTokens - transcriptTokens)
          : turnBlockTokens + (stableChronology && !nativeChronology
            ? countBatch(fileMentionContextBlocks)
            : requestBlockTokens));
        sentTokens = sentTranscriptTokens + schemaTokens;
        sentMessageCount = messages.length;
        inputTokens = sentTokens;
        const priorInput = totalInputTokensForCost;
        const targetIsLocal = this.deps.client.isEffectiveTargetLocal?.() ?? isLocalLlmProvider();
        if (targetIsLocal) yield { type: 'prompt_progress', promptProgress: { inputTokens } };
        const progress = startHeadlessPromptProgress({ inputTokens, targetIsLocal });
        if (lessonRunId && presentedLessons?.length) {
          try {
            const conversationId = retirement ? this.deps.toolHandler.getConversationSessionId?.() : undefined;
            const observe = await getActiveRunStore()?.lessonObserver(lessonRunId, turnCwd, retirement, conversationId);
            observe?.(presentedLessons);
          } catch { logger.debug('Lesson presentation tracking unavailable'); }
        }
        if (discovered && !observeSelection) {
          observeSelection = this.deps.toolSelectionStrategy.observeSelection(tools);
        }
        // A search hit can still be filtered out or have no model-facing schema.
        const rediscovered = discovered?.size
          ? new Set(tools.map(tool => tool.function.name).filter(name => discovered.has(name))) : undefined;
        const streamFactory = () => {
          const requestAbort = new AbortController();
          const parentSignal = abortController?.signal;
          const onParentAbort = (): void => requestAbort.abort(parentSignal?.reason);
          if (parentSignal?.aborted) onParentAbort();
          else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
          const source = this.deps.client.chatStream(
          preparedMessages,
          tools,
          {
            streamRetry: false,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(autoThinkingLevel ? { autoThinkingLevel } : {}),
            // An explicit request to inspect implementation needs an observation
            // before an answer. Only the confined self_describe reader is exposed.
            ...((artifactRepairPending || (codeResearch && toolRounds === 0)) && tools.length ? { tool_choice: 'required' as const } : {}),
            turnMetrics: {
              recorder: getTurnMetricsRecorder(),
              inputTokens,
              getOutputTokens: () => this.deps.streamingHandler.getTokenCount() || 0,
            },
            signal: requestAbort.signal,
          },
          this.config.isGrokModel() &&
            this.deps.toolSelectionStrategy.shouldUseSearchFor(turnQueryText)
            ? { search_parameters: { mode: "auto" } }
            : { search_parameters: { mode: "off" } },
          );
          const guardOptions = {
            suspendAware: targetIsLocal,
            onStall: () => requestAbort.abort(),
            firstTokenTimeoutMs: () => resolveFirstTokenStallTimeoutMs(inputTokens, process.env, { targetIsLocal }),
          };
          return (async function* () {
            try { yield* withStallGuard(source, resolveInterChunkStallTimeoutMs(process.env, { targetIsLocal }), guardOptions); }
            finally {
              parentSignal?.removeEventListener('abort', onParentAbort);
              requestAbort.abort();
            }
          })();
        };
        let streamStarted = false;
        totalInputTokensForCost += inputTokens;
        let economizerUsage: EconomizerUsage | undefined;
        try {
        for await (const streamEvent of withLlmStreamRetry(streamFactory, {
          maxRetries: clientRuntime.agentDefaults.streamRetries,
          baseDelayMs: clientRuntime.agentDefaults.streamRetryDelayMs,
          ...(abortController?.signal ? { signal: abortController.signal } : {}),
        })) {
          streamStarted = true; // A chunk or a retry means there was an earlier attempt.
          if (streamEvent.type === 'retry') {
            // A retry after bytes were already shown would concatenate the
            // abandoned fragment with the new attempt (hybrid answer). Align
            // with the mid-stream integrity rule: retry only when nothing
            // visible has been yielded.
            if (streamEmittedVisibleDelta) {
              throw new Error(
                'Réponse interrompue après un fragment déjà rendu ; retry refusé pour éviter une réponse hybride.',
              );
            }
            this.deps.streamingHandler.reset();
            streamObservedToolCalls = false;
            yield {
              type: 'reasoning',
              reasoning: `Reconnexion ${streamEvent.retry}/${streamEvent.maxRetries}`,
            };
            continue;
          }
          const chunk = streamEvent.value;
          if (economizer) {
            const usage = (chunk as { usage?: EconomizerUsage }).usage;
            if (usage) economizerUsage = { ...economizerUsage, ...usage };
          }
          if (!providerDeltaObserved && (chunk as RawStreamingChunk).choices?.some(choice => choice.delta?.content)) {
            providerDeltaObserved = true;
            if (surface === 'voice') traceVoiceLatency('act_provider_first_delta');
          }
          if (abortController?.signal.aborted) {
            recordEarlyStop(OPERATION_CANCELLED);
            yield { type: "content", content: `\n\n${OPERATION_CANCELLED}` };
            yield { type: "done" };
            return;
          }

          const result = this.deps.streamingHandler.accumulateChunk(chunk as RawStreamingChunk);
          if (result.displayContent || result.reasoningContent || result.hasNewToolCalls) progress.onFirstToken();

          if (result.reasoningContent && !relationshipSafety && !guardGenerativeSelfInspection) {
            yield { type: "reasoning", reasoning: result.reasoningContent };
          }

          if (result.hasNewToolCalls && result.toolCalls) {
            streamObservedToolCalls = true;
            streamEmittedVisibleDelta = true;
            const announcedCalls = assignToolCallIds(result.toolCalls);
            yield {
              type: "tool_calls",
              toolCalls: relationshipSafety
                ? relationshipSafeToolCallsForDisplay(announcedCalls)
                : announcedCalls,
            };
          }

          if (result.displayContent && !relationshipSafety && !guardGenerativeSelfInspection && artifacts.length === 0) {
            streamEmittedVisibleDelta = true;
            yield { type: "content", content: result.displayContent, ...voiceProvenance };
          }

          if (result.shouldEmitTokenCount && result.tokenCount !== undefined) {
            yield { type: "token_count", tokenCount: inputTokens + result.tokenCount };
          }

          // Steering is safe only while this response is still pure text. Do
          // not consume the queue yet: the accumulated message is authoritative
          // and may reveal a tool call in the same chunk.
          if (
            !streamObservedToolCalls &&
            this.deps.messageQueue?.hasSteeringMessage()
          ) {
            steeringRequestedDuringText = true;
            break;
          }
        }
        } catch (error) {
          if (!streamStarted && error instanceof BeforeSendError) totalInputTokensForCost = priorInput;
          throw error;
        } finally {
          progress.stop();
        }

        // Before the flush: a recognised call must not be shown as text.
        if (tools.length > 0 && !this.deps.streamingHandler.hasYieldedToolCalls()) {
          const extracted = this.deps.streamingHandler.extractToolCalls(tools.map(tool => tool.function.name));
          if (extracted.toolCalls.length > 0) {
            const announcedCalls = assignToolCallIds(extracted.toolCalls);
            yield {
              type: "tool_calls",
              toolCalls: relationshipSafety
                ? relationshipSafeToolCallsForDisplay(announcedCalls)
                : announcedCalls,
            };
          }
        }

        const trailingDisplayContent = this.deps.streamingHandler.flushDisplayContent?.() ?? '';
        if (
          trailingDisplayContent &&
          !relationshipSafety &&
          !guardGenerativeSelfInspection && artifacts.length === 0
        ) {
          yield { type: 'content', content: trailingDisplayContent, ...voiceProvenance };
        }

        const accumulatedMessage = this.deps.streamingHandler.getAccumulatedMessage();
        // Sanitize streamed assistant content: strip model control tokens and invisible chars
        let toolCalls = accumulatedMessage.tool_calls;
        if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          const filteredToolCalls = assignToolCallIds(toolCalls).filter((toolCall) => !isIgnorableControlToolCall(toolCall));
          if (filteredToolCalls.length !== toolCalls.length) {
            logger.debug('[agent-executor] dropped hallucinated control tool calls', {
              dropped: toolCalls.length - filteredToolCalls.length,
              kept: filteredToolCalls.length,
            });
          }
          toolCalls = filteredToolCalls.length > 0 ? filteredToolCalls : undefined;
        }
        if (codeResearch && toolCalls?.some(call => call.function.name !== 'self_describe')) {
          const refusal = 'Code inspection is read-only; the requested tool is not available in this inspection turn.';
          recordEarlyStop(refusal);
          // The stream already showed these calls to the reader.
          if (streamObservedToolCalls) {
            for (const toolCall of toolCalls) {
              yield { type: 'tool_result', toolCall, toolResult: { success: false, error: refusal } };
            }
          }
          yield { type: 'content', content: refusal };
          yield { type: 'done' };
          return;
        }
        if (relationshipSafety && Array.isArray(toolCalls)) {
          toolCalls = toolCalls.map(prepareRelationshipSafeInteractiveToolCall);
        }
        const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
        // Pre-fallback raw content — used by in-loop recovery to tell a real
        // partial answer (retry-able) from a truly empty turn (give up).
        const streamedContentRaw = (accumulatedMessage.content || "").trim();
        const streamFinishReason = accumulatedMessage.finishReason;
        let rawStreamedContent = accumulatedMessage.content || "";
        if (forcedChatOnlyToolRunModel && !hasToolCalls && !rawStreamedContent.trim()) {
          rawStreamedContent =
            `Blocked: ${forcedChatOnlyToolRunModel} is configured as a chat-only local model and ` +
            'returned no structured tool call even with GROK_FORCE_TOOLS=true. ' +
            `Use a tool-capable model such as ${fallbackData.autonomyDefaults.toolCapableExample} for goals that need shell/tools.`;
          if (!relationshipSafety && !guardGenerativeSelfInspection) {
            yield { type: "content", content: `${rawStreamedContent}\n`, ...voiceProvenance };
          }
        }
        // The "Using tools..." placeholder is only legitimate when this turn
        // actually carries tool_calls. An empty provider reply without tools
        // must not be rewritten into a plausible assistant message.
        const synthesizedToolFallback = !rawStreamedContent.trim() && hasToolCalls;
        if (synthesizedToolFallback) {
          rawStreamedContent = "Using tools to help you...";
        }
        const sanitizedContent = sanitizeAssistantOutput(rawStreamedContent);
        const guardedContent = relationshipSafety
          ? guardRelationshipReply(sanitizedContent)
          : null;
        let content = guardedContent?.response ?? sanitizedContent;
        if (guardGenerativeSelfInspection) {
          content = guardLisaOperationalSelfInspectionReply(
            content,
            introspectionTextForTurn,
          );
        }
        if (guardedContent?.intervened) {
          logger.warn('[agent-executor] relationship safety gate rewrote persisted output', {
            issues: guardedContent.issues,
          });
        }

        // A steer may interrupt a role-only or reasoning-only delta. Consume it
        // before the empty-response guard, without persisting an empty assistant.
        if (steeringRequestedDuringText && !hasToolCalls && !content.trim()) {
          const steering = this.deps.messageQueue?.consumeSteeringMessage();
          if (steering) {
            totalOutputTokens += this.deps.streamingHandler.getTokenCount() || 0;
            allRoundCostsReported = false;
            yield { type: 'steer', steer: { content: steering.content, source: steering.source } };
            messages.push(steeringMessage(steering.content));
            history.push({ type: 'user', content: steering.content, timestamp: steering.timestamp });
            continue;
          }
        }

        // D1: empty provider response (no tools, no length truncation).
        // Retry is bounded and configurable via CODEBUDDY_MAX_EMPTY_RETRIES, including
        // the first turn. Exhaustion throws so the caller and transcript get an
        // honest failure — never an empty or fabricated assistant message.
        if (!hasToolCalls && !content.trim() && streamFinishReason !== 'length' && streamFinishReason !== 'pause_turn') {
          if (!abortController?.signal.aborted && emptyRetries < maxEmptyRetries) {
            emptyRetries++;
            logger.warn('[agent-executor] empty provider response, retrying', {
              attempt: emptyRetries,
              max: maxEmptyRetries,
            });
            messages.push({
              role: 'user',
              content: toolRounds > 0
                ? 'Your last response was empty. Use the results of the tool calls you just made to continue the task and produce your answer.'
                : 'Your last response was empty. Please produce your answer now.',
            });
            continue;
          }
          const logPath = getDiagnosticLogPath();
          throw new Error(`Empty provider response: the model returned no text or tool calls${emptyRetries ? ' after retrying' : ''}. Try again, or choose another model with /model (CLI: buddy --model <model>). ${logPath ? `Diagnostic log: ${logPath}` : 'Logging is disabled; set LOG_FILE to a file path for diagnostics.'}`);
        }

        if (
          (relationshipSafety || guardGenerativeSelfInspection) &&
          content &&
          !(synthesizedToolFallback && hasToolCalls)
        ) {
          // The outer last-mile gate buffers the complete agent turn. Explicit
          // spacing keeps a genuine pre-tool preamble and the final answer from
          // being concatenated into one word after per-round trimming.
          yield { type: 'content', content: `${content}\n\n`, ...voiceProvenance };
        }

        const persistedAssistantContent = synthesizedToolFallback
          ? null
          : content;
        const assistantEntry: ChatEntry = {
          type: "assistant",
          content: persistedAssistantContent ?? '',
          timestamp: new Date(),
          toolCalls: toolCalls,
        };
        history.push(assistantEntry);
        // Native Anthropic messages replay their tool_use blocks directly.
        let nativeToolIndex = 0;
        const anthropicContent = accumulatedMessage.anthropic_content?.map(block => {
          if (block.type !== 'tool_use') return block;
          const id = roundToolCallIds.get(nativeToolIndex++);
          return id !== undefined && id !== block.id ? { ...block, id } : block;
        });
        messages.push({
          role: 'assistant',
          content: persistedAssistantContent,
          tool_calls: toolCalls,
          ...(accumulatedMessage.anthropic_advisor_state ? { anthropic_advisor_state: accumulatedMessage.anthropic_advisor_state } : {}),
          ...(anthropicContent ? { anthropic_content: anthropicContent } : {}),
        });

        const currentOutputTokens = this.deps.streamingHandler.getTokenCount() || 0;
        totalOutputTokens += currentOutputTokens;

        // Sum the provider's own counters across rounds: one HTTP completion can
        // cost several provider calls, exactly like the cost accounting above.
        if (economizer) economizer.recordMain(quotedUsageCost(activeModelName, economizerUsage, economizer.config, {
          local: this.deps.client.isEffectiveTargetLocal?.() === true,
          subscription: this.deps.client.isSubscriptionAuth?.() === true,
        }));
        const roundProviderUsage = this.deps.streamingHandler.getProviderUsage?.();
        const roundInvoice = roundProviderUsage?.cost ?? roundProviderUsage?.reportedCostUsd;
        if (roundInvoice === undefined) allRoundCostsReported = false;
        if (roundProviderUsage) {
          if (roundProviderUsage.costParts) costParts.push(...roundProviderUsage.costParts);
          providerUsageSeen = true;
          providerUsageRounds += 1;
          providerPromptTokens += roundProviderUsage.promptTokens ?? 0;
          providerCompletionTokens += roundProviderUsage.completionTokens ?? 0;
          if (
            typeof roundProviderUsage.cachedTokens === 'number'
            && Number.isFinite(roundProviderUsage.cachedTokens)
            && roundProviderUsage.cachedTokens > 0
          ) {
            providerCachedTokens += roundProviderUsage.cachedTokens;
          }
          if (
            typeof roundInvoice === 'number'
            && Number.isFinite(roundInvoice)
            && roundInvoice >= 0
          ) {
            providerReportedCostUsd += roundInvoice;
            providerCostRounds += 1;
          }
        }
        yield { type: "token_count", tokenCount: inputTokens + totalOutputTokens };

        if (streamFinishReason === 'pause_turn') {
          if (++advisorPauseResumes > getAdvisorSettings().max_pause_resumes) throw new Error('Advisor pause resume limit reached');
          continue;
        }

        if (steeringRequestedDuringText && !hasToolCalls) {
          const steering = this.deps.messageQueue?.consumeSteeringMessage();
          if (steering) {
            yield { type: 'steer', steer: { content: steering.content, source: steering.source } };
            messages.push(steeringMessage(steering.content));
            history.push({
              type: 'user',
              content: steering.content,
              timestamp: steering.timestamp,
            });
            continue;
          }
        }

        if (toolCalls && toolCalls.length > 0) {
          openToolCalls = [...toolCalls];
          await this.deps.checkpointSession?.(history);
          toolRounds++;
          // Progress is measured in tool ROUNDS — the same unit as the
          // denominator (`maxToolRounds`). Counting one update per tool CALL
          // made the numerator (calls) diverge from the denominator (rounds)
          // whenever a round carried several parallel calls, reporting
          // >100% and a negative ETA (journal 2026-10-04: 225/150 done).
          try {
            getProgressTracker().update(`round-${toolRounds}`, 'completed');
          } catch { /* progress optional */ }

          // Pre-check cost limit before executing tools (estimate only — no side effects).
          // Input is the turn cumulative (every round already billed), like the output.
          const costLimitReached = this.config.estimateSessionCostLimitReached(totalInputTokensForCost, totalOutputTokens);
          const streamToolCallsToExecute = this.config.singleToolMode
            ? toolCalls.slice(0, 1)
            : toolCalls;

          // The earlier tool_calls chunk may contain incomplete streamed JSON.
          // Mark the response boundary even when the budget rejects all calls.
          if (surface === 'cli' && process.env.CODEBUDDY_HEADLESS_LIVE_EVENTS === 'true') {
            yield { type: 'tool_calls_ready', toolCalls: costLimitReached ? toolCalls : streamToolCallsToExecute };
          }

          if (costLimitReached) {
            const sessionCost = this.config.getSessionCost();
            const sessionCostLimit = this.config.getSessionCostLimit();
            yield* settleOpenToolCalls('cost limit', 'Skipped because the session cost limit was reached before tool execution.');
            const costStop = `Session cost limit reached ($${sessionCost.toFixed(2)} / $${sessionCostLimit.toFixed(2)}). Stopping before tool execution.`;
            recordEarlyStop(costStop);
            yield { type: "content", content: `\n\n${costStop}` };
            yield { type: "done" };
            return;
          }

          // Single-tool mode executes only the first call. The remaining calls
          // still receive synthetic results below so the provider transcript
          // never contains an unresolved assistant tool call.
          const deferredToolCalls = this.config.singleToolMode
            ? toolCalls.slice(1)
            : [];

          if (deferredToolCalls.length > 0) {
            logger.debug(`Single-tool mode (stream): skipped ${deferredToolCalls.length} extra tool calls`);
          }

          if (!this.deps.streamingHandler.hasYieldedToolCalls()) {
            yield {
              type: "tool_calls",
              toolCalls: relationshipSafety
                ? relationshipSafeToolCallsForDisplay(streamToolCallsToExecute)
                : streamToolCallsToExecute,
            };
          }

          const executionBatches = createOrderedToolBatches(
            streamToolCallsToExecute,
            (toolCall) => this.isToolParallelizable(toolCall),
          );

          let latestDesktopScreenshot: string | undefined;
          // One attempt that frees nothing will free nothing for the next call.
          let compactionExhausted = false;
          toolExecution: for (const batch of executionBatches) {
            inputTokens = projectedInputTokens();
            // Compaction mutates shared transcript state, so keep this preflight
            // ordered even when the calls themselves are safe to run together.
            for (const toolCall of batch) {
              try {
                const toolArgs = JSON.parse(toolCall.function.arguments || '{}');
                const estimatedTokens = estimateToolResultTokens(toolCall.function.name, toolArgs);
                const modelName = this.deps.client.getCurrentModel();
                const modelConfig = getModelToolConfig(modelName);
                const contextWindow = modelConfig.contextWindow ?? clientRuntime.agentDefaults.fallbackContextTokens;
                if (!compactionExhausted && shouldCompactBeforeToolExec(inputTokens, estimatedTokens, contextWindow)) {
                  logger.debug('Proactive compaction (stream): compacting before tool execution', {
                    toolName: toolCall.function.name,
                    inputTokens,
                    estimatedTokens,
                    contextWindow,
                  });
                // The results of this round's calls are pushed after execution:
                // name them so repair does not close them with a synthetic
                // '[result lost during compaction]' that would then win over
                // the real output.
                const compacted = compactTurnMessagesInPlace(this.deps.contextManager, messages, {
                  isolatedSharedHost,
                  reservedTokens: requestOverheadTokens,
                  pendingToolCallIds: toolCalls
                    .map((call) => call.id)
                    .filter((id): id is string => typeof id === 'string' && id.length > 0),
                });
                if (compacted) {
                  incrementalTokenCounter.invalidate();
                  inputTokens = rebaseInputTokens();
                } else compactionExhausted = true;
                }
              } catch { /* proactive compaction is non-critical */ }
            }

            const outcomes = await executeBoundedInOrder<CodeBuddyToolCall, ToolExecutionOutcome>(
              batch,
              async (toolCall) => {
                const startedAt = Date.now();
                if (actionRefusalsStopped || loopGuard.hasStopped) {
                  return { result: { success: false, error: 'Tool skipped: turn stopped by the action/loop guard' }, startedAt, streamChunks: [] };
                }
                if (abortController?.signal.aborted) {
                  return {
                    result: abortedToolResult(startedAt),
                    startedAt,
                    streamChunks: [],
                  };
                }
                if (
                  relationshipSafety &&
                  (isBlockedRelationshipInteractiveToolCall(toolCall) ||
                    unsafeRelationshipOutboundToolCall(toolCall))
                ) {
                  logger.warn('[agent-executor] relationship safety blocked outbound tool call', {
                    toolName: toolCall.function.name,
                  });
                  return {
                    blockedContent: 'Relationship safety policy blocked manipulative outbound content.',
                    startedAt,
                    streamChunks: [],
                  };
                }

                if (conversationOnlyMemory && PERSISTENT_MEMORY_WRITE_TOOLS.has(toolCall.function.name)) {
                  return {
                    result: { success: false, error: 'The current user requested conversation-only memory. Keep these facts in the conversation history; do not persist them with memory tools. Continue the task from the restored conversation.' },
                    startedAt,
                    streamChunks: [],
                  };
                }
                if (cancelledDelay(turnQueryText, toolCall)) {
                  return {
                    result: { success: false, error: 'Delay blocked by the current user instruction: do not repeat sleep. Continue the remaining task without this delay.' },
                    startedAt,
                    streamChunks: [],
                  };
                }

                const streamPreHook = await runPreToolUseHook(process.cwd(), toolCall);
                if (!streamPreHook.allowed) {
                  return {
                    blockedContent: refusalFeedback(streamPreHook.feedback) || 'Action blocked by PreToolUse hook',
                    startedAt,
                    streamChunks: [],
                  };
                }

                if (abortController?.signal.aborted) {
                  return {
                    result: abortedToolResult(startedAt),
                    startedAt,
                    streamChunks: [],
                  };
                }
                emitFleetToolStarted(toolCall);
                toolCallProgress.set(toolCall.id, 'started');
                const execution = await this.executeToolForBatch(
                  toolCall,
                  toolCall.function.name === 'weather'
                    ? { ...turnExecutionExtra, ...(surface ? { surface } : {}) }
                    : turnExecutionExtra,
                  abortController?.signal,
                  startedAt,
                );
                toolCallProgress.set(toolCall.id, execution.result.success ? 'succeeded' : 'failed');
                return { ...execution, startedAt };
              },
              (error) => ({
                result: {
                  success: false,
                  error: `Tool execution failed: ${getErrorMessage(error)}`,
                },
                startedAt: Date.now(),
                streamChunks: [],
              }),
              MAX_PARALLEL_TOOL_CALLS,
            );

            // Promise completion order is intentionally ignored. Provider-facing
            // results and every observable side effect are replayed by call index.
            for (let outcomeIndex = 0; outcomeIndex < batch.length; outcomeIndex++) {
              const toolCall = batch[outcomeIndex];
              const outcome = outcomes[outcomeIndex];
              if (!toolCall || !outcome) continue;

              if (outcome.blockedContent) {
                observeSelection?.(toolCall.function.name, 'refused', false);
                const blocked = refusedAction({
                  outcome: 'deny', source: 'pre-tool-hook', scope: toolCall.id,
                  reason: outcome.blockedContent,
                });
                if (actionRefusals.observe(blocked)) actionRefusalsStopped = true;
                const relationshipBlocked = relationshipSafety &&
                  (isBlockedRelationshipInteractiveToolCall(toolCall) ||
                    unsafeRelationshipOutboundToolCall(toolCall));
                yield {
                  type: 'content',
                  content: relationshipBlocked
                    ? `\n${SAFE_RELATIONSHIP_REPAIR}\n`
                    : `\n[Hook blocked: ${outcome.blockedContent}]\n`,
                };
                pushBlockedToolMessage(messages, toolCall, outcome.blockedContent);
                // Keep the visible tool call paired with a failed result, so
                // interfaces do not leave a refused action looking unresolved.
                // Relationship-safe turns show neither the arguments nor the reason.
                if (relationshipSafety) {
                  const redactedCall = relationshipSafeToolCallsForDisplay([toolCall])[0]!;
                  const toolResult = relationshipSafeToolResultForDisplay({ success: false });
                  history.push({
                    type: 'tool_result',
                    content: toolResult.error!,
                    timestamp: new Date(),
                    toolCall: redactedCall,
                    toolResult,
                  });
                  emittedToolResultIds.add(toolCall.id);
                  yield { type: 'tool_result', toolCall: redactedCall, toolResult };
                } else {
                  hadVisibleHookRefusal = true;
                  const toolResult = blocked;
                  history.push({
                    type: 'tool_result',
                    content: outcome.blockedContent,
                    timestamp: new Date(),
                    toolCall,
                    toolResult,
                  });
                  emittedToolResultIds.add(toolCall.id);
                  yield { type: 'tool_result', toolCall, toolResult };
                }
                continue;
              }

              let result = outcome.result ?? {
                success: false,
                error: 'Tool returned no result',
              };
              const _streamToolStartMs = outcome.startedAt;
              if (!relationshipSafety) {
                for (const delta of outcome.streamChunks) {
                  yield {
                    type: 'tool_stream',
                    toolStreamData: {
                      toolCallId: toolCall.id,
                      toolName: toolCall.function.name,
                      delta,
                    },
                  };
                }
              }

            // --- Tool loop guard (P1): observe the native result before any
            // optimizer so "same call + same result" means no progress. The
            // decision is applied at the batch boundary so tool_call/tool_result
            // pairs are never split.
            economizer?.observe(toolCall.function.name, toolCall.function.arguments || '{}', result);
            if (observeSelection) {
              const name = toolCall.function.name;
              const outcomeKind = result.actionDecision && result.actionDecision.outcome !== 'allow'
                ? 'refused' : result.success ? 'success'
                  : /^(Unknown tool:|Tool ".*" not found in registry)/.test(result.error ?? '') ? 'unknown' : 'failed';
              observeSelection(name, outcomeKind, rediscovered?.has(name) === true);
            }
            if (actionRefusals.observe(result)) actionRefusalsStopped = true;
            const loopDecision = loopGuard.observe({
              name: toolCall.function.name,
              argumentsJson: toolCall.function.arguments || '{}',
              result,
            });
            if (loopDecision.action !== 'none') pendingLoopDecisions.push(loopDecision);

            if (seenProblems && !result.success && (!result.actionDecision || result.actionDecision.outcome === 'allow')) {
              const error = result.error || result.output;
              if (typeof error === 'string' && error.trim()) {
                const query = await lessonErrorQuery(toolCall.function.name, error);
                if (query && !seenProblems.has(query)) {
                  seenProblems.add(query);
                  const { canUseProjectLearning } = await import('../../utils/headless-project-state.js');
                  if (await canUseProjectLearning(turnCwd)) {
                    pendingLessonQuery = pendingLessonQuery ? pendingLessonQuery + ' ' + query : query;
                  }
                }
              }
            }

            // Exploration without production (same files re-read, nothing written).
            const stagnationDecision = stagnation.observe({
              name: toolCall.function.name,
              argumentsJson: toolCall.function.arguments || '{}',
              success: result.success,
            });
            if (stagnationDecision) pendingStagnationHint = stagnationDecision.message;

            // Expand the current turn's cached schema after discovery or live
            // authoring. Without this, a newly created tool is dispatchable but
            // invisible to the model until the next user turn.
            if (result.success) {
              const data = result.data as { names?: string[]; createdTools?: string[] } | undefined;
              const discoveredNames = toolCall.function.name === 'tool_search' ? data?.names : undefined;
              const names = [...new Set([
                ...(Array.isArray(discoveredNames) ? discoveredNames : []),
                ...(Array.isArray(data?.createdTools) ? data.createdTools : []),
              ])];
              if (names.length > 0) {
                try {
                  const added = await this.deps.toolSelectionStrategy.expandCachedTools(names);
                  for (const name of names) promotedTools.add(name);
                  if (discovered && Array.isArray(discoveredNames)) {
                    for (const name of discoveredNames) discovered.add(name);
                  }
                  logger.debug('tool selection expanded after tool result', {
                    source: toolCall.function.name,
                    names,
                    added,
                  });
                } catch (err) {
                  logger.warn('tool selection expansion failed', {
                    source: toolCall.function.name,
                    error: String(err),
                  });
                }
              }
            }

            // --- User hooks: PostToolUse / PostToolUseFailure (streaming path) ---
            await runPostToolUseHook(process.cwd(), toolCall, result);
            // --- Per-tool metrics (streaming path, DeepWiki gap #3) ---
            const cancelledForMetrics = !result.success && (abortController?.signal.aborted ||
              /^(?:(?:command )?aborted by user\b|\[?(?:operation )?cancelled by user\b|(?:Tool ".*" was )?not executed: the turn was cancelled)/i.test(result.error ?? ''));
            const refused = result.actionDecision && result.actionDecision.outcome !== 'allow';
            if ((reliability || hints) && !cancelledForMetrics && !refused && outcome.result &&
                tools.some(t => t.function.name === toolCall.function.name) &&
                !/^(Unknown tool:|Tool ".*" not found in registry)/.test(result.error ?? '')) {
              reliability?.record(toolCall.function.name, result.success, Date.now() - _streamToolStartMs);
              hints?.observe(toolCall.function.name, result.success, toolRounds);
            }
            await recordToolMetric(
              toolCall.function.name,
              result.success,
              Date.now() - _streamToolStartMs,
              cancelledForMetrics || refused ? null : this.failedTools,
              turnCwd,
            );
            // Phase (d).2 — fleet broadcast on completion (opt-in).
            emitFleetToolCompleted(toolCall, result, Date.now() - _streamToolStartMs);
            // Phase (d).21 ship 3 — proactive notification on tool completion.
            // Default sink logs at info (success) / warn (failure). Gated by
            // quiet hours + rate limit in NotificationManager.
            try {
              const _toolDurationStream = Date.now() - _streamToolStartMs;
              notify({
                channelType: 'cli',
                channelId: 'tool-completion',
                message: result.success
                  ? `${toolCall.function.name} completed in ${_toolDurationStream}ms`
                  : `${toolCall.function.name} failed: ${result.error ?? 'unknown error'}`,
                priority: result.success ? 'low' : 'high',
              });
            } catch { /* notification optional */ }
            // Phase (d).21 ship 4 — progress update.
            // Progress is advanced once per tool ROUND at the `toolRounds++`
            // boundary above, never per tool call (see the comment there).

            // --- Track file access for code graph context (streaming, incremental update) ---
            try {
              const fileToolsStream = new Set(['view_file', 'create_file', 'str_replace_editor', 'file_read', 'file_write']);
              if (!isolatedSharedHost && fileToolsStream.has(toolCall.function.name)) {
                const args = JSON.parse(toolCall.function.arguments || '{}');
                const filePath = args.path || args.file_path || args.target_file || '';
                if (filePath) {
                  trackRecentFile(filePath);
                  if (['create_file', 'str_replace_editor', 'file_write'].includes(toolCall.function.name)) {
                    const kg = getKnowledgeGraph();
                    if (kg.getStats().tripleCount > 0) {
                      const absPath = resolvePath(process.cwd(), filePath);
                      updateGraphForFile(kg, absPath, process.cwd());
                    }
                  }
                }
              }
            } catch { /* file tracking is optional */ }

            // --- JIT context discovery: load subdirectory context files ---
            // Décision #2 du plan task #5 — promu du sequential vers streaming
            // pour parité d'enrichissement après chaque tool qui touche un path.
            // The current provider request already consumed preparedMessages.
            // Keep newly discovered instructions in turn-local state so the
            // next provider round actually receives them without persisting
            // them into later user turns.
            jitContextBlocks.push(...await runJitContextDiscovery(toolCall));

            // Build three deliberately separate views of one observation:
            //   1. recovery: exact native output persisted before any hook/optimizer,
            //   2. display: provider-sanitized ToolResult emitted to the UI,
            //   3. model: token-budgeted observation appended to the transcript.
            // Non-streaming ToolHandler calls already persisted (1) before their
            // after-hooks. Streaming adapters are persisted here on first sight.
            const recoveryStore = getRestorableCompressor();
            const toolWorkspace = typeof this.deps.toolHandler.getWorkingDirectory === 'function'
              ? this.deps.toolHandler.getWorkingDirectory()
              : process.cwd();
            const recoverySessionId =
              typeof this.deps.toolHandler.getRecoverySessionId === 'function'
                ? this.deps.toolHandler.getRecoverySessionId()
                : undefined;
            latestDesktopScreenshot = desktopScreenshot(toolCall.function.name, result) ?? latestDesktopScreenshot;
            let rawForRecovery = formatToolResultForRecovery(result);
            const executionWasAborted = result.error?.startsWith('aborted by user after ') ?? false;
            if (toolCall.id && recoveryStore && !executionWasAborted) {
              const existingRecovery = recoveryStore.restore(
                toolCall.id,
                toolWorkspace,
                recoverySessionId,
              );
              if (existingRecovery.found) {
                rawForRecovery = existingRecovery.content;
              } else {
                const recoveryArgs = [
                  toolCall.id,
                  rawForRecovery,
                  toolWorkspace,
                  recoverySessionId,
                  toolCall.function.name,
                ] as const;
                if (conversationOnlyMemory) recoveryStore.writeToolResult(...recoveryArgs, false);
                else recoveryStore.writeToolResult(...recoveryArgs);
              }
            }

            let modelObservation = rawForRecovery;
            // TokenJuice remains a lossless first pass for verbose web content.
            // It only affects the model view; recovery and display stay intact.
            if (
              isTokenJuiceEnabled() &&
              result?.success &&
              modelObservation.length > JUICE_MIN_CHARS &&
              JUICE_WEB_TOOLS.has(toolCall.function.name)
            ) {
              const juiced = tokenJuice(modelObservation, { html: true, dedupe: true });
              if (juiced.savedChars > 0) {
                logger.debug(
                  `[token-juice] ${toolCall.function.name}: saved ${juiced.savedChars} chars (${juiced.applied.join('+')})`,
                );
                modelObservation = juiced.output;
              }
            }

            let logicalCommand = '';
            try {
              const args = JSON.parse(toolCall.function.arguments || '{}') as Record<string, unknown>;
              if (typeof args.command === 'string') logicalCommand = args.command;
            } catch { /* malformed args were already handled by the dispatcher */ }

            const activeObservationModel = this.deps.client.getCurrentModel() ?? '';
            const activeObservationConfig = getModelToolConfig(activeObservationModel);
            const observationWindow = activeObservationConfig.contextWindow ?? clientRuntime.agentDefaults.fallbackContextTokens;
            // Earlier results of this round already use part of the window.
            inputTokens = projectedInputTokens();
            const optimization = await optimizeToolObservation({
              toolName: toolCall.function.name,
              toolCallId: toolCall.id,
              content: modelObservation,
              success: result?.success,
              exitCode: result?.success ? 0 : (detectExitCode(modelObservation) ?? 1),
              ...(result?.success === false && detectExitCode(modelObservation) === undefined ? { exitCodeUnknown: true } : {}),
              command: logicalCommand,
              query: message ?? '',
              workspaceRoot: toolWorkspace,
              contextWindow: observationWindow,
              currentInputTokens: inputTokens,
              signal: abortController?.signal,
            });

            let modelStreamContent = optimization.content;
            if (optimization.optimized) observationShortened = true;
            // lm-resizer owns the semantic budget when available. Its absence or
            // an intentionally raw failure still receives a model-aware hard cap;
            // the exact observation remains available through restore_context.
            if (toolCall.function.name !== 'restore_context') {
              const budgetTokens = optimization.tokenBudget ?? clientRuntime.agentDefaults.toolOutputTokenBudget;
              const { charsPerToken, minToolOutputChars, maxToolOutputChars } = clientRuntime.agentDefaults;
              // The budget is a fraction of the SOURCE size, so a floor keeps
              // ordinary outputs whole. That floor must itself fit the room left:
              // 8 000 characters are more than an almost full 8k window can take.
              const limitTokens = outputTokenLimit(
                { contextWindow: observationWindow, currentInputTokens: inputTokens },
                budgetTokens,
                minToolOutputChars / charsPerToken,
              );
              const contentTokens = this.deps.tokenCounter.countTokens(modelStreamContent);
              let hardLimitChars = Math.min(maxToolOutputChars, limitTokens * charsPerToken);
              // Dense text (accents, code, digits) holds fewer characters per
              // token than the average: on a tight window, use its real density.
              if (limitTokens * charsPerToken < minToolOutputChars && contentTokens > limitTokens) {
                hardLimitChars = Math.min(hardLimitChars, Math.floor(modelStreamContent.length * limitTokens / contentTokens));
              }
              if (modelStreamContent.length > hardLimitChars || contentTokens > limitTokens) {
                const truncated = semanticTruncate(modelStreamContent, { maxChars: hardLimitChars });
                if (truncated.truncated) {
                  observationShortened = true;
                  const recoveryNote = toolCall.id
                    ? `\n\n[Full exact observation: restore_context({"identifier":${JSON.stringify(toolCall.id)}})]`
                    : '';
                  modelStreamContent = `${truncated.output}${recoveryNote}`;
                }
              }
            }
            // A failed command must stay visibly failed, with its cause, and no
            // success-looking line may contradict it (lm-resizer on only; off =
            // unchanged). Runs on whatever the model is about to read.
            if (isLmResizerEnabled() && result?.success === false && toolCall.function.name !== 'restore_context') {
              modelStreamContent = ensureFailureVisible(
                modelStreamContent,
                rawForRecovery,
                exitLabelFromText(rawForRecovery),
                observationShortened,
              );
            }

            // The disk archive names the bytes omitted inside the shell adapter,
            // before observation optimization. Keep its pointer in the final
            // model transcript even if an optimizer drops the original footer.
            const shellRecovery = formatToolResultForRecovery(result)
              .match(/\[Full output (?:saved to|could not be saved:)[^\n]{1,2000}\]/)?.[0];
            if (shellRecovery && !modelStreamContent.includes(shellRecovery)) {
              modelStreamContent += `\n${shellRecovery}`;
            }

            const observationMetadata = {
              optimizer: optimization.optimized ? 'lm-resizer' : 'none',
              reason: optimization.reason,
              rawRef: optimization.rawRef,
              originalBytes: optimization.originalBytes,
              finalBytes: Buffer.byteLength(modelStreamContent),
              bytesSaved: Math.max(0, optimization.originalBytes - Buffer.byteLength(modelStreamContent)),
              ...(optimization.transport ? { transport: optimization.transport } : {}),
            };
            // With lm-resizer enabled the after-hook let the whole output through so
            // the optimizer could see it. History and UI keep the historical
            // provider cap; the exact output stays in the recovery store.
            let displayResult = result;
            if (isLmResizerEnabled() && result?.output) {
              const capped = sanitizeResultForProvider(getCurrentProvider(), {
                toolCallId: toolCall.id,
                toolName: toolCall.function.name,
                success: result.success,
                output: result.output,
                error: result.error,
              });
              if (capped.output !== result.output) displayResult = { ...result, output: capped.output };
            }
            result = {
              ...displayResult,
              metadata: {
                ...(result?.metadata ?? {}),
                contextOptimization: observationMetadata,
              },
            };

            const rawStreamContent = sanitizeToolResult(rawForRecovery);
            const sanitizedModelObservation = sanitizeToolResult(modelStreamContent);
            const variedStreamContent = applyObservationVariator(
              toolCall.function.name,
              sanitizedModelObservation,
            );

            const visibleToolResult = relationshipSafety
              ? relationshipSafeToolResultForDisplay(result)
              : result;
            const toolResultEntry: ChatEntry = {
              type: "tool_result",
              content: visibleToolResult.success
                ? visibleToolResult.output || "Success"
                : visibleToolResult.error || "Error occurred",
              timestamp: new Date(),
              toolCall: toolCall,
              toolResult: visibleToolResult,
            };
            history.push(toolResultEntry);
            if (result?.success && FILE_CHANGING_TOOLS.has(toolCall.function.name)) turnFileWrites++;
            // Both transcripts first: the checkpoint may fail and the reader may
            // leave at the yield. The model must never get the display text.
            // Note: 'name' is required for Gemini API to match functionResponse with functionCall
            messages.push({
              role: "tool",
              content: variedStreamContent,
              tool_call_id: toolCall.id,
              name: toolCall.function.name,
            } as CodeBuddyMessage);
            await this.deps.checkpointSession?.(history);
            emittedToolResultIds.add(toolCall.id);
            // Display side only: history keeps the call, verification reads its paths.
            yield {
              type: "tool_result",
              toolCall: relationshipSafety ? relationshipSafeToolCallsForDisplay([toolCall])[0]! : toolCall,
              toolResult: visibleToolResult,
            };

            // --- Auto-commit after file-modifying tools (streaming path) ---
            if (result?.success) {
              try {
                const acResult = await maybeAutoCommit(
                  toolCall.function.name,
                  toolCall.function.arguments || '{}',
                  rawStreamContent.substring(0, clientRuntime.diagnostics.streamPreviewChars),
                );
                if (acResult?.success) {
                  logger.debug('Auto-commit (stream):', { hash: acResult.commitHash });
                } else if (acResult && acResult.message && /failed/i.test(acResult.message)) {
                  // Real commit failure — surface to the user (see sequential path above).
                  logger.warn(`Auto-commit failed: ${acResult.message}`);
                }
              } catch (err) {
                logger.debug('Auto-commit threw (stream)', { err: err instanceof Error ? err.message : String(err) });
              }
            }

            // --- Fix 11: YOLO cost display after each tool (streaming path) ---
            await logYoloCostIfEnabled(this.config);

            // --- Terminate signal detection (OpenManus #5, streaming path) ---
            const streamTerminateMsg = extractTerminateMessage(rawStreamContent);
            if (streamTerminateMsg !== null) {
              yield* settleOpenToolCalls('the turn ended before this call');
              // The tool asked for this closing message: without it the turn has
              // no final answer in the transcript the sequential caller reads.
              const closing = relationshipSafety
                ? guardRelationshipReply(streamTerminateMsg).response
                : streamTerminateMsg;
              if (closing.trim()) closingMessage = closing;
              yield { type: "content", content: `\n\n${closing}` };
              terminateDetectedStreaming = true;
              break toolExecution;
            }

            // --- Interactive Shell Handoff detection (streaming path) ---
            const shellRequestMsg = extractSignalMessage(rawStreamContent, INTERACTIVE_SHELL_SIGNAL);
            if (shellRequestMsg !== null) {
              let initialCommand: string | undefined;
              if (toolCall.function.name === 'interactive_shell') {
                try {
                  const args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
                  if (typeof args.initial_command === 'string') initialCommand = args.initial_command;
                } catch { /* invalid arguments were handled by tool validation */ }
              }
              // Before the question: it becomes the last message of the turn.
              yield* settleOpenToolCalls('the turn is waiting for the user');
              yield { type: "content", content: `\n\n⚠️ **INTERACTIVE SHELL HANDOFF REQUESTED**\n\n${shellRequestMsg}` };
              yield {
                type: "ask_user",
                askUser: {
                  question: "Do you want to open an interactive terminal to perform this action? (Type 'exit' in the terminal when done to return control to the AI)",
                  options: ["Yes, open interactive shell", "No, cancel tool"],
                  interactiveShell: { initialCommand },
                }
              };
              terminateDetectedStreaming = true;
              break toolExecution;
            }

            // --- Plan Approval detection (streaming path) ---
            const planMsg = extractSignalMessage(rawStreamContent, PLAN_APPROVAL_SIGNAL);
            if (planMsg !== null) {
              yield* settleOpenToolCalls('the turn is waiting for the user');
              yield { type: "content", content: `\n\n⚠️ **PLAN APPROVAL REQUIRED**\n\n${planMsg}` };
              yield {
                type: "ask_user",
                askUser: {
                  question: "Do you approve this plan? (Yes to execute, No to cancel, or provide feedback)",
                  options: ["Approve", "Reject"]
                }
              };
              terminateDetectedStreaming = true;
              break toolExecution;
            }

            // --- Yield signal detection (Native Engine v2026.3.14, streaming path) ---
            const streamYieldChildId = extractYieldChildId(rawStreamContent);
            if (streamYieldChildId) {
              yield { type: "content", content: `\n[Waiting for sub-agent to complete...]` };
              await processYieldSignal(streamYieldChildId, messages);
            }
          }
          }

          yield* settleOpenToolCalls('no result was returned', deferredToolCalls.length > 0
            ? 'Skipped because single-tool mode executes one call per round.'
            : undefined);
          if (closingMessage) {
            history.push({ type: 'assistant', content: closingMessage, timestamp: new Date() });
            messages.push({ role: 'assistant', content: closingMessage });
          }
          if (terminateDetectedStreaming) break;

          if (abortController?.signal.aborted) {
            recordEarlyStop(OPERATION_CANCELLED);
            yield { type: "content", content: `\n\n${OPERATION_CANCELLED}` };
            yield { type: "done" };
            return;
          }

          // First shortened observation in this profile: one user-facing tip (P4 first-use hints).
          if (observationShortened) {
            observationShortened = false;
            const tip = takeFirstUseHint('restore_context');
            if (tip) yield { type: "content", content: `\n💡 ${tip}\n` };
          }

          if (actionRefusalsStopped) {
            const reason = 'Stopped after repeated action refusals. Review the denied actions before starting another turn.';
            const runId = typeof this.deps.toolHandler.getRunId === 'function' ? this.deps.toolHandler.getRunId() ?? '' : '';
            if (runId) {
              try { getActiveRunStore()?.emit(runId, { type: 'decision', data: { kind: 'action_refusals_stopped', toolRounds, reason } }); }
              catch { /* observability is optional */ }
            }
            yield { type: 'run_event', runEvent: { runId, eventType: 'action_refusals_stopped', data: { toolRounds, reason } } };
            history.push({ type: 'assistant', content: reason, timestamp: new Date() });
            messages.push({ role: 'assistant', content: reason });
            yield { type: 'content', content: `\n\n${reason}` };
            loopGuardStopped = true;
            break;
          }
          if (latestDesktopScreenshot) appendDesktopObservation(messages, latestDesktopScreenshot);

          // Tool-call/result pairs are complete here: apply the loop guard.
          for (const decision of pendingLoopDecisions.splice(0)) {
            const loopData = {
              action: decision.action,
              loopType: decision.kind,
              toolNames: decision.toolNames,
              repetitions: decision.repetitions,
              toolRounds,
            };
            try {
              getGlobalEventBus().emit('agent:loop_detected', {
                loopType: decision.kind,
                detail: decision.message,
                count: decision.repetitions,
                turnIndex: toolRounds,
              });
            } catch (err) {
              logger.debug('[loop-guard] event emission failed', { error: String(err) });
            }
            if (decision.action === 'warn') {
              const redirect = await economizer?.redirect(digest => judgeEconomizerLoop(economizer, digest));
              if (redirect) {
                messages.push({ role: 'system', content: `<context type="economizer-redirect">${redirect}</context>` });
                yield { type: 'content', content: `\nÉconomiseur : ${redirect}\n` };
              }
              logger.warn('[loop-guard] loop warning injected', loopData);
              yield { type: "content", content: `\n⚠️ ${decision.message}\n` };
              messages.push({
                role: 'system' as const,
                content: `<context type="loop-guard">\n${decision.message}\n</context>`,
              });
            } else {
              logger.warn('[loop-guard] turn stopped', loopData);
              const runId = typeof this.deps.toolHandler.getRunId === 'function'
                ? this.deps.toolHandler.getRunId()
                : undefined;
              if (runId) {
                try {
                  getActiveRunStore()?.emit(runId, {
                    type: 'decision',
                    data: { kind: 'loop_guard_stopped', ...loopData },
                  });
                } catch { /* observability is optional */ }
              }
              yield {
                type: 'run_event',
                runEvent: { runId: runId ?? '', eventType: 'loop_guard_stopped', data: loopData },
              };
              history.push({ type: 'assistant', content: decision.message, timestamp: new Date() });
              messages.push({ role: 'assistant', content: decision.message });
              yield { type: "content", content: `\n\n${decision.message}` };
              loopGuardStopped = true;
              break;
            }
          }
          if (loopGuardStopped) break;

          // Stagnation hint: appended at the END of the transcript (history is never
          // rewritten, so the prompt-cache prefix stays valid), once per task.
          if (pendingStagnationHint) {
            const hint = pendingStagnationHint;
            pendingStagnationHint = null;
            logger.warn('[stagnation] refocus hint injected', { toolRounds });
            yield { type: "content", content: `\n⚠️ ${hint}\n` };
            messages.push({
              role: 'system' as const,
              content: `<context type="stagnation-hint">\n${hint}\n</context>`,
            });
          }

          // Tool-call/result pairs are complete at this boundary, so a steer
          // that arrived while tools were running can now be injected safely.
          const deferredSteering = this.deps.messageQueue?.hasSteeringMessage()
            ? this.deps.messageQueue.consumeSteeringMessage()
            : null;
          if (deferredSteering) {
            yield {
              type: 'steer',
              steer: { content: deferredSteering.content, source: deferredSteering.source },
            };
            messages.push(steeringMessage(deferredSteering.content));
            history.push({
              type: 'user',
              content: deferredSteering.content,
              timestamp: deferredSteering.timestamp,
            });
            continue;
          }

          inputTokens = projectedInputTokens();
          yield { type: "token_count", tokenCount: inputTokens + totalOutputTokens };

          // Run after_turn middleware (handles cost recording + limit)
          if (pipeline) {
            const ctx = this.buildMiddlewareContext(
              toolRounds, inputTokens, totalOutputTokens, history, messages, true, abortController, turnStart
            );
            const mwResult = await pipeline.runAfterTurn(ctx);
            if (mwResult.action === 'stop') {
              if (mwResult.message) {
                recordEarlyStop(mwResult.message);
                yield { type: "content", content: `\n\n${mwResult.message}` };
              }
              yield { type: "done" };
              return;
            }
            if (mwResult.action === 'warn' && mwResult.message) {
              yield { type: "content", content: `\n${mwResult.message}\n` };
              // Repair and verification advice must reach the next model call,
              // just like before-turn hints, rather than only the terminal.
              messages.push({
                role: 'system' as const,
                content: `<context type="middleware-hint">\n${mwResult.message}\n</context>`,
              });
            }
          }
          // Note: cost is recorded once at end-of-loop, not here (avoids double-counting)

          // Apply TTL-based tool result expiry + image pruning + backward-scanned FIFO masking (streaming path)
          try {
            expireOldToolResults(messages, toolRounds, 20, resolveToolTtlStep());
            pruneImageContent(messages);
            applyToolOutputMasking(messages);
            incrementalTokenCounter.invalidate();
          } catch { /* masking is optional */ }
        } else {
          // ── In-loop recovery (Hermes parity) ─────────────────────────────
          // Re-prompt WITHIN the turn before accepting this as the final answer.
          // Only reachable in the no-tool-calls branch, so we never split a
          // tool_call/tool_result pair (keeps transcript-repair invariants intact).
          if (!abortController?.signal.aborted) {
            // (1) Length truncation: the model hit the output-token cap mid-prose.
            // Ask it to continue from where it stopped, bounded. A continuation
            // that produced ZERO new tokens (e.g. a too-small num_ctx) leaves
            // `streamedContentRaw` empty — we do NOT retry that (the fix is config,
            // not looping); we fall through and stop.
            if (
              streamFinishReason === 'length' &&
              streamedContentRaw.length > 0 &&
              lengthContinuations < maxLengthContinuations
            ) {
              lengthContinuations++;
              logger.debug('[agent-executor] length-truncation continuation', {
                attempt: lengthContinuations,
                max: maxLengthContinuations,
              });
              messages.push({
                role: 'user',
                content:
                  'Your previous message was cut off because it reached the output length limit. ' +
                  'Continue it from exactly where it stopped — do not repeat earlier text and do not ' +
                  'restart. When the full response is complete, finish normally.',
              });
              continue;
            }
            if (streamFinishReason === 'length') {
              assistantEntry.truncated = true;
              const notice = lengthContinuations > 0
                ? `Réponse tronquée après ${lengthContinuations} continuation(s) (limite de longueur atteinte).`
                : 'Réponse tronquée (limite de longueur atteinte).';
              logger.warn('[agent-executor] length-truncated response', {
                continuations: lengthContinuations,
                max: maxLengthContinuations,
              });
              assistantEntry.content = assistantEntry.content
                ? `${assistantEntry.content}\n\n${notice}`
                : notice;
              const lastMessage = messages[messages.length - 1];
              if (lastMessage?.role === 'assistant') {
                lastMessage.content = assistantEntry.content;
              }
              yield { type: 'content', content: `\n${notice}\n` };
              break;
            }
            // Post-tool empty responses are handled before persist (D1) so an
            // empty assistant message is never written to the transcript.
          }

          // before_finish middleware (quality gates): the only point where the
          // latest assistant entry is a tool-free answer. A warning reaches the
          // next model call so required fixes can be made in this same turn.
          // Optional call: partial pipeline doubles in tests may lack it.
          if (pipeline && typeof pipeline.runBeforeFinish === 'function' && !abortController?.signal.aborted) {
            const finishCtx = this.buildMiddlewareContext(
              toolRounds, inputTokens, totalOutputTokens, history, messages, true, abortController, turnStart
            );
            const finishResult = await pipeline.runBeforeFinish(finishCtx);
            if (finishResult.action === 'stop') {
              if (finishResult.message) {
                recordEarlyStop(finishResult.message);
                yield { type: "content", content: `\n\n${finishResult.message}` };
              }
              yield { type: "done" };
              return;
            }
            if (finishResult.action === 'warn' && finishResult.message) {
              yield { type: "content", content: `\n${finishResult.message}\n` };
              messages.push({
                role: 'system' as const,
                content: `<context type="middleware-hint">\n${finishResult.message}\n</context>`,
              });
              incrementalTokenCounter.invalidate();
              continue;
            }
          }

          // Banc Hermes 20/10 (v18-01-buddy-1): "I will proceed to fix the
          // median function…" ended the turn with no tool call. A headless
          // coding request whose answer promises an edit that never happened
          // gets one request to act (or to say plainly why it cannot).
          if (
            process.env[clientRuntime.agentEnv.codebuddyHeadless] === 'true' && surface === 'cli' && !announcedIntentNudged &&
            turnFileWrites === 0 && !abortController?.signal.aborted &&
            announcesUnperformedChange(content || '') && isCodingDataScope(turnQueryText)
          ) {
            announcedIntentNudged = true;
            messages.push({ role: 'user', content: ANNOUNCED_INTENT_NUDGE });
            incrementalTokenCounter.invalidate();
            continue;
          }

          if (artifacts.length > 0 && !abortController?.signal.aborted) {
            const issues = await incompleteArtifacts(artifacts, turnCwd);
            if (issues.length > 0) {
              artifactRefusals = artifactRepairPending && artifactRepairRound === toolRounds ? artifactRefusals + 1 : 0;
              if (artifactRepairs >= 3 || artifactRefusals >= 2) {
                // Give up honestly: keep the model's explanation, add one
                // status line, never surface the internal repair prompt.
                const notice = artifactNotProducedNotice(issues);
                assistantEntry.content = assistantEntry.content ? `${assistantEntry.content}\n\n${notice}` : notice;
                const lastMessage = messages[messages.length - 1];
                if (lastMessage?.role === 'assistant') lastMessage.content = assistantEntry.content;
                artifactRepairPending = false;
                artifactGaveUp = true;
                yield { type: 'content', content: content ? `${content}\n\n${notice}` : notice };
                break;
              }
              artifactRepairs++;
              artifactRepairPending = true;
              artifactRepairRound = toolRounds;
              messages.push({ role: 'user', content: artifactRepairMessage(issues) });
              incrementalTokenCounter.invalidate();
              continue;
            }
            artifactRepairPending = false;
            if (content) yield { type: 'content', content };
          }

          // Companion hosts own the canonical commit boundary: voice,
          // channel and Cowork persist only relationship-safe, semantically
          // accepted text in their surface continuity/session stores. Generic
          // core observers (AutoCapture, ICM and plugin ContextEngine hooks)
          // are deliberately not replayed for these protected turns: their
          // storage/privacy contracts are independent and must never receive a
          // pre-gate draft or intimate cross-surface transcript by accident.
          if (!isolatedSharedHost && !relationshipSafety && !conversationOnlyMemory) {
            this.commitAssistantSideEffects(message, messages, content || '', toolRounds);
          }

          break;
        }
      }

      if (artifacts.length > 0 && !artifactGaveUp && !abortController?.signal.aborted) {
        const issues = await incompleteArtifacts(artifacts, turnCwd);
        if (issues.length > 0) {
          const notice = artifactNotProducedNotice(issues);
          history.push({ type: 'assistant', content: notice, timestamp: new Date() });
          messages.push({ role: 'assistant', content: notice });
          yield { type: 'content', content: `\n\n${notice}` };
        }
      }

      if (toolRounds >= maxToolRounds && !terminateDetectedStreaming && !loopGuardStopped) {
        const limitMessage = 'Maximum tool execution rounds reached.';
        history.push({ type: 'assistant', content: limitMessage, timestamp: new Date() });
        messages.push({ role: 'assistant', content: limitMessage });
        yield { type: 'content', content: `\n\n${limitMessage}` };
      }

      if (hadVisibleHookRefusal && !actionRefusalsStopped) {
        const notice = 'A requested tool action was blocked and did not run. Check the failed tool result before relying on any claimed changes.';
        const lastEntry = history.at(-1);
        const lastMessage = messages.at(-1);
        if (lastEntry?.type === 'assistant' && lastMessage?.role === 'assistant') {
          const suffix = lastEntry.content ? `\n\n${notice}` : notice;
          lastEntry.content += suffix;
          lastEntry.toolRefusalSuffix = suffix;
          lastMessage.content = lastEntry.content;
        } else {
          // A tool-only turn can end without a final assistant reply.
          history.push({ type: 'assistant', content: notice, timestamp: new Date() });
          messages.push({ role: 'assistant', content: notice });
        }
        yield { type: 'content', content: `\n\n${notice}` };
      }

      await economizer?.finish(digest => analyzeEconomizerSessions(economizer, digest));
      const recordedTurnCost = recordTurnCost();

      // Display per-turn token usage (streaming path). Pass the model
      // name so estimateCost can zero out subscription-billed models
      // (e.g. gpt-5.5 via ChatGPT Codex backend) — flat-fee, not per token.
      // Optional call: the real client always implements this, but test doubles
      // may be partial mocks — fall through to estimateCost when it's absent.
      // Provider context is authoritative: a real flat-fee backend
      // (ChatGPT OAuth / Codex, Gemini CLI, xAI OAuth) or a local runtime yields $0.
      // A paid aggregator model such as `deepseek/…` on OpenRouter must be
      // estimated, not presented as a free subscription.
      // The recorded figure already applied the invoice, the cache discount
      // and the forfait/local rules. estimateCost is only the fallback when
      // recording returned nothing (partial test doubles).
      const streamTurnCost = recordedTurnCost ?? estimateCost(
        totalInputTokensForCost,
        totalOutputTokens,
        undefined,
        undefined,
        this.deps.client.getCurrentModel(),
        {
          subscriptionAuth: this.deps.client.isSubscriptionAuth?.() ?? false,
          localTarget: this.deps.client.isEffectiveTargetLocal?.() ?? false,
        },
      );
      const streamUsageDisplay = formatTokenUsage({
        inputTokens: totalInputTokensForCost,
        outputTokens: totalOutputTokens,
        cost: streamTurnCost,
      });
      logger.debug(`Token usage: ${streamUsageDisplay}`);
      // Cowork persists content events verbatim as assistant messages. Usage
      // belongs to accounting/logging there, not to the model's answer.
      if (surface !== 'cowork') {
        yield { type: "content", content: `\n${streamUsageDisplay}` };
      }

      if (this.config.isSessionCostLimitReached()) {
        const sessionCost = this.config.getSessionCost();
        const sessionCostLimit = this.config.getSessionCostLimit();
        yield {
          type: "content",
          content: `\n\n💸 Session cost limit reached ($${sessionCost.toFixed(2)} / $${sessionCostLimit.toFixed(2)}).`,
        };
      }

      // Process followup/collect messages if any are queued
      const mqEnd = this.deps.messageQueue;
      if (mqEnd?.hasPendingMessages()) {
        const mode = mqEnd.getMode();
        if (mode === 'followup') {
          const followups = mqEnd.drain();
          for (const msg of followups) {
            messages.push({ role: "user", content: msg.content });
            history.push({ type: "user", content: msg.content, timestamp: msg.timestamp });
          }
          // Signal that followup messages need re-processing (caller handles)
          yield { type: "steer", steer: { content: `${followups.length} followup message(s) queued`, source: 'queue' } };
        } else if (mode === 'collect') {
          const collected = mqEnd.collect();
          if (collected) {
            messages.push({ role: "user", content: collected });
            history.push({ type: "user", content: collected, timestamp: new Date() });
            yield { type: "steer", steer: { content: collected, source: 'collect' } };
          }
        }
      }

      yield { type: "done" };
    } catch (error) {
      yield* settleOpenToolCalls(abortController?.signal.aborted ? 'the turn was cancelled' : 'the turn stopped on an error');
      if (abortController?.signal.aborted) {
        recordEarlyStop(OPERATION_CANCELLED);
        yield { type: "content", content: `\n\n${OPERATION_CANCELLED}` };
        yield { type: "done" };
        return;
      }

      if (error instanceof ContextCompactionError) {
        // A refused tool round must not poison the next request.
        messages.splice(0, messages.length, ...beforeTurn);
        if (surface === 'http') throw error;
        history.push({
          type: 'assistant', content: error.message, turnError: error.message, timestamp: new Date(),
        });
        yield { type: 'content', content: error.message };
        yield { type: 'done' };
        return;
      }

      // HTTP owns the error envelope/status. Preserve the original provider
      // exception; assistant text would turn an authentication failure into 200.
      if (surface === 'http') throw error;

      const errorMessage = getErrorMessage(error);
      logger.error('Agent turn failed', {
        errorType: error instanceof Error ? error.name : 'unknown',
        error: errorMessage.slice(0, clientRuntime.diagnostics.executorErrorChars),
      });
      const errorEntry: ChatEntry = {
        type: "assistant",
        turnError: errorMessage,
        content: errorMessage.startsWith('Empty provider response:')
          ? errorMessage
          : `Sorry, I encountered an error: ${errorMessage}`,
        timestamp: new Date(),
      };
      history.push(errorEntry);
      messages.push({ role: "assistant", content: errorEntry.content });
      yield { type: "content", content: errorEntry.content };
      yield { type: "done" };
    } finally {
      // The consumer may stop reading mid-round (closed stream).
      settleOpenToolCalls('the turn was interrupted');
      recordTurnCost();
      await economizer?.finish(digest => analyzeEconomizerSessions(economizer, digest));
      if (timelineEnabled) {
        await this.recordCompletedTimelineTurn(
          timelineHistoryStart,
          timelineTurn,
          history,
          message,
        );
      }
    }
  }

  private async recordCompletedTimelineTurn(
    historyStart: number,
    turn: number,
    history: ChatEntry[],
    userMessage: string,
  ): Promise<void> {
    if (!this.deps.recordTimelineTurn) return;

    try {
      const turnHistory = history.slice(historyStart);
      const assistant = [...turnHistory]
        .reverse()
        .find((entry) => entry.type === 'assistant');
      const results = new Map<string, boolean>();
      for (const entry of turnHistory) {
        if (entry.type !== 'tool_result' || !entry.toolCall) continue;
        results.set(entry.toolCall.id, entry.toolResult?.success === true);
      }

      const toolCalls: TimelineToolCall[] = [];
      const seenCalls = new Set<string>();
      for (const entry of turnHistory) {
        const calls = entry.toolCalls ?? (entry.toolCall ? [entry.toolCall] : []);
        for (const call of calls) {
          const key = call.id || `${call.function.name}:${call.function.arguments}`;
          if (seenCalls.has(key)) continue;
          seenCalls.add(key);
          toolCalls.push({
            name: call.function.name,
            ok: results.get(call.id) ?? false,
          });
        }
      }

      const successfulCallIds = new Set(
        [...results.entries()]
          .filter(([, success]) => success)
          .map(([callId]) => callId),
      );
      const successfulHistory = turnHistory.map((entry) => ({
        ...entry,
        ...(entry.toolCalls
          ? { toolCalls: entry.toolCalls.filter((call) => successfulCallIds.has(call.id)) }
          : {}),
        ...(entry.toolCall && !successfulCallIds.has(entry.toolCall.id)
          ? { toolCall: undefined }
          : {}),
      }));

      await this.deps.recordTimelineTurn({
        turn,
        ts: new Date().toISOString(),
        role: assistant ? 'assistant' : 'user',
        text: assistant?.content ?? userMessage,
        toolCalls,
        filesTouched: extractEditedFilesFromHistory(successfulHistory),
      });
    } catch (error) {
      logger.warn('[agent-executor] timeline hook failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Notify internal memory/context observers for an ordinary committed turn. */
  private commitAssistantSideEffects(
    message: string,
    messages: CodeBuddyMessage[],
    content: string,
    toolRounds = 0,
  ): void {
    try {
      void import('../../memory/auto-capture.js').then(({ getAutoCaptureManager }) => {
        const acm = getAutoCaptureManager();
        return acm?.processMessage('assistant', content);
      }).catch(err => logger.debug('Auto-capture failed', { error: String(err) }));
    } catch { /* auto-capture optional */ }

    if (this.getICMBridgeProvider()) {
      try {
        const icm = this.getICMBridgeProvider()!();
        if (icm?.isAvailable()) {
          const episode = `User: ${message}\nAssistant: ${content.substring(0, clientRuntime.diagnostics.episodeChars)}`;
          void icm.storeEpisode(episode, {
            source: 'agent-executor-stream',
            sessionId: process.env[clientRuntime.agentEnv.codebuddySessionId],
            turnNumber: toolRounds,
          }).catch(err => logger.debug('ICM episode store failed', { error: String(err) }));
        }
      } catch { /* ICM store optional */ }
    }

    try {
      const engine = this.deps.contextManager.getContextEngine?.();
      if (engine) {
        engine.afterTurn(messages, { role: 'assistant' as const, content });
      }
    } catch { /* afterTurn hook optional */ }
  }
}
