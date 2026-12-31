import { logger } from '../utils/logger.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';
import { fallbackData } from '../config/model-fallbacks.js';
import { modelVariable, savedSessionModel } from '../config/session-model.js';
import type { ChatEntry, StreamingChunk } from '../agent/types.js';
import type { CodeBuddyMessage } from '../codebuddy/client.js';
import type { ContextManagerConversationState } from '../context/context-manager-v2.js';
import type { ToolResult } from '../types/index.js';
import { isInternalStreamContent } from '../utils/internal-stream-content.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';
import { type DetectedProvider } from '../utils/provider-detector.js';
import { runDetached } from '../providers/session-llm-route.js';
import { resolveInstalledOllamaModel } from '../providers/local-model-resolver.js';
import { detectWithSavedAddress, modelForDetectedProvider, savedLocalAddress } from '../utils/configured-provider.js';
import { resolveOnboardedLocalProvider } from '../utils/onboarded-local-provider.js';
import { getSettingsManager } from '../utils/settings-manager.js';

export interface ServerAgentConfig {
  apiKey: string;
  baseURL?: string;
  model: string;
}

export interface ServerModelInfo {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
}

export interface ServerConversationState {
  messages: CodeBuddyMessage[];
  chatHistory: ChatEntry[];
  /** Cost accumulated by BaseAgent for this logical HTTP conversation. */
  sessionCost: number;
  /** Mirrored cost used by ModelRoutingFacade budget decisions. */
  routingSessionCost: number;
  /** Compression archives, warning state, and derived context caches. */
  contextManagerState: ContextManagerConversationState;
  /** Tool workspace owned by this logical HTTP conversation. */
  workingDirectory: string;
  /** Directory that conversation was opened on; `cd` below it does not move it. */
  workspaceRoot?: string;
}

/**
 * Token counters MEASURED by the provider for one completed turn. Absent when
 * the provider reported none — the caller then has to label its own estimate.
 */
export interface ServerTurnUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ServerAgent {
  processUserMessage(
    message: string,
    options?: { surface?: string; locationContext?: string; maxTokens?: number }
  ): Promise<ChatEntry[]>;
  processUserMessageStream(
    message: string,
    options?: { surface?: string; locationContext?: string; maxTokens?: number }
  ): AsyncIterable<StreamingChunk>;
  getChatHistory(): ChatEntry[];
  getCurrentModel(): string;
  /** Provider-reported counters for the last completed turn, when it gave any. */
  getLastTurnUsage?(): ServerTurnUsage | undefined;
  setModel(model: string): void | Promise<void>;
  setRecoverySessionId?(sessionId: string | undefined): void;
  addToHistory?(message: { role: 'user' | 'assistant' | 'system'; content: string }): void;
  exportConversationState?(): ServerConversationState;
  importConversationState?(state: ServerConversationState): void;
  abortCurrentOperation(): void;
  executeToolByName(
    name: string,
    parameters?: Record<string, unknown>,
    executionExtra?: Record<string, unknown>,
  ): Promise<ToolResult>;
  dispose?(): void;
  systemPromptReady?: Promise<void>;
}

export interface ServerAgentCompletion {
  content: string;
  finishReason: string;
  /** Present only when the provider itself reported the counters. */
  usage?: ServerTurnUsage;
  toolCalls?: Array<{
    name: string;
    id: string;
    success?: boolean;
    output?: string;
    data?: unknown;
    error?: string;
    executionTime?: number;
  }>;
  data?: unknown;
  widgetHtml?: string;
  canvasId?: string;
  canvasPath?: string;
}

export interface ServerAgentRequestOptions {
  maxTokens?: number;
  model?: string;
  /** Transport that originated this turn; defaults to HTTP for route callers. */
  surface?: string;
  /**
   * Rounded `<location_context>` block shared from the phone, for this turn's
   * provider request only. Kept out of `input` so it never reaches history.
   */
  locationContext?: string;
}

/**
 * Same order as the CLI: environment detection, then an explicit xAI key,
 * then the local provider persisted by `buddy onboard` / `doctor --fix`.
 * (The CLI's async xAI OAuth step is not mirrored here.)
 */
function detectServerProvider(): { detected: DetectedProvider | null; isOnboarded: boolean } {
  const found = detectWithSavedAddress();
  if (found || process.env.GROK_API_KEY || process.env.XAI_API_KEY) return { detected: found, isOnboarded: false };
  const onboarded = onboardedProvider();
  return { detected: onboarded, isOnboarded: onboarded !== null };
}

/** The model follows the CLI too: the variable of this provider, then the saved model that is for it. */
function detectServerProviderWithOrigin(): { detected: DetectedProvider | null; fromUserSettings: boolean } {
  const { detected, isOnboarded } = detectServerProvider();
  if (!detected) return { detected, fromUserSettings: false };
  const variable = modelVariable(detected.provider);
  const model = variable ?? savedSessionModel(detected.provider).settingsModel;
  return {
    detected: model ? { ...detected, defaultModel: model } : detected,
    fromUserSettings: !variable && (isOnboarded || Boolean(model)),
  };
}

function onboardedProvider(): DetectedProvider | null {
  try {
    // A copy: the server resolves on every request, and an OLLAMA_HOST left in
    // process.env would make the next detectProviderFromEnv() return Ollama
    // with the catalogue default model instead of the onboarded one.
    return resolveOnboardedLocalProvider(getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true }), { ...process.env });
  } catch {
    return null;
  }
}

/** Provider the server will answer with, and whether its model came from the saved settings. */
export function resolveServerProviderOrigin(): { provider: string | undefined; fromUserSettings: boolean } {
  const { detected, fromUserSettings } = detectServerProviderWithOrigin();
  return { provider: detected?.provider, fromUserSettings };
}

/** The local runtime persisted by onboard / `doctor --fix`, only when the server answers with it. */
export function resolveServerOnboardedProvider(): DetectedProvider | null {
  const { detected, isOnboarded } = detectServerProvider();
  if (!detected || findRuntimeProvider(detected.provider)?.authMode !== 'local') return null;
  return isOnboarded || savedLocalAddress(detected.provider) ? detected : null;
}

export function resolveServerAgentConfig(): ServerAgentConfig {
  return serverConfig(detectServerProviderWithOrigin());
}

function serverConfig({ detected, fromUserSettings }: ReturnType<typeof detectServerProviderWithOrigin>): ServerAgentConfig {
  // Key, address and model of the same provider, never the key of another one.
  if (detected) return { apiKey: detected.apiKey, baseURL: detected.baseURL, model: fromUserSettings ? detected.defaultModel : modelForDetectedProvider(detected) };
  return {
    apiKey: process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
    baseURL: process.env.GROK_BASE_URL,
    model: process.env.GROK_MODEL || fallbackData.offlineGrokDefault,
  };
}

export function listServerModels(): ServerModelInfo[] {
  const { detected, fromUserSettings } = detectServerProviderWithOrigin();
  const created = Math.floor(Date.now() / 1000);
  // One model answers: the one of the provider in use.
  if (detected && detected.provider !== 'grok') {
    const owner = detected.provider === 'gemini' ? 'google' : detected.provider;
    return [{ id: fromUserSettings ? detected.defaultModel : modelForDetectedProvider(detected), object: 'model', created, owned_by: owner }];
  }

  return [
    {
      id: (fromUserSettings && detected?.defaultModel) || process.env.GROK_MODEL || fallbackData.offlineGrokDefault,
      object: 'model',
      created,
      owned_by: 'xai',
    },
    {
      id: getStartupProviderModels().grok.defaultModel,
      object: 'model',
      created,
      owned_by: 'xai',
    },
    {
      id: fallbackData.serverModels.legacyGrok,
      object: 'model',
      created,
      owned_by: 'xai',
    },
  ];
}

/** HTTP sessions keep the host's stored memories out of their system prompt. */
export async function createServerAgent(options: { sharedByUsers?: boolean } = {}): Promise<ServerAgent> {
  const { CodeBuddyAgent } = await import('../agent/codebuddy-agent.js');
  const origin = detectServerProviderWithOrigin();
  const config = serverConfig(origin);
  // A default that is not installed on this Ollama would only answer 404.
  if (config.apiKey === 'ollama' && config.baseURL && !process.env.OLLAMA_MODEL?.trim() && !origin.fromUserSettings) {
    const { model } = await resolveInstalledOllamaModel({ baseURL: config.baseURL, requested: config.model });
    if (model) config.model = model;
  }
  // One process, many clients: the route of a session never serves another one.
  const agent = runDetached(() => new CodeBuddyAgent(
    config.apiKey,
    config.baseURL,
    config.model,
    undefined, undefined, undefined, undefined, undefined, undefined,
    options.sharedByUsers ? { promptMemory: false } : undefined,
  )) as ServerAgent;

  await agent.systemPromptReady;
  return agent;
}

export async function runAgentCompletion(
  agent: ServerAgent,
  input: string,
  options: ServerAgentRequestOptions = {}
): Promise<ServerAgentCompletion> {
  return withRequestModel(agent, options.model, async () => {
    await agent.systemPromptReady;
    const entries = await agent.processUserMessage(input, {
      surface: options.surface ?? 'http',
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.locationContext ? { locationContext: options.locationContext } : {}),
    });
    const content = entries
      .filter((entry) => entry.type === 'assistant' && entry.content.trim().length > 0)
      .map((entry) => entry.content)
      .filter((text) => !isInternalStreamContent(text))
      .join('\n')
      .trim();

    const toolCalls = entries
      .filter((entry) => entry.type === 'tool_result' && entry.toolCall)
      .map((entry) => ({
        name: entry.toolCall!.function.name,
        id: entry.toolCall!.id,
        success: entry.toolResult?.success,
        output: entry.toolResult?.output,
        data: entry.toolResult?.data,
        error: entry.toolResult?.error,
        executionTime: 0,
      }));

    const payloads = entries
      .filter((entry) => entry.type === 'tool_result')
      .map((entry) => entry.toolResult ?? { output: entry.content });
    const { publishAnswerWidget } = await import('../widgets/canvas-publish.js');
    const published = await publishAnswerWidget(content, payloads);
    const data = published.candidate?.data
      ?? entries
        .filter((entry) => entry.type === 'tool_result')
        .map((entry) => entry.toolResult?.data)
        .find((value) => value !== undefined);

    const usage = agent.getLastTurnUsage?.();

    return {
      content,
      finishReason: 'stop',
      ...(usage ? { usage } : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      ...(data !== undefined ? { data } : {}),
      ...(published.widgetHtml ? { widgetHtml: published.widgetHtml } : {}),
      ...(published.canvasId ? { canvasId: published.canvasId, canvasPath: published.canvasPath ?? undefined } : {}),
    };
  });
}

export async function* streamAgentDeltas(
  agent: ServerAgent,
  input: string,
  options: ServerAgentRequestOptions = {}
): AsyncIterable<string> {
  const scope = requestModelScope(agent, options.model);
  try {
    await scope.enter();
    await agent.systemPromptReady;
    const historyStart = agent.getChatHistory().length;
    let emittedContent = false;

    for await (const chunk of agent.processUserMessageStream(input, {
      surface: options.surface ?? 'http',
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.locationContext ? { locationContext: options.locationContext } : {}),
    })) {
      if (chunk.type === 'content' && chunk.content) {
        if (isInternalStreamContent(chunk.content)) {
          continue;
        }
        emittedContent = true;
        yield chunk.content;
      }
    }

    if (!emittedContent) {
      const fallbackContent = agent.getChatHistory()
        .slice(historyStart)
        .filter((entry) => entry.type === 'assistant' && entry.content.trim().length > 0)
        .map((entry) => entry.content)
        .join('\n')
        .trim();

      if (fallbackContent) {
        yield fallbackContent;
      }
    }
  } catch (error) {
    scope.failed = true;
    throw error;
  } finally {
    await scope.restore();
  }
}

/** Direct tool calls have no model selection and require a restored connection. */
export async function executeServerTool(agent: ServerAgent, name: string, parameters: Record<string, unknown>) {
  if (pendingRestores.has(agent)) await requestModelScope(agent).enter();
  return agent.executeToolByName(name, parameters);
}

async function withRequestModel<T>(
  agent: ServerAgent,
  model: string | undefined,
  run: () => Promise<T>
): Promise<T> {
  const scope = requestModelScope(agent, model);
  try {
    await scope.enter();
    return await run();
  } catch (error) {
    scope.failed = true;
    throw error;
  } finally {
    await scope.restore();
  }
}

// A failed setter can leave a retained connection on the temporary model.
// Keep the default pinned. Only an explicit selection may bypass a pending restore.
const pendingRestores = new WeakMap<ServerAgent, string>();

function requestModelScope(agent: ServerAgent, model?: string) {
  const requested = model?.trim();
  const original = pendingRestores.get(agent) ?? agent.getCurrentModel();
  const explicitRecovery = pendingRestores.has(agent) && !!requested && requested !== original;
  async function restoreDefault() {
    if (agent.getCurrentModel() !== original) await agent.setModel(original);
    if (agent.getCurrentModel() !== original) throw new Error('Connection model was not restored');
    pendingRestores.delete(agent);
  }
  let entered = false;
  return {
    failed: false,
    async enter() {
      if (!explicitRecovery && pendingRestores.has(agent)) {
        await restoreDefault();
      }
      entered = true;
      if (requested && requested !== original) {
        await agent.setModel(requested);
        if (agent.getCurrentModel() !== requested) {
          throw new Error('Requested model was not selected');
        }
      }
    },
    async restore() {
      if (!entered || !requested) return;
      try {
        await restoreDefault();
      } catch (error) {
        // Retry only when the setter failed before changing the model.
        try {
          await restoreDefault();
        } catch {
          pendingRestores.set(agent, original);
        }
        // A known unavailable default must not turn a successful explicit
        // recovery into another failed turn. Implicit turns still fail closed.
        if (!this.failed && !explicitRecovery) throw error;
        logger.warn('Connection model restoration failed');
      }
    },
  };
}
