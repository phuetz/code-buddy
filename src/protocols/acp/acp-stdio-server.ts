/**
 * ACP (Agent Client Protocol) stdio server — editor integration.
 *
 * This is the **Zed Agent Client Protocol** (https://agentclientprotocol.com):
 * a code editor (the *client*) spawns Code Buddy as a subprocess and exchanges
 * JSON-RPC 2.0 messages over **newline-delimited JSON on stdio**. It is distinct
 * from Code Buddy's internal `src/acp/protocol.ts` (agent message router) and the
 * HTTP "Agent Communication Protocol" in `src/protocols/acp/acp-server.ts`.
 *
 * Implemented methods (grounded in the published schema, SDK 1.9.0):
 * - `initialize`        → capability negotiation. An unsupported client
 *                         version is answered with the latest version this
 *                         agent supports (the client decides to disconnect).
 * - `session/new`       → `{ sessionId, modes? }` (`cwd` must be absolute).
 * - `session/list`      → discovers sessions, optionally filtered by `cwd`.
 * - `session/load`      → resumes a session, replays its history as
 *                         `session/update` notifications (user + agent chunks,
 *                         tool calls) and hands the runner its saved state.
 * - `session/set_mode`  → switches the session mode when modes are configured.
 * - `session/set_model` → selects a configured model between prompt turns.
 * - `session/prompt`    → runs the injected prompt runner, streaming
 *                         `session/update` notifications, resolving to
 *                         `{ stopReason }`. Baseline content blocks `text` and
 *                         `resource_link` plus embedded `resource` are accepted.
 * - `session/cancel`    → notification; aborts the active turn (→ `cancelled`).
 * - Agent→client calls  → prompt runners can call client methods such as
 *                         `fs/read_text_file` or `session/request_permission`
 *                         and await the JSON-RPC response. Optional client
 *                         methods are gated by `initialize.clientCapabilities`;
 *                         unknown methods fail closed.
 *
 * The transport + protocol layer is deliberate-and-tested; the `promptRunner`
 * is injected so the CLI wires the real agent (`acp-engine-runner.ts`) while
 * tests drive a deterministic runner.
 */

import { randomUUID } from 'crypto';
import * as path from 'path';
import type { Readable, Writable } from 'node:stream';
import { AcpSessionStore } from './acp-session-store.js';
import { logger } from '../../utils/logger.js';

export const ACP_PROTOCOL_VERSION = 1;

export interface AcpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export type AcpStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled';

export interface AcpSessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export interface AcpClientCapabilities {
  fs?: {
    readTextFile?: boolean;
    writeTextFile?: boolean;
  };
  terminal?: boolean;
  [key: string]: unknown;
}

export interface AcpPromptContext {
  sessionId: string;
  cwd: string;
  clientCapabilities: AcpClientCapabilities;
  mcpServers?: unknown;
  canRequestClient: (method: string) => boolean;
  prompt: AcpContentBlock[];
  signal: AbortSignal;
  requestClient: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  sendUpdate: (update: AcpSessionUpdate) => void;
  /** Current session mode id, when the server is configured with modes. */
  modeId?: string;
  /** Selected model on the configured provider, when model selection is enabled. */
  modelId?: string;
  /** Runner state saved by a previous turn (possibly by an earlier process). */
  engineState?: unknown;
  /** Persist runner state with the session so `session/load` can restore it. */
  saveEngineState?: (state: unknown) => void;
}

export type AcpPromptRunner = (ctx: AcpPromptContext) => Promise<{ stopReason: AcpStopReason }>;

export interface AcpAgentInfo {
  name: string;
  title?: string;
  version: string;
}

export interface AcpSessionMode {
  id: string;
  name: string;
  description?: string;
}

export interface AcpSessionModesConfig {
  availableModes: AcpSessionMode[];
  defaultModeId: string;
}

export interface AcpSessionModelsConfig {
  availableModels: Array<{ modelId: string; name: string; description?: string }>;
  defaultModelId: string;
}

export interface AcpStdioServerOptions {
  store?: AcpSessionStore;
  promptRunner: AcpPromptRunner;
  /** Defaults to process.stdin. */
  input?: Readable;
  /** Defaults to process.stdout. */
  output?: Writable;
  agentInfo?: AcpAgentInfo;
  /** Defaults to 120s; set to 0 to disable. */
  clientRequestTimeoutMs?: number;
  protocolVersion?: number;
  /** Session modes advertised in `session/new` / `session/load` (`session/set_mode`). */
  modes?: AcpSessionModesConfig;
  /** Explicit models supported by this runner, all on its configured provider. */
  models?: AcpSessionModelsConfig;
}

/** Streamed text updates that are coalesced into one history entry. */
const CHUNK_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk']);

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface AcpSession {
  cwd: string;
  active: AbortController | null;
  history: AcpSessionUpdate[];
  title?: string;
  updatedAt: string;
  mcpServers?: unknown;
  modeId?: string;
  modelId?: string;
  engineState?: unknown;
}

interface PendingClientRequest {
  reject: (error: Error) => void;
  resolve: (result: unknown) => void;
  signal?: AbortSignal;
  timeout?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalStringParam(params: Record<string, unknown>, key: string, errorMessage: string): string | undefined {
  if (params[key] === undefined) return undefined;
  const value = asString(params[key]);
  if (!value) throw invalidParamsError(errorMessage);
  return value;
}

/** The schema requires session paths (`cwd`) to be absolute. */
function optionalAbsolutePathParam(params: Record<string, unknown>, key: string, errorMessage: string): string | undefined {
  const value = optionalStringParam(params, key, errorMessage);
  if (value !== undefined && !path.isAbsolute(value)) {
    throw invalidParamsError(`${errorMessage}: must be an absolute path`);
  }
  return value;
}

/** Text of a streamed chunk update, or undefined for any other update. */
function chunkText(update: AcpSessionUpdate): string | undefined {
  if (!CHUNK_UPDATES.has(update.sessionUpdate)) return undefined;
  const content = asRecord(update.content);
  return content?.type === 'text' && typeof content.text === 'string' ? content.text : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export class AcpStdioServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly promptRunner: AcpPromptRunner;
  private readonly agentInfo: AcpAgentInfo;
  private readonly protocolVersion: number;
  private readonly clientRequestTimeoutMs: number;
  private readonly sessions = new Map<string, AcpSession>();
  private readonly pendingClientRequests = new Map<string, PendingClientRequest>();
  private readonly store: AcpSessionStore;
  private readonly modes?: AcpSessionModesConfig;
  private readonly models?: AcpSessionModelsConfig;
  private storeLoaded = false;
  /** In-flight fire-and-forget persistSession() writes (see whenIdle()). */
  private readonly pendingPersists = new Set<Promise<void>>();
  private clientCapabilities: AcpClientCapabilities = {};
  private nextClientRequestId = 0;
  private buffer = '';
  private started = false;
  private readonly onData = (chunk: Buffer | string): void => this.ingest(chunk);

  constructor(options: AcpStdioServerOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.promptRunner = options.promptRunner;
    this.agentInfo = options.agentInfo ?? { name: 'Code Buddy', title: 'Code Buddy', version: '1.0.0' };
    this.protocolVersion = options.protocolVersion ?? ACP_PROTOCOL_VERSION;
    this.clientRequestTimeoutMs = options.clientRequestTimeoutMs ?? 120_000;
    this.store = options.store ?? new AcpSessionStore();
    if (options.modes) {
      if (!options.modes.availableModes.some((mode) => mode.id === options.modes?.defaultModeId)) {
        throw new Error(`ACP defaultModeId is not an available mode: ${options.modes.defaultModeId}`);
      }
      this.modes = options.modes;
    }
    if (options.models) {
      const ids = options.models.availableModels.map((model) => model.modelId);
      if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length ||
          !ids.includes(options.models.defaultModelId)) {
        throw new Error('ACP models must have unique non-empty ids and include defaultModelId');
      }
      this.models = {
        defaultModelId: options.models.defaultModelId,
        availableModels: options.models.availableModels.map((model) => ({ ...model })),
      };
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.input.setEncoding?.('utf8');
    this.input.on('data', this.onData);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.input.off?.('data', this.onData);
    this.abortActiveSessions();
    this.rejectPendingClientRequests('ACP server stopped.');
  }

  private ingest(chunk: Buffer | string): void {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) void this.handleLine(line);
    }
  }

  private write(message: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private sendUpdate(sessionId: string, update: AcpSessionUpdate, options: { record?: boolean } = {}): void {
    if (options.record !== false) this.recordUpdate(sessionId, update);
    this.write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
  }

  /**
   * Append an update to the replayable history. Consecutive text chunks of the
   * same kind are merged into one entry (a streamed answer is hundreds of
   * deltas) and are not persisted one by one: the turn end persists them.
   */
  private recordUpdate(sessionId: string, update: AcpSessionUpdate): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const text = chunkText(update);
    if (text !== undefined) {
      const last = session.history[session.history.length - 1];
      const lastText = last ? chunkText(last) : undefined;
      if (last && lastText !== undefined && last.sessionUpdate === update.sessionUpdate) {
        session.history[session.history.length - 1] = {
          ...last,
          content: { type: 'text', text: lastText + text },
        };
      } else {
        session.history.push({ ...update, content: { type: 'text', text } });
      }
      return;
    }
    session.history.push(update);
    void this.persistSession(sessionId);
  }

  private ensureStoreLoaded(): void | Promise<void> {
    if (this.storeLoaded) return;
    this.storeLoaded = true;
    return this.store.listAll().then((loaded) => {
      for (const s of loaded) {
        if (!this.sessions.has(s.sessionId)) {
          this.sessions.set(s.sessionId, {
            cwd: s.cwd,
            active: null,
            history: s.history as AcpSessionUpdate[],
            mcpServers: s.mcpServers,
            title: s.title,
            updatedAt: s.updatedAt,
            modeId: s.modeId,
            ...(this.models ? { modelId: this.configuredModelId(s.modelId) } : {}),
            engineState: s.engineState,
          });
        }
      }
    }).catch((err) => {
      this.storeLoaded = false;
      throw err;
    });
  }

  /**
   * Fire-and-forget persistence (`void this.persistSession(...)`): a failed
   * write must be logged, never surface as an unhandled rejection.
   */
  private persistSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return Promise.resolve();
    const snapshot = {
      sessionId,
      cwd: s.cwd,
      history: s.history,
      mcpServers: s.mcpServers,
      title: s.title,
      updatedAt: s.updatedAt,
      ...(s.modeId !== undefined ? { modeId: s.modeId } : {}),
      ...(s.modelId !== undefined ? { modelId: s.modelId } : {}),
      ...(s.engineState !== undefined ? { engineState: s.engineState } : {}),
    };
    const write = this.store.save(snapshot).catch((err: unknown) => {
      logger.warn?.('[acp] failed to persist session', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this.pendingPersists.add(write);
    void write.finally(() => this.pendingPersists.delete(write));
    return write;
  }

  /**
   * Resolves once every in-flight session write has settled (successfully or
   * not). Callers that stop the server and then remove its store directory
   * (tests, a tear-down) await this first: on Windows a write still holding
   * `<id>.json.tmp` open makes the directory removal fail with ENOTEMPTY.
   */
  async whenIdle(): Promise<void> {
    while (this.pendingPersists.size > 0) {
      await Promise.allSettled([...this.pendingPersists]);
    }
  }

  private requestClient(
    method: string,
    params: Record<string, unknown> = {},
    options: { clientCapabilities?: AcpClientCapabilities; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const clientCapabilities = options.clientCapabilities ?? this.clientCapabilities;
    if (!canRequestClientWithCapabilities(method, clientCapabilities)) {
      return Promise.reject(this.createClientRequestError(
        `ACP client method is not advertised by initialize.clientCapabilities: ${method}`,
        -32601,
      ));
    }

    const id = `codebuddy-${++this.nextClientRequestId}`;
    const signal = options.signal;

    if (signal?.aborted) {
      return Promise.reject(this.createClientRequestError('ACP client request aborted.'));
    }

    return new Promise((resolve, reject) => {
      const pending: PendingClientRequest = {
        resolve,
        reject,
        signal,
      };
      pending.onAbort = () => {
        this.pendingClientRequests.delete(id);
        if (pending.timeout) clearTimeout(pending.timeout);
        reject(this.createClientRequestError('ACP client request aborted.'));
      };
      if (this.clientRequestTimeoutMs > 0) {
        pending.timeout = setTimeout(() => {
          this.pendingClientRequests.delete(id);
          if (pending.onAbort) signal?.removeEventListener('abort', pending.onAbort);
          reject(this.createClientRequestError(
            `ACP client request timed out after ${this.clientRequestTimeoutMs}ms: ${method}`,
            -32000,
          ));
        }, this.clientRequestTimeoutMs);
      }
      signal?.addEventListener('abort', pending.onAbort, { once: true });
      this.pendingClientRequests.set(id, pending);
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private async handleLine(line: string): Promise<void> {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const id = msg.id;
    const isRequest = id !== undefined;
    const method = msg.method;
    const rawParams = msg.params;

    if (isRequest && typeof method !== 'string' && (
      hasJsonRpcResponsePayload(msg)
      || (isValidJsonRpcId(id) && this.pendingClientRequests.has(String(id)))
    )) {
      if (msg.jsonrpc !== '2.0' || !isValidJsonRpcId(id) || !hasExactlyOneJsonRpcResponsePayload(msg)) {
        this.handleClientResponse(String(id), {
          jsonrpc: '2.0',
          id: isValidJsonRpcId(id) ? id : null,
          error: { code: -32600, message: 'Invalid ACP client response' },
        });
        return;
      }
      if ('error' in msg && msg.error !== undefined && !isJsonRpcErrorPayload(msg.error)) {
        this.handleClientResponse(String(id), {
          jsonrpc: '2.0',
          id,
          error: { code: -32600, message: 'Invalid ACP client response' },
        });
        return;
      }
      this.handleClientResponse(String(id), msg);
      return;
    }

    if (isRequest && msg.jsonrpc !== '2.0' && !('result' in msg || 'error' in msg)) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    if (isRequest && !isValidJsonRpcId(id)) {
      this.write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    if (isRequest && typeof method !== 'string') {
      this.write({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    // `session/cancel` is commonly sent as a notification, but some JSON-RPC
    // clients include an id. Keep both forms interoperable.
    if (method === 'session/cancel') {
      const params = parseJsonRpcParams(rawParams);
      if (!params) {
        if (isRequest) {
          this.write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } });
        }
        return;
      }
      const cancelled = this.handleCancel(params);
      if (isRequest) {
        if (!cancelled) {
          this.write({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Unknown or missing sessionId' },
          });
          return;
        }
        this.write({ jsonrpc: '2.0', id, result: null });
      }
      return;
    }

    if (!isRequest || typeof method !== 'string') {
      // Ignore other notifications and any client responses.
      return;
    }

    const params = parseJsonRpcParams(rawParams);
    if (!params) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } });
      return;
    }

    try {
      const result = await this.dispatch(method, params);
      this.write({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const error = err as { code?: number; message?: string };
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: error.code ?? -32603, message: error.message ?? String(err) },
      });
    }
  }

  private dispatch(method: string, params: Record<string, unknown>): unknown {
    const run = () => {
      switch (method) {
        case 'initialize':
          return this.handleInitialize(params);
        case 'session/new':
          return this.handleNewSession(params);
        case 'session/list':
          return this.handleListSessions(params);
        case 'session/load':
          return this.handleLoadSession(params);
        case 'session/set_mode':
          return this.handleSetMode(params);
        case 'session/set_model':
          return this.handleSetModel(params);
        case 'session/prompt':
          return this.handlePrompt(params);
        default: {
          const error = new Error(`Method not found: ${method}`) as Error & { code?: number };
          error.code = -32601;
          throw error;
        }
      }
    };

    if (method.startsWith('session/') && !this.storeLoaded) {
      const p = this.ensureStoreLoaded();
      if (p) return p.then(run);
    }
    return run();
  }

  private handleInitialize(params: Record<string, unknown>): unknown {
    // The schema types protocolVersion as uint16. A well-formed but different
    // version is NOT an error: the agent answers with the latest version it
    // supports and the client decides whether to disconnect.
    const requested = params.protocolVersion;
    if (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 0 || requested > 65535) {
      throw invalidParamsError(`Invalid initialize protocolVersion: ${String(requested)}`);
    }

    this.clientCapabilities = parseClientCapabilities(params.clientCapabilities);
    return {
      protocolVersion: this.protocolVersion,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false, acp: false },
        sessionCapabilities: { list: {} },
      },
      agentInfo: this.agentInfo,
      authMethods: [],
    };
  }

  private modesState(modeId: string | undefined): unknown {
    if (!this.modes) return null;
    return {
      currentModeId: modeId ?? this.modes.defaultModeId,
      availableModes: this.modes.availableModes,
    };
  }

  private configuredModelId(modelId: string | undefined): string | undefined {
    if (!this.models) return undefined;
    return this.models.availableModels.some((model) => model.modelId === modelId)
      ? modelId
      : this.models.defaultModelId;
  }

  private modelsState(modelId: string | undefined): unknown {
    if (!this.models) return null;
    return {
      currentModelId: this.configuredModelId(modelId),
      availableModels: this.models.availableModels,
    };
  }

  private handleNewSession(params: Record<string, unknown>): unknown {
    const cwd = optionalAbsolutePathParam(params, 'cwd', 'Invalid session/new cwd') ?? process.cwd();
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      cwd,
      active: null,
      history: [],
      mcpServers: params.mcpServers,
      updatedAt: new Date().toISOString(),
      ...(this.modes ? { modeId: this.modes.defaultModeId } : {}),
      ...(this.models ? { modelId: this.models.defaultModelId } : {}),
    });
    void this.persistSession(sessionId);
    return {
      sessionId,
      ...(this.modes ? { modes: this.modesState(this.modes.defaultModeId) } : {}),
      ...(this.models ? { models: this.modelsState(this.models.defaultModelId) } : {}),
    };
  }

  private handleSetModel(params: Record<string, unknown>): unknown {
    if (!this.models) {
      const error = new Error('Method not found: session/set_model') as Error & { code?: number };
      error.code = -32601;
      throw error;
    }
    const sessionId = asString(params.sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) throw invalidParamsError('Unknown or missing sessionId');
    const modelId = asString(params.modelId);
    if (!modelId || !this.models.availableModels.some((model) => model.modelId === modelId)) {
      throw invalidParamsError(`Unknown session model: ${String(params.modelId)}`);
    }
    if (session.active) {
      const error = new Error('Session has an active prompt; cancel or wait before changing its model') as Error & { code?: number };
      error.code = -32000;
      throw error;
    }
    session.modelId = modelId;
    session.updatedAt = new Date().toISOString();
    void this.persistSession(sessionId);
    return {};
  }

  private handleSetMode(params: Record<string, unknown>): unknown {
    const sessionId = asString(params.sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) throw invalidParamsError('Unknown or missing sessionId');
    if (!this.modes) {
      const error = new Error('Method not found: session/set_mode') as Error & { code?: number };
      error.code = -32601;
      throw error;
    }
    const modeId = asString(params.modeId);
    if (!modeId || !this.modes.availableModes.some((mode) => mode.id === modeId)) {
      throw invalidParamsError(`Unknown session mode: ${String(params.modeId)}`);
    }
    // A running turn keeps the posture it started with; the switch applies
    // from the next prompt (the permission scope is bound per turn).
    session.modeId = modeId;
    session.updatedAt = new Date().toISOString();
    void this.persistSession(sessionId);
    return {};
  }

  private handleListSessions(params: Record<string, unknown>): unknown {
    if (params.cursor !== undefined) {
      const error = new Error('Invalid or unsupported session/list cursor') as Error & { code?: number };
      error.code = -32602;
      throw error;
    }

    const cwd = optionalStringParam(params, 'cwd', 'Invalid session/list cwd');
    const sessions = [...this.sessions.entries()]
      .filter(([, session]) => !cwd || session.cwd === cwd)
      .sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt))
      .map(([sessionId, session]) => ({
        sessionId,
        cwd: session.cwd,
        ...(session.title ? { title: session.title } : {}),
        updatedAt: session.updatedAt,
        _meta: {
          messageCount: session.history.length,
          active: session.active !== null,
        },
      }));

    return { sessions };
  }

  private handleLoadSession(params: Record<string, unknown>): unknown {
    const sessionId = asString(params.sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) {
      const error = new Error('Unknown or missing sessionId') as Error & { code?: number };
      error.code = -32602;
      throw error;
    }
    if (session.active) {
      const error = new Error('Session has an active prompt; cancel or wait before loading') as Error & { code?: number };
      error.code = -32000;
      throw error;
    }

    const cwd = optionalAbsolutePathParam(params, 'cwd', 'Invalid session/load cwd');
    if (cwd) session.cwd = cwd;
    if ('mcpServers' in params) session.mcpServers = params.mcpServers;
    session.updatedAt = new Date().toISOString();
    void this.persistSession(sessionId);

    for (const update of session.history) {
      this.sendUpdate(sessionId, update, { record: false });
    }

    return {
      configOptions: null,
      modes: this.modesState(session.modeId),
      ...(this.models ? { models: this.modelsState(session.modelId) } : {}),
    };
  }

  private async handlePrompt(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = asString(params.sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!sessionId || !session) {
      const error = new Error('Unknown or missing sessionId') as Error & { code?: number };
      error.code = -32602;
      throw error;
    }
    if (session.active) {
      const error = new Error('Session already has an active prompt') as Error & { code?: number };
      error.code = -32000;
      throw error;
    }
    const prompt = parsePromptContentBlocks(params.prompt);
    const controller = new AbortController();
    session.active = controller;
    if (!session.title) {
      session.title = buildSessionTitle(prompt);
    }
    // The client already shows what the user typed; record it (not send it)
    // so a later `session/load` replays the user side of the conversation.
    for (const block of prompt) {
      this.recordUpdate(sessionId, { sessionUpdate: 'user_message_chunk', content: block });
    }

    try {
      session.updatedAt = new Date().toISOString();
      const clientCapabilities = this.clientCapabilities;
      const { stopReason } = await this.promptRunner({
        sessionId,
        cwd: session.cwd,
        clientCapabilities,
        mcpServers: session.mcpServers,
        canRequestClient: (method) => canRequestClientWithCapabilities(method, clientCapabilities),
        prompt,
        signal: controller.signal,
        requestClient: (method, requestParams = {}) => this.requestClient(method, requestParams, {
          clientCapabilities,
          signal: controller.signal,
        }),
        sendUpdate: (update) => this.sendUpdate(sessionId, update),
        ...(session.modeId !== undefined ? { modeId: session.modeId } : {}),
        ...(session.modelId !== undefined ? { modelId: session.modelId } : {}),
        ...(session.engineState !== undefined ? { engineState: session.engineState } : {}),
        saveEngineState: (state) => {
          session.engineState = state;
        },
      });
      return { stopReason: controller.signal.aborted ? 'cancelled' : stopReason };
    } catch (err) {
      if (controller.signal.aborted) return { stopReason: 'cancelled' };
      throw err;
    } finally {
      session.active = null;
      session.updatedAt = new Date().toISOString();
      void this.persistSession(sessionId);
    }
  }

  private handleCancel(params: Record<string, unknown>): boolean {
    const sessionId = asString(params.sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) return false;
    session?.active?.abort();
    return true;
  }

  private abortActiveSessions(): void {
    for (const session of this.sessions.values()) {
      session.active?.abort();
    }
  }

  private handleClientResponse(id: string, msg: JsonRpcMessage): void {
    const pending = this.pendingClientRequests.get(id);
    if (!pending) return;

    this.pendingClientRequests.delete(id);
    if (pending.timeout) clearTimeout(pending.timeout);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener('abort', pending.onAbort);
    }

    if (msg.error) {
      pending.reject(this.createClientRequestError(
        msg.error.message ?? 'ACP client request failed.',
        msg.error.code,
        msg.error.data,
      ));
      return;
    }

    pending.resolve(msg.result ?? null);
  }

  private rejectPendingClientRequests(message: string): void {
    for (const [id, pending] of this.pendingClientRequests) {
      this.pendingClientRequests.delete(id);
      if (pending.timeout) clearTimeout(pending.timeout);
      if (pending.signal && pending.onAbort) {
        pending.signal.removeEventListener('abort', pending.onAbort);
      }
      pending.reject(this.createClientRequestError(message));
    }
  }

  private createClientRequestError(message: string, code?: number, data?: unknown): Error {
    const error = new Error(message) as Error & { code?: number; data?: unknown };
    if (code !== undefined) error.code = code;
    if (data !== undefined) error.data = data;
    return error;
  }

  private canRequestClient(method: string): boolean {
    return canRequestClientWithCapabilities(method, this.clientCapabilities);
  }
}

function canRequestClientWithCapabilities(method: string, clientCapabilities: AcpClientCapabilities): boolean {
  if (method === 'session/request_permission') return true;
  if (method === 'fs/read_text_file') return clientCapabilities.fs?.readTextFile === true;
  if (method === 'fs/write_text_file') return clientCapabilities.fs?.writeTextFile === true;
  if (method.startsWith('terminal/')) return clientCapabilities.terminal === true;
  return false;
}

function parseClientCapabilities(value: unknown): AcpClientCapabilities {
  if (value === undefined) return {};
  const input = asRecord(value);
  if (!input) throw invalidParamsError('Invalid initialize clientCapabilities');

  const fsCapabilities = optionalRecordCapability(input, 'fs', 'Invalid initialize clientCapabilities.fs');
  const terminal = optionalBooleanCapability(input, 'terminal', 'Invalid initialize clientCapabilities.terminal');
  return {
    ...input,
    fs: fsCapabilities
      ? {
        ...fsCapabilities,
        readTextFile: optionalBooleanCapability(
          fsCapabilities,
          'readTextFile',
          'Invalid initialize clientCapabilities.fs.readTextFile',
        ) === true,
        writeTextFile: optionalBooleanCapability(
          fsCapabilities,
          'writeTextFile',
          'Invalid initialize clientCapabilities.fs.writeTextFile',
        ) === true,
      }
      : undefined,
    terminal: terminal === true,
  };
}

function optionalRecordCapability(
  params: Record<string, unknown>,
  key: string,
  errorMessage: string,
): Record<string, unknown> | undefined {
  if (params[key] === undefined) return undefined;
  const value = asRecord(params[key]);
  if (!value) throw invalidParamsError(errorMessage);
  return value;
}

function optionalBooleanCapability(
  params: Record<string, unknown>,
  key: string,
  errorMessage: string,
): boolean | undefined {
  if (params[key] === undefined) return undefined;
  if (typeof params[key] !== 'boolean') throw invalidParamsError(errorMessage);
  return params[key];
}

function parseJsonRpcParams(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return {};
  return asRecord(value);
}

function isValidJsonRpcId(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number';
}

function hasJsonRpcResponsePayload(msg: JsonRpcMessage): boolean {
  return 'result' in msg || 'error' in msg;
}

function hasExactlyOneJsonRpcResponsePayload(msg: JsonRpcMessage): boolean {
  return ('result' in msg) !== ('error' in msg);
}

function isJsonRpcErrorPayload(value: unknown): boolean {
  const error = asRecord(value);
  return !!error && Number.isInteger(error.code) && typeof error.message === 'string';
}

function parsePromptContentBlocks(value: unknown): AcpContentBlock[] {
  if (!Array.isArray(value)) {
    throw invalidParamsError('Invalid or missing prompt');
  }

  return value.map((block, index) => {
    const record = asRecord(block);
    if (!record || typeof record.type !== 'string' || record.type.trim() === '') {
      throw invalidParamsError(`Invalid prompt content block at index ${index}`);
    }
    switch (record.type) {
      case 'text':
        if (typeof record.text !== 'string') {
          throw invalidParamsError(`Invalid prompt content block at index ${index}`);
        }
        break;
      // Baseline: every agent MUST accept resource links (Zed sends one per
      // @-mentioned file).
      case 'resource_link':
        if (typeof record.uri !== 'string' || record.uri === '' || typeof record.name !== 'string') {
          throw invalidParamsError(`Invalid resource_link content block at index ${index}`);
        }
        break;
      // Advertised via promptCapabilities.embeddedContext.
      case 'resource': {
        const resource = asRecord(record.resource);
        if (
          !resource || typeof resource.uri !== 'string' ||
          (typeof resource.text !== 'string' && typeof resource.blob !== 'string')
        ) {
          throw invalidParamsError(`Invalid resource content block at index ${index}`);
        }
        break;
      }
      default:
        // image / audio are not advertised in promptCapabilities.
        throw invalidParamsError(`Unsupported prompt content block type at index ${index}: ${record.type}`);
    }

    return record as AcpContentBlock;
  });
}

function invalidParamsError(message: string): Error & { code?: number } {
  const error = new Error(message) as Error & { code?: number };
  error.code = -32602;
  return error;
}

function buildSessionTitle(prompt: AcpContentBlock[]): string | undefined {
  const firstText = prompt
    .find((block) => block.type === 'text' && typeof block.text === 'string')
    ?.text
    ?.replace(/\s+/g, ' ')
    .trim();
  if (!firstText) return undefined;
  return firstText.length > 80 ? `${firstText.slice(0, 77)}...` : firstText;
}
