import { getStartupProviderModels } from '../config/provider-model-data.js';
import { fallbackData } from '../config/model-fallbacks.js';
import { getAnthropicModel } from '../config/model-defaults.js';
import type { ChatEntry, StreamingChunk } from '../agent/types.js';
import type { CodeBuddyMessage } from '../codebuddy/client.js';
import type { ContextManagerConversationState } from '../context/context-manager-v2.js';
import type { ToolResult } from '../types/index.js';
import { isInternalStreamContent } from '../utils/internal-stream-content.js';
import { detectProviderFromEnv, type DetectedProvider } from '../utils/provider-detector.js';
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
  setModel(model: string): void;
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
function detectServerProviderWithOrigin(): { detected: DetectedProvider | null; fromUserSettings: boolean } {
  const detected = detectProviderFromEnv();
  if (detected || process.env.GROK_API_KEY || process.env.XAI_API_KEY) return { detected, fromUserSettings: false };
  try {
    // A copy: the server resolves on every request, and an OLLAMA_HOST left in
    // process.env would make the next detectProviderFromEnv() return Ollama
    // with the catalogue default model instead of the onboarded one.
    const onboarded = resolveOnboardedLocalProvider(getSettingsManager().readUserSettingsIfPresent(), { ...process.env });
    return { detected: onboarded, fromUserSettings: onboarded !== null };
  } catch {
    return { detected: null, fromUserSettings: false };
  }
}

function detectServerProvider(): DetectedProvider | null {
  return detectServerProviderWithOrigin().detected;
}

/** Provider the server will answer with, and whether it came from user-settings.json. */
export function resolveServerProviderOrigin(): { provider: string | undefined; fromUserSettings: boolean } {
  const { detected, fromUserSettings } = detectServerProviderWithOrigin();
  return { provider: detected?.provider, fromUserSettings };
}

/** The provider persisted by onboard / `doctor --fix`, only when the server answers with it. */
export function resolveServerOnboardedProvider(): DetectedProvider | null {
  const { detected, fromUserSettings } = detectServerProviderWithOrigin();
  return fromUserSettings ? detected : null;
}

export function resolveServerAgentConfig(): ServerAgentConfig {
  const detected = detectServerProvider();

  return {
    apiKey: detected?.apiKey || process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
    baseURL: detected?.baseURL || process.env.GROK_BASE_URL,
    model: process.env.GROK_MODEL || detected?.defaultModel || fallbackData.offlineGrokDefault,
  };
}

export function listServerModels(): ServerModelInfo[] {
  const detected = detectServerProvider();
  const created = Math.floor(Date.now() / 1000);
  const configuredModel = process.env.GROK_MODEL || detected?.defaultModel;

  if (detected?.provider === 'chatgpt') {
    return [
      {
        id: configuredModel || getStartupProviderModels().chatgpt.defaultModel,
        object: 'model',
        created,
        owned_by: 'chatgpt',
      },
    ];
  }

  if (detected?.provider === 'openai') {
    return [
      {
        id: configuredModel || getStartupProviderModels().openai.defaultModel,
        object: 'model',
        created,
        owned_by: 'openai',
      },
    ];
  }

  if (detected?.provider === 'gemini') {
    return [
      {
        id: configuredModel || getStartupProviderModels().gemini.defaultModel,
        object: 'model',
        created,
        owned_by: 'google',
      },
    ];
  }

  if (detected?.provider === 'anthropic') {
    return [
      {
        id: configuredModel || getAnthropicModel(),
        object: 'model',
        created,
        owned_by: 'anthropic',
      },
    ];
  }

  if (detected?.provider === 'ollama') {
    return [
      {
        id: configuredModel || fallbackData.serverModels.ollama,
        object: 'model',
        created,
        owned_by: 'ollama',
      },
    ];
  }

  return [
    {
      id: process.env.GROK_MODEL || fallbackData.offlineGrokDefault,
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

export async function createServerAgent(): Promise<ServerAgent> {
  const { CodeBuddyAgent } = await import('../agent/codebuddy-agent.js');
  const config = resolveServerAgentConfig();
  const agent = new CodeBuddyAgent(
    config.apiKey,
    config.baseURL,
    config.model
  ) as ServerAgent;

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
  const originalModel = agent.getCurrentModel();
  const requestedModel = options.model?.trim();

  if (requestedModel && requestedModel !== originalModel) {
    agent.setModel(requestedModel);
  }

  try {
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
  } finally {
    if (requestedModel && agent.getCurrentModel() !== originalModel) {
      agent.setModel(originalModel);
    }
  }
}

async function withRequestModel<T>(
  agent: ServerAgent,
  model: string | undefined,
  run: () => Promise<T>
): Promise<T> {
  const originalModel = agent.getCurrentModel();
  const requestedModel = model?.trim();

  if (requestedModel && requestedModel !== originalModel) {
    agent.setModel(requestedModel);
  }

  try {
    return await run();
  } finally {
    if (requestedModel && agent.getCurrentModel() !== originalModel) {
      agent.setModel(originalModel);
    }
  }
}
