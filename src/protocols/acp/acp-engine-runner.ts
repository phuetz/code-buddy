/**
 * ACP prompt runner backed by Code Buddy's real engine.
 *
 * Each ACP session owns one `CodeBuddyAgent` (created lazily, scoped to the
 * session `cwd`). A prompt turn consumes `processUserMessageStream()` — the
 * same `runTurnLoop` the terminal UI uses — and maps its chunks onto ACP
 * `session/update` notifications as they arrive:
 *
 *   content      → agent_message_chunk (streamed deltas)
 *   reasoning    → agent_thought_chunk
 *   tool_calls   → tool_call (pending), then tool_call_update while the
 *                  model is still streaming the arguments
 *   tool_stream  → tool_call_update in_progress (live output)
 *   tool_result  → tool_call_update completed / failed
 *
 * Confirmations raised by the engine's tools go through ConfirmationService,
 * whose interactive bridge (acp-permission-bridge.ts) forwards them to the
 * editor's `session/request_permission` inside this turn's scope. The session
 * mode selects the PermissionModeManager posture for the turn only.
 */

import { fileURLToPath } from 'url';
import type { StreamingChunk } from '../../agent/types.js';
import type { CodeBuddyToolCall } from '../../codebuddy/client.js';
import type { PermissionMode } from '../../security/permission-modes.js';
import { logger } from '../../utils/logger.js';
import {
  AcpToolCallTracker,
  acpToolKind,
  runInAcpTurn,
  toolCallPath,
} from './acp-permission-bridge.js';
import type { AcpContentBlock, AcpPromptContext, AcpStopReason } from './acp-stdio-server.js';

/** The slice of CodeBuddyAgent this runner depends on (tests inject a fake). */
export interface AcpEngineAgent {
  processUserMessageStream(message: string): AsyncGenerator<StreamingChunk, void, unknown>;
  abortCurrentOperation(): void;
  setWorkingDirectory?(dir: string | undefined): void;
  setModel?(model: string): void;
  exportConversationState?(): unknown;
  importConversationState?(state: never): void;
  dispose?(): void;
}

export interface AcpEngineRunnerOptions {
  createAgent: (args: {
    sessionId: string;
    cwd: string;
  }) => AcpEngineAgent | Promise<AcpEngineAgent>;
  /** Permission posture used when the session has no mode (or an unknown one). */
  defaultPermissionMode: PermissionMode;
  /** Scopes a permission mode to one async flow (PermissionModeManager.withModeAsync). */
  withPermissionMode: <T>(mode: PermissionMode, fn: () => Promise<T>) => Promise<T>;
  /** Isolates "always allow" grants per session (ConfirmationService.withApprovalContextAsync). */
  withApprovalContext?: <T>(contextId: string, fn: () => Promise<T>) => Promise<T>;
  /** Scopes the session `cwd` as a workspace root for the turn (WorkspaceIsolation.withWorkspaceRootAsync). */
  withWorkspaceRoot?: <T>(cwd: string, fn: () => Promise<T>) => Promise<T>;
  /**
   * Routes the engine's text file reads/writes through the editor for the
   * turn (UnifiedVfsRouter.withTextFileDelegate). Only the methods the client
   * advertised in `initialize.clientCapabilities.fs` are delegated.
   */
  withClientFileSystem?: <T>(delegate: AcpTextFileDelegate, fn: () => Promise<T>) => Promise<T>;
  /** Max bytes of a tool output shown in the editor. Default 64 KiB. */
  maxToolOutputBytes?: number;
}

export interface AcpTextFileDelegate {
  readTextFile?(absolutePath: string): Promise<string>;
  writeTextFile?(absolutePath: string, content: string): Promise<void>;
}

export type AcpEngineRunner = ((
  ctx: AcpPromptContext
) => Promise<{ stopReason: AcpStopReason }>) & {
  dispose(): void;
};

const PERMISSION_MODES: ReadonlySet<string> = new Set([
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
]);
const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 64 * 1024;
// The executor ends a turn with a terminal usage footer ("[tokens: … | cost: …]")
// as its own content chunk; an editor shows usage itself (cf. goal-loop.ts).
const USAGE_FOOTER_CHUNK_RE = /^\s*\[tokens: [^\]]*\]\s*$/;

interface SessionAgent {
  agent: AcpEngineAgent;
  cwd: string;
  modelId?: string;
}

export function createAcpEngineRunner(options: AcpEngineRunnerOptions): AcpEngineRunner {
  const agents = new Map<string, Promise<SessionAgent>>();
  const maxOutput = options.maxToolOutputBytes ?? DEFAULT_MAX_TOOL_OUTPUT_BYTES;

  const agentFor = (ctx: AcpPromptContext): Promise<SessionAgent> => {
    let entry = agents.get(ctx.sessionId);
    if (!entry) {
      entry = (async () => {
        const agent = await options.createAgent({ sessionId: ctx.sessionId, cwd: ctx.cwd });
        if (ctx.engineState !== undefined && agent.importConversationState) {
          try {
            agent.importConversationState(ctx.engineState as never);
          } catch (err) {
            logger.warn('[acp-engine] could not restore the saved conversation; starting fresh', {
              sessionId: ctx.sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return { agent, cwd: ctx.cwd };
      })();
      agents.set(ctx.sessionId, entry);
      entry.catch(() => agents.delete(ctx.sessionId));
    }
    return entry;
  };

  const run = async (ctx: AcpPromptContext): Promise<{ stopReason: AcpStopReason }> => {
    const message = promptToMessage(ctx.prompt);
    if (!message) return { stopReason: 'end_turn' };

    const sessionAgent = await agentFor(ctx);
    const { agent } = sessionAgent;
    if (ctx.modelId !== undefined && sessionAgent.modelId !== ctx.modelId) {
      if (!agent.setModel) throw new Error('ACP engine does not support model selection');
      // Restore the conversation first, then apply the explicitly selected model.
      // Reuse the same agent so changing models never discards the history.
      agent.setModel(ctx.modelId);
      sessionAgent.modelId = ctx.modelId;
    }
    if (sessionAgent.cwd !== ctx.cwd) {
      // `session/load` may move a session to another workspace root.
      agent.setWorkingDirectory?.(ctx.cwd);
      sessionAgent.cwd = ctx.cwd;
    }

    const tracker = new AcpToolCallTracker(ctx.cwd);
    const streamedOutput = new Map<string, string>();
    const onAbort = () => agent.abortCurrentOperation();
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const announce = (call: CodeBuddyToolCall): void => {
      const args = parseArgs(call.function.arguments);
      const name = call.function.name;
      const location = toolCallPath(args, ctx.cwd);
      const fields = {
        toolCallId: call.id,
        title: describeToolCall(name, args),
        kind: acpToolKind(name),
        rawInput: args,
        ...(location ? { locations: [{ path: location }] } : {}),
      };
      if (!tracker.has(call.id)) {
        tracker.upsert(call.id, name, args);
        ctx.sendUpdate({ sessionUpdate: 'tool_call', ...fields, status: 'pending' });
      } else {
        // The model is still streaming the arguments: refresh the card.
        tracker.upsert(call.id, name, args);
        ctx.sendUpdate({ sessionUpdate: 'tool_call_update', ...fields });
      }
    };

    const handleChunk = (chunk: StreamingChunk): void => {
      switch (chunk.type) {
        case 'content':
          if (chunk.content && !USAGE_FOOTER_CHUNK_RE.test(chunk.content)) {
            ctx.sendUpdate({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: chunk.content },
            });
          }
          return;
        case 'reasoning':
          if (chunk.reasoning) {
            ctx.sendUpdate({
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: chunk.reasoning },
            });
          }
          return;
        case 'tool_calls':
          for (const call of chunk.toolCalls ?? []) {
            if (call?.id && call.function?.name) announce(call);
          }
          return;
        case 'tool_stream': {
          const data = chunk.toolStreamData;
          if (!data?.toolCallId || !tracker.has(data.toolCallId)) return;
          const text = bound((streamedOutput.get(data.toolCallId) ?? '') + data.delta, maxOutput);
          streamedOutput.set(data.toolCallId, text);
          ctx.sendUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId: data.toolCallId,
            status: 'in_progress',
            content: [{ type: 'content', content: { type: 'text', text } }],
          });
          return;
        }
        case 'tool_result': {
          const call = chunk.toolCall;
          if (!call?.id) return;
          if (!tracker.has(call.id) && call.function?.name) announce(call);
          tracker.complete(call.id);
          const result = chunk.toolResult;
          const success = result?.success !== false;
          const text = success
            ? (result?.output ?? '')
            : (result?.error ?? result?.output ?? 'Tool failed');
          ctx.sendUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId: call.id,
            status: success ? 'completed' : 'failed',
            content: text
              ? [
                  {
                    type: 'content',
                    content: { type: 'text', text: bound(String(text), maxOutput) },
                  },
                ]
              : [],
          });
          return;
        }
        case 'ask_user':
          if (chunk.askUser) {
            const choices =
              chunk.askUser.options.length > 0
                ? `\n${chunk.askUser.options.map((option) => `- ${option}`).join('\n')}`
                : '';
            ctx.sendUpdate({
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `\n${chunk.askUser.question}${choices}\n` },
            });
          }
          return;
        default:
          // token_count, done, steer, plan_progress, diff_preview, run_event:
          // no ACP counterpart worth emitting.
          return;
      }
    };

    const modeId = ctx.modeId;
    const mode: PermissionMode =
      modeId && PERMISSION_MODES.has(modeId)
        ? (modeId as PermissionMode)
        : options.defaultPermissionMode;

    const turn = () =>
      runInAcpTurn(
        {
          sessionId: ctx.sessionId,
          cwd: ctx.cwd,
          signal: ctx.signal,
          tracker,
          sendUpdate: ctx.sendUpdate,
          requestPermission: (params) => ctx.requestClient('session/request_permission', params),
        },
        async () => {
          for await (const chunk of agent.processUserMessageStream(message)) {
            if (ctx.signal.aborted) break;
            handleChunk(chunk);
          }
        }
      );
    const delegate = clientFileDelegate(ctx);
    const fileScopedTurn =
      options.withClientFileSystem && delegate
        ? () => options.withClientFileSystem!(delegate, turn)
        : turn;
    const permissionScopedTurn = () => options.withPermissionMode(mode, fileScopedTurn);
    const scopedTurn = options.withWorkspaceRoot
      ? () => options.withWorkspaceRoot!(ctx.cwd, permissionScopedTurn)
      : permissionScopedTurn;

    try {
      if (options.withApprovalContext) {
        await options.withApprovalContext(`acp:${ctx.sessionId}`, scopedTurn);
      } else {
        await scopedTurn();
      }
    } catch (err) {
      if (!ctx.signal.aborted) throw err;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      for (const id of tracker.pendingIds()) {
        ctx.sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: 'failed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: ctx.signal.aborted ? 'Cancelled.' : 'Not executed.' },
            },
          ],
        });
      }
      if (agent.exportConversationState && ctx.saveEngineState) {
        try {
          ctx.saveEngineState(agent.exportConversationState());
        } catch (err) {
          logger.warn('[acp-engine] could not export the conversation state', {
            sessionId: ctx.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { stopReason: ctx.signal.aborted ? 'cancelled' : 'end_turn' };
  };

  return Object.assign(run, {
    dispose(): void {
      for (const entry of agents.values()) {
        void entry.then(({ agent }) => agent.dispose?.()).catch(() => undefined);
      }
      agents.clear();
    },
  });
}

/** Client fs/* methods advertised by the editor, as a text file delegate (or none). */
function clientFileDelegate(ctx: AcpPromptContext): AcpTextFileDelegate | undefined {
  const canRead = ctx.canRequestClient('fs/read_text_file');
  const canWrite = ctx.canRequestClient('fs/write_text_file');
  if (!canRead && !canWrite) return undefined;
  return {
    ...(canRead
      ? {
          readTextFile: async (absolutePath: string) => {
            const result = await ctx.requestClient('fs/read_text_file', {
              sessionId: ctx.sessionId,
              path: absolutePath,
            });
            const content = (result as { content?: unknown } | null)?.content;
            if (typeof content !== 'string')
              throw new Error(`fs/read_text_file returned no text for ${absolutePath}`);
            return content;
          },
        }
      : {}),
    ...(canWrite
      ? {
          writeTextFile: async (absolutePath: string, content: string) => {
            await ctx.requestClient('fs/write_text_file', {
              sessionId: ctx.sessionId,
              path: absolutePath,
              content,
            });
          },
        }
      : {}),
  };
}

/**
 * Flatten ACP content blocks into the engine's user message. Resource links
 * stay references (the agent reads them with its own tools, under its own
 * policy); embedded text resources are inlined.
 */
export function promptToMessage(prompt: AcpContentBlock[]): string {
  const parts: string[] = [];
  for (const block of prompt) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
      parts.push(`[Fichier référencé : ${uriToDisplayPath(block.uri)}]`);
    } else if (block.type === 'resource') {
      const resource = block.resource as { uri?: unknown; text?: unknown } | undefined;
      const uri = typeof resource?.uri === 'string' ? uriToDisplayPath(resource.uri) : 'ressource';
      if (typeof resource?.text === 'string') {
        parts.push(`[Contenu de ${uri}]\n\`\`\`\n${resource.text}\n\`\`\``);
      } else {
        parts.push(`[Ressource binaire jointe, non incluse : ${uri}]`);
      }
    }
  }
  return parts.join('\n\n').trim();
}

function uriToDisplayPath(uri: string): string {
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return uri;
    }
  }
  return uri;
}

function parseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    // Arguments still streaming (partial JSON).
    return {};
  }
}

function describeToolCall(name: string, args: Record<string, unknown>): string {
  const target = ['file_path', 'path', 'target_file', 'command', 'query', 'pattern']
    .map((key) => args[key])
    .find((value): value is string => typeof value === 'string' && value.trim() !== '');
  if (!target) return name;
  const short = target.length > 120 ? `${target.slice(0, 117)}...` : target;
  return `${name}: ${short}`;
}

function bound(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return text;
  return `${text.slice(0, maxBytes)}\n... [tronqué]`;
}
