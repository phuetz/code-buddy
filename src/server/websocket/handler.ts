import type { BmpSession } from '../bmp/session.js';
import { peerCallContext } from '../../fleet/peer-call-context.js';
/**
 * WebSocket Handler
 *
 * Handles WebSocket connections for real-time streaming and bidirectional communication.
 */

import type { Server as HttpServer } from 'http';
import type { WebSocket, WebSocketServer, RawData } from 'ws';
import type { ServerConfig, WebSocketMessage, WebSocketResponse } from '../types.js';
import { validateApiKey } from '../auth/api-keys.js';
import { logger } from "../../utils/logger.js";
import { NAME_LOCAL_PAGE_HINT, isOriginAllowed, isOwnLocalPage, namedLocalOrigins, originEntries } from '../origin-check.js';
import { verifyToken } from '../auth/jwt.js';
import { APPROVAL_SCOPE, hasApprovalAuthority } from '../auth/approval-scope.js';
import { getDeviceAuthStore } from '../auth/device-store.js';
import { withDeviceSessionIdentity } from '../auth/device-session-context.js';
import { getPermissionModeManager } from '../../security/permission-modes.js';
import { ConfirmationService } from '../../utils/confirmation-service.js';
import { isDirectLoopbackRequest } from '../middleware/auth.js';
import { authenticateDevice, getGatewayPairingStore, isDevicePairingRequired } from '../../gateway/device-pairing.js';
import { gatewayServerVersion, GATEWAY_PROTOCOL_VERSION } from '../../gateway/protocol.js';
import { TIMEOUT_CONFIG, SERVER_CONFIG } from '../../config/constants.js';
import { peekUserFacingFailoverNotice } from '../../providers/provider-failover-user-notice.js';
import { applyChatReplyContext, readClientMsgId } from '../mobile/chat-extras.js';
import { formatLocationContext, getSharedLocationStore } from '../../location/shared-location-store.js';
import {
  assertVoiceNoteDuration,
  assertVoiceNoteDurationSync,
  isAudioMime,
  sniffAudioMime,
  synthesizeMobileVoiceReply,
  transcribeVoiceAttachment,
  WS_MAX_VOICE_BYTES,
} from '../mobile/voice-note.js';

function parsePositiveMsEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveWsHeartbeatIntervalMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return parsePositiveMsEnv(env.CODEBUDDY_WS_HEARTBEAT_INTERVAL_MS, TIMEOUT_CONFIG.WS_HEARTBEAT_INTERVAL);
}

export function resolveWsIdleTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return parsePositiveMsEnv(env.CODEBUDDY_WS_IDLE_TIMEOUT_MS, TIMEOUT_CONFIG.WS_IDLE_TIMEOUT);
}

/** True when the heartbeat sweeper should kill this socket as idle. */
/** Lane timeout for peer:* RPCs. Longer than the 120s channel default so a local LLM can finish. */
export const PEER_REQUEST_LANE_TIMEOUT_MS = 15 * 60 * 1000;

export function shouldTerminateIdleWs(
  state: {
    lastActivity: number;
    peerHandlersActive: number;
    streaming: boolean;
    activeTurn?: unknown;
  },
  now: number,
  idleTimeoutMs: number,
): boolean {
  if (state.peerHandlersActive > 0 || state.streaming || state.activeTurn) {
    return false;
  }
  return now - state.lastActivity > idleTimeoutMs;
}
import {
  createServerAgent,
  executeServerTool,
  streamAgentDeltas,
  type ServerAgent,
} from '../agent-adapter.js';
import { configuredOwner, isHostOwner } from '../middleware/resource-access.js';
import { mayReceiveBroadcast, mayUseMessage, OWNER_ONLY } from '../middleware/owner-gate.js';
import { isMobilePwaEnabled } from '../mobile/index.js';
import { connections, getConnectionStats } from './connection-stats.js';
import type { Session } from '../../persistence/session-store.js';
import {
  enqueueSessionTurn,
  loadAccessibleResumeSession,
  persistResumeTurnUnlocked,
  seedHistoryForAgent,
} from '../mobile/resume-sessions.js';
import {
  attachSharedParticipant,
  bindSharedSessionBroadcaster,
  broadcastSharedPresence,
  detachSharedParticipant,
  listSharedParticipants,
  normalizeSharedSurface,
  resetSharedPresenceForTests,
  type SharedSurface,
} from '../sessions/shared-presence.js';
import { sniffImageMime } from '../../companion/companion-photo.js';
import { unwireMobileConfirmationBridge, wireMobileConfirmationBridge } from './confirmation-bridge.js';
import { getAvatarRendererRegistry } from '../../avatar/avatar-renderer-registry.js';
import type { CompanionHistoryTurn } from '../../companion/companion-turn.js';
import type { CompanionIdentity } from '../../companion/companion-identity.js';
import {
  appendCompanionHistory,
  loadMobileCompanionHistory,
  saveMobileCompanionHistory,
} from '../../companion/mobile-history.js';
export { getConnectionStats };
// Lazy import to avoid circular dependency through channels/index.ts
let _enqueueMessage: typeof import('../../channels/index.js').enqueueMessage;
async function getEnqueueMessage() {
  if (!_enqueueMessage) {
    const mod = await import('../../channels/index.js');
    _enqueueMessage = mod.enqueueMessage;
  }
  return _enqueueMessage;
}

// Rate limit configuration
const RATE_LIMITS = {
  authAttemptsMax: 5,       // Max auth attempts per window
  authWindowMs: 60000,      // 1 minute window for auth
  pingsPerMinute: 60,
  messagesPerMinute: 60,    // Max messages per minute
  toolExecutionsPerMinute: 20, // Max tool executions per minute
  peerRequestsPerMinute: 30, // LLM-capable peer RPC calls per minute
};

// Connection state
export interface ConnectionState {
  id: string;
  authenticated: boolean;
  /** Who authenticated, with the kind of identity: a user, a key and a device may bear the same name. */
  principal?: string;
  /** Server without authentication, reached directly from its own machine: the owner's. */
  localOwner?: boolean;
  bmpSession?: BmpSession;
  userId?: string;
  keyId?: string;
  /** User that the API key of this connection was made for. */
  keyUserId?: string;
  /** Paired device id when authenticated via the device-pairing flow. */
  deviceId?: string;
  /** Signed Android identity, available to companion extensions. */
  profile?: 'agent' | 'companion';
  identity?: 'owner';
  amr?: readonly string[];
  deviceAuthExpiresAt?: number;
  /** Expiry (ms) of the JWT that authenticated this socket, device or not. */
  jwtExpiresAt?: number;
  /** Server configuration secret, used only for the new device token path. */
  deviceJwtSecret?: string;
  /**
   * JWT secret frozen when the WebSocket server was set up. Never re-read from
   * `process.env` per authentication (audit 2026-10-21, finding 2): any later
   * writer of `process.env.JWT_SECRET` would otherwise choose who is admin.
   */
  jwtSecret?: string;
  scopes: string[];
  /** No-auth network clients remain transport-visible but cannot run agent chat. */
  anonymousRemote?: boolean;
  /** Client declared itself as a human approval surface (PWA / status). */
  approvalCapable?: boolean;
  lastActivity: number;
  agent?: ServerAgent;
  agentInitializing?: Promise<void>;
  /** The in-flight chat turn, including non-streaming requests. */
  activeTurn?: ConnectionTurn;
  streaming: boolean;
  // Rate limiting
  pingCount: number;
  pingWindowStart: number;
  authAttempts: number;
  authWindowStart: number;
  messageCount: number;
  messageWindowStart: number;
  toolCount: number;
  toolWindowStart: number;
  peerRequestCount: number;
  peerWindowStart: number;
  peerHandlersActive: number;
  peerHandlerQueue: PeerHandlerTask[];
  // Phase (d).7 — count of broadcast() calls skipped for this client
  // because its ws.bufferedAmount exceeded SERVER_CONFIG.WS_BROADCAST_BUFFER_LIMIT.
  // Reset only on disconnect; surfaced via getConnectionStats().totalBroadcastsDropped.
  droppedBroadcasts: number;
  /** Transport facts captured from the server-side upgrade request. */
  loopback?: boolean;
  secure?: boolean;
  /**
   * Bounded companion conversation for this connection (`assistant:'companion'`).
   * Text only — a served selfie leaves a `kind:'selfie'` marker, never its bytes.
   */
  companionHistory?: CompanionHistoryTurn[];
  /** Shared SessionStore thread this socket is attached to. */
  boundSessionId?: string;
  clientSurface?: SharedSurface;
  /** Seeded resume id so history is hydrated when the bind changes. */
  resumeSessionId?: string;
  /** Last persisted messageSeq applied to this socket's agent. */
  resumeHistorySeq?: number;
  /** Opaque extension lifecycle hooks. Never exposed with the socket itself. */
  extensionCloseHandlers?: Set<() => void>;
  extensionsCleaned?: boolean;
}

interface ConnectionTurn {
  cancelled: boolean;
  abortDelivered: boolean;
}

interface PeerHandlerTask {
  run: () => Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

const MAX_PARALLEL_PEER_HANDLERS = 3;
const MAX_PENDING_PEER_HANDLERS = 200;

// Active connections live in connection-stats.ts (imported above) so mobile
// status can read counters without importing this module.

// Epoch ms when the WS server last started (for gateway uptime in `status`).
let serverStartedAt = 0;

// Message handlers - payload typed as unknown for flexibility
type MessageHandler = (
  ws: WebSocket,
  state: ConnectionState,
  payload: unknown,
  envelope: WebSocketExtensionEnvelope,
) => Promise<void>;

const messageHandlers = new Map<string, MessageHandler>();
const laneBypassMessageTypes = new Set<string>(['stop']);

export interface WebSocketExtensionEnvelope {
  readonly id?: string;
  readonly requestId?: string;
}

export interface WebSocketExtensionPrincipal {
  /** Server-derived principal id; request payloads cannot override it. */
  readonly id: string;
  readonly source: string;
  readonly profile?: 'agent' | 'companion';
  readonly identity?: 'owner';
  readonly amr?: readonly string[];
  readonly scopes: readonly string[];
  readonly loopback: boolean;
  readonly secure: boolean;
  /** True for `--no-auth` clients that are not direct loopback. */
  readonly anonymousRemote: boolean;
}

export interface WebSocketExtensionContext {
  readonly connectionId: string;
  readonly principal: WebSocketExtensionPrincipal;
  /** Sends only while the connection remains open. */
  send(message: WebSocketResponse): boolean;
  /** Transport-level backpressure signal without exposing the WebSocket. */
  isBackpressured(maxBufferedBytes: number): boolean;
  /** Registers connection cleanup and returns a local deregistration function. */
  onClose(listener: () => void): () => void;
}

export interface WebSocketExtensionRegistration {
  readonly type: string;
  readonly bypassLane?: boolean;
  handle(
    context: WebSocketExtensionContext,
    payload: unknown,
    envelope: WebSocketExtensionEnvelope,
  ): Promise<void> | void;
}

function extensionPrincipal(state: ConnectionState): WebSocketExtensionPrincipal {
  let id = `connection:${state.id}`;
  let source = 'websocket:connection';
  if (state.userId) {
    id = `user:${state.userId}`;
    source = 'websocket:user';
  } else if (state.keyId) {
    id = `key:${state.keyId}`;
    source = 'websocket:api-key';
  } else if (state.deviceId) {
    id = `device:${state.deviceId}`;
    source = 'websocket:device';
  }
  return Object.freeze({
    id,
    source,
    ...sessionIdentityClaims(state),
    scopes: Object.freeze(state.authenticated ? [...state.scopes] : []),
    loopback: state.loopback === true,
    secure: state.secure === true,
    anonymousRemote: state.anonymousRemote === true,
  });
}

function createExtensionContext(
  ws: WebSocket,
  state: ConnectionState,
): WebSocketExtensionContext {
  return Object.freeze({
    connectionId: state.id,
    principal: extensionPrincipal(state),
    send(message: WebSocketResponse): boolean {
      if (ws.readyState !== 1 || !deviceSessionIsActive(state)) return false;
      ws.send(JSON.stringify(message));
      return true;
    },
    isBackpressured(maxBufferedBytes: number): boolean {
      if (ws.readyState !== 1) return true;
      return ws.bufferedAmount >= Math.max(0, maxBufferedBytes);
    },
    onClose(listener: () => void): () => void {
      if (state.extensionsCleaned) {
        listener();
        return () => undefined;
      }
      const listeners = state.extensionCloseHandlers ?? new Set<() => void>();
      state.extensionCloseHandlers = listeners;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
}

function cleanupWebSocketExtensions(state: ConnectionState): void {
  state.bmpSession?.close();
  state.bmpSession = undefined;
  if (state.extensionsCleaned) return;
  state.extensionsCleaned = true;
  const listeners = state.extensionCloseHandlers;
  state.extensionCloseHandlers = undefined;
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      logger.warn('[ws] extension close hook failed', {
        connectionId: state.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  listeners.clear();
}

/** `next` is the new principal (`kind:id`): the same person renewing a token keeps the conversation. */
function resetWebSocketExtensionsForIdentityChange(state: ConnectionState, next: string, deviceIdentity = false): void {
  const samePerson = state.authenticated && state.principal === next;
  state.principal = next;
  state.localOwner = false;
  if (!samePerson) releaseConnectionSharedSession(state);
  if (!samePerson || deviceIdentity || state.profile !== undefined) {
    state.agent?.dispose?.();
    state.agent = undefined;
    state.agentInitializing = undefined;
  }
  state.keyUserId = undefined;
  state.profile = undefined;
  state.identity = undefined;
  state.amr = undefined;
  state.deviceAuthExpiresAt = undefined;
  state.jwtExpiresAt = undefined;
  state.approvalCapable = false;
  cleanupWebSocketExtensions(state);
  state.extensionsCleaned = false;
  // A new principal on the same socket must never inherit the previous one's
  // companion conversation.
  state.companionHistory = undefined;
}

/** Conditional spreads preserve the exact legacy principal and auth payload. */
function sessionIdentityClaims(state: ConnectionState) {
  return {
    ...(state.profile ? { profile: state.profile } : {}),
    ...(state.identity ? { identity: state.identity } : {}),
    ...(state.amr ? { amr: state.amr } : {}),
  };
}

/** Who is speaking, for the owner check. Without authentication, nobody, except on the machine itself. */
function principalOf(state: ConnectionState): Parameters<typeof isHostOwner>[0] {
  if (!state.authenticated || state.anonymousRemote) return {};
  return {
    userId: state.userId ?? state.keyUserId,
    scopes: state.scopes,
    identity: state.localOwner ? 'owner' : state.identity,
  };
}

/** The agent of this connection, created once. */
async function connectionAgent(state: ConnectionState): Promise<ServerAgent> {
  if (!state.agent) {
    state.agentInitializing ??= (async () => {
      try {
        state.agent = await createServerAgent();
        state.agent.setRecoverySessionId?.(state.id);
      } catch (err) {
        state.agentInitializing = undefined;
        throw err;
      }
    })();
    await state.agentInitializing;
  }
  if (!state.agent) throw new Error('Agent initialization failed');
  return state.agent;
}

/** The confirmations are about the owner's agent: they alone see and answer them. */
function mayAnswerConfirmations(state: ConnectionState): boolean {
  return hasApprovalAuthority({ scopes: state.scopes, profile: state.profile, identity: state.identity })
    && isHostOwner(principalOf(state));
}

function deviceSessionIsActive(state: ConnectionState): boolean {
  // Any JWT stops granting access at its expiry, not only device tokens: the
  // socket otherwise kept chat, tools and approvals while it stayed open.
  if (state.jwtExpiresAt !== undefined && state.jwtExpiresAt <= Date.now()) return false;
  return state.deviceAuthExpiresAt === undefined || (
    state.deviceAuthExpiresAt > Date.now() && !!state.deviceId && getDeviceAuthStore().isActive(state.deviceId)
  );
}

/** An expired or revoked credential gives up what the socket still holds. */
function endExpiredSession(state: ConnectionState): void {
  state.authenticated = false;
  state.approvalCapable = false;
  abortActiveTurn(state);
  cleanupWebSocketExtensions(state);
  releaseConnectionSharedSession(state);
}

/** Dispose the agent of a socket that is gone, including one still being created. */
function releaseConnectionAgent(state: ConnectionState): void {
  void Promise.resolve(state.agentInitializing)
    .catch(() => undefined)
    .then(() => {
      state.agent?.dispose?.();
      state.agent = undefined;
      state.agentInitializing = undefined;
    })
    .catch((error: unknown) => logger.debug('[ws] agent disposal failed', { error: String(error) }));
}

/**
 * Add a message type without leaking the underlying socket or ConnectionState.
 * The returned function removes exactly this registration and is idempotent.
 */
export function registerWebSocketExtension(
  registration: WebSocketExtensionRegistration,
): () => void {
  if (!/^[a-z][a-z0-9_.:-]{0,127}$/.test(registration.type)) {
    throw new Error(`Invalid WebSocket extension type: ${registration.type}`);
  }
  if (messageHandlers.has(registration.type)) {
    throw new Error(`WebSocket message type already registered: ${registration.type}`);
  }
  const handler: MessageHandler = async (ws, state, payload, envelope) => {
    await registration.handle(createExtensionContext(ws, state), payload, envelope);
  };
  messageHandlers.set(registration.type, handler);
  if (registration.bypassLane) laneBypassMessageTypes.add(registration.type);

  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    if (messageHandlers.get(registration.type) === handler) {
      messageHandlers.delete(registration.type);
    }
    if (registration.bypassLane) laneBypassMessageTypes.delete(registration.type);
  };
}

/** Every type of message that `/ws` answers now. */
export function registeredMessageTypes(): string[] {
  return [...messageHandlers.keys()];
}

/**
 * Cancel the current turn without throwing from a socket lifecycle callback.
 * The per-turn flag is authoritative for suppressing any late provider delta
 * or terminal response after the abort signal has been delivered.
 */
function abortActiveTurn(state: ConnectionState): boolean {
  const turn = state.activeTurn;
  if (!turn || turn.cancelled) return false;

  turn.cancelled = true;
  state.streaming = false;
  if (state.agent) {
    turn.abortDelivered = true;
    try {
      state.agent.abortCurrentOperation();
    } catch (error) {
      logger.debug('[ws] agent abort failed', {
        connectionId: state.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return true;
}

// Payload interfaces for type-safe access
interface AuthPayload {
  token?: string;
  apiKey?: string;
  /** Device identity for the opt-in pairing flow (CODEBUDDY_GATEWAY_REQUIRE_PAIRING). */
  deviceId?: string;
  deviceToken?: string;
  displayName?: string;
  clientId?: string;
  requestedScopes?: string[];
  /** PWA / interactive UI: this socket can answer confirmation_required. */
  approvalCapable?: boolean;
}
interface ChatPayload {
  message?: string;
  model?: string;
  stream?: boolean;
  sessionId?: string;
  /** `agent` (default), `companion` (Lisa), or a fleet peer id. */
  assistant?: string;
  peerId?: string;
  /** Photos the phone attached to this message (companion assistant only). */
  attachments?: Array<{ mimeType?: unknown; data?: unknown }>;
  /** Optional quote of another bubble. Absent on older clients. */
  replyTo?: unknown;
  /** Client-generated id so delivery/read acks can target the right bubble. */
  clientMsgId?: unknown;
  /** When true, Lisa's reply is also synthesized and pushed as an `audio` frame. */
  voiceReply?: unknown;
  /** Client-declared duration of an attached voice note (milliseconds). */
  durationMs?: unknown;
  /** Client surface when attaching to a shared session (`cli` / `cowork` / `mobile`). */
  surface?: unknown;
}

/** Most photos accepted on one mobile message. */
export const WS_MAX_CHAT_ATTACHMENTS = 4;
/** Per-photo base64 ceiling. The PWA resizes to ~200 KB before sending. */
export const WS_MAX_ATTACHMENT_BYTES = 600 * 1024;

export interface ValidatedChatAttachment {
  mimeType: string;
  data: string;
}

/**
 * Validate the attachments of a `chat` frame. The payload is remote input:
 * the count, each size and the actual image type are checked here, and the
 * type comes from the DECODED BYTES — a declared `mimeType` is never proof.
 */
function readDeclaredDurationMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
}

export function validateChatAttachments(
  raw: unknown,
  opts: { declaredDurationMs?: number } = {},
): { ok: true; attachments: ValidatedChatAttachment[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, attachments: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'Attachments must be an array' };
  if (raw.length > WS_MAX_CHAT_ATTACHMENTS) {
    return { ok: false, error: `At most ${WS_MAX_CHAT_ATTACHMENTS} photos per message` };
  }
  const attachments: ValidatedChatAttachment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: 'Each attachment must be an object' };
    }
    const data = (entry as { data?: unknown }).data;
    if (typeof data !== 'string' || data.trim().length === 0) {
      return { ok: false, error: 'Attachment data must be a base64 string' };
    }
    const payload = data.startsWith('data:') ? data.slice(data.indexOf(',') + 1) : data;
    if (!/^[A-Za-z0-9+/\r\n]*={0,2}$/.test(payload)) {
      return { ok: false, error: 'Attachment data must be base64' };
    }
    const bytes = Buffer.from(payload, 'base64');
    if (bytes.length === 0) return { ok: false, error: 'Attachment is empty' };
    const image = sniffImageMime(bytes);
    if (image) {
      if (bytes.length > WS_MAX_ATTACHMENT_BYTES) {
        return {
          ok: false,
          error: `Each photo must be at most ${Math.floor(WS_MAX_ATTACHMENT_BYTES / 1024)} KB`,
        };
      }
      attachments.push({ mimeType: image, data: payload });
      continue;
    }
    const audio = sniffAudioMime(bytes);
    if (audio) {
      if (bytes.length > WS_MAX_VOICE_BYTES) {
        return { ok: false, error: 'Each voice note must be at most 2 MB' };
      }
      const declared = readDeclaredDurationMs(
        (entry as { durationMs?: unknown }).durationMs ?? opts.declaredDurationMs,
      );
      const duration = assertVoiceNoteDurationSync(bytes, declared);
      if (!duration.ok) return duration;
      attachments.push({ mimeType: audio, data: payload });
      continue;
    }
    return { ok: false, error: 'Attachment is not an image' };
  }
  return { ok: true, attachments };
}
interface ToolPayload { name?: string; parameters?: Record<string, unknown> }

/**
 * Generate connection ID
 */
function generateConnectionId(): string {
  return `ws_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

export interface ConnectedGreetingOptions {
  connectionId: string;
  authRequired: boolean;
  pairingRequired: boolean;
  serverVersion: string;
  protocolVersion: number;
  /** Supported message types, advertised for client capability discovery. */
  methods: string[];
}

/** Methods advertised on `connected` while authentication is still required. */
export const WS_METHODS_BEFORE_AUTH = ['authenticate', 'ping'] as const;

/**
 * Build the `connected` greeting. Enriches the bare handshake with server
 * identity + advertised capabilities (OpenClaw `hello-ok` `server.version` /
 * `features.methods`; Hermes capability discovery), additively over the existing
 * `connectionId` / `authRequired` fields. Pure so the shape can be unit-tested.
 * When auth is required, the method list stays limited to {@link WS_METHODS_BEFORE_AUTH}.
 */
export function buildConnectedGreeting(opts: ConnectedGreetingOptions): WebSocketResponse {
  const beforeAuth = new Set<string>(WS_METHODS_BEFORE_AUTH);
  const advertised = opts.authRequired
    ? opts.methods.filter((method) => beforeAuth.has(method))
    : opts.methods;
  return {
    type: 'connected',
    payload: {
      connectionId: opts.connectionId,
      authRequired: opts.authRequired,
      pairingRequired: opts.pairingRequired,
      protocolVersion: opts.protocolVersion,
      server: { version: opts.serverVersion },
      capabilities: { methods: [...new Set(advertised)].sort() },
    },
    timestamp: new Date().toISOString(),
  };
}

export interface GatewayStatusInput {
  connection: {
    connectionId: string;
    authenticated: boolean;
    userId?: string;
    keyId?: string;
    deviceId?: string;
    scopes: string[];
    streaming: boolean;
    lastActivity: number;
  };
  server: {
    version: string;
    protocolVersion: number;
    uptimeMs: number;
    pairingRequired: boolean;
  };
  /** Of the whole server: for its owner. */
  connections?: { total: number; authenticated: number; streaming: number };
}

/**
 * Build the `status` reply. Keeps the existing per-connection fields and adds a
 * gateway-wide `server` snapshot (version, protocol, uptime, live connection
 * counts) — the observability OpenClaw exposes via `gateway call status`. Pure
 * so the shape can be unit-tested.
 */
export function buildGatewayStatus(input: GatewayStatusInput): WebSocketResponse {
  const c = input.connection;
  const notice = input.connections ? peekUserFacingFailoverNotice() : undefined;
  return {
    type: 'status',
    payload: {
      connectionId: c.connectionId,
      authenticated: c.authenticated,
      ...(c.userId ? { userId: c.userId } : {}),
      ...(c.keyId ? { keyId: c.keyId } : {}),
      ...(c.deviceId ? { deviceId: c.deviceId } : {}),
      scopes: c.scopes,
      streaming: c.streaming,
      connectedAt: new Date(c.lastActivity).toISOString(),
      server: {
        version: input.server.version,
        protocolVersion: input.server.protocolVersion,
        uptimeMs: input.server.uptimeMs,
        pairingRequired: input.server.pairingRequired,
        ...(input.connections ? { connections: input.connections } : {}),
      },
      ...(notice
        ? { failoverNotice: notice.text, failoverNoticeKind: notice.kind }
        : {}),
    },
    timestamp: new Date().toISOString(),
  };
}

/**
 * Send a message to a WebSocket client
 */
function send(ws: WebSocket, message: WebSocketResponse): void {
  if (ws.readyState === 1) { // OPEN
    ws.send(JSON.stringify(message));
  }
}

function sendChatAck(
  ws: WebSocket,
  ack: 'received' | 'read',
  clientMsgId?: string,
): void {
  send(ws, {
    type: 'ack',
    payload: { ack, ...(clientMsgId ? { clientMsgId } : {}) },
    timestamp: new Date().toISOString(),
  });
}

/**
 * Check and increment rate limit counter. Returns true if within limit.
 */
function checkRateLimit(
  state: ConnectionState,
  counter: 'pingCount' | 'authAttempts' | 'messageCount' | 'toolCount' | 'peerRequestCount',
  windowField: 'pingWindowStart' | 'authWindowStart' | 'messageWindowStart' | 'toolWindowStart' | 'peerWindowStart',
  maxCount: number,
  windowMs: number
): boolean {
  const now = Date.now();
  if (now - state[windowField] > windowMs) {
    state[counter] = 0;
    state[windowField] = now;
  }
  state[counter]++;
  return state[counter] <= maxCount;
}

/**
 * Send error to client
 */
function sendError(ws: WebSocket, code: string, message: string, id?: string): void {
  send(ws, {
    type: 'error',
    id,
    error: { code, message },
    timestamp: new Date().toISOString(),
  });
}

function bindConnectionToSharedSession(
  state: ConnectionState,
  sessionId: string,
  userId: string,
  surface: unknown,
): void {
  const previous = state.boundSessionId;
  state.boundSessionId = sessionId;
  state.clientSurface = normalizeSharedSurface(surface);
  attachSharedParticipant({
    connectionId: state.id,
    userId,
    sessionId,
    surface,
  });
  if (previous && previous !== sessionId) {
    state.resumeSessionId = undefined;
    state.resumeHistorySeq = undefined;
    broadcastSharedPresence(previous);
  }
  broadcastSharedPresence(sessionId);
}

function releaseConnectionSharedSession(state: ConnectionState): void {
  const sessionId = state.boundSessionId;
  detachSharedParticipant(state.id);
  state.boundSessionId = undefined;
  state.resumeSessionId = undefined;
  state.resumeHistorySeq = undefined;
  if (sessionId) broadcastSharedPresence(sessionId);
}

function resumePersistedSeq(session: Session): number {
  const raw = session.metadata?.messageSeq;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return session.messages.length;
}

function hydrateAgentFromSharedSession(agent: ServerAgent, persisted: Session): void {
  if (typeof agent.addToHistory !== 'function') return;
  if (
    typeof agent.exportConversationState === 'function'
    && typeof agent.importConversationState === 'function'
  ) {
    const snapshot = agent.exportConversationState();
    snapshot.messages = [];
    snapshot.chatHistory = [];
    agent.importConversationState(snapshot);
  }
  for (const row of seedHistoryForAgent(persisted)) {
    agent.addToHistory(row);
  }
}

function startPeerHandler(state: ConnectionState, task: PeerHandlerTask): void {
  state.peerHandlersActive += 1;
  void task.run()
    .then(task.resolve, task.reject)
    .finally(() => {
      state.peerHandlersActive = Math.max(0, state.peerHandlersActive - 1);
      const next = state.peerHandlerQueue.shift();
      if (next) startPeerHandler(state, next);
    });
}

/**
 * Bound peer RPC concurrency independently from serial chat/tool messages.
 * The shared LaneQueue only admits parallel work that was pending in the same
 * batch, so requests arriving while a long handler is running also need this
 * small per-connection scheduler to preserve true RPC multiplexing.
 */
function enqueuePeerHandler(
  state: ConnectionState,
  run: () => Promise<void>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const task: PeerHandlerTask = { run, resolve, reject };
    if (state.peerHandlersActive < MAX_PARALLEL_PEER_HANDLERS) {
      startPeerHandler(state, task);
      return;
    }
    if (state.peerHandlerQueue.length >= MAX_PENDING_PEER_HANDLERS) {
      reject(new Error('Peer request queue has too many pending tasks'));
      return;
    }
    state.peerHandlerQueue.push(task);
  });
}

function rejectQueuedPeerHandlers(state: ConnectionState, reason: string): void {
  const error = new Error(reason);
  for (const task of state.peerHandlerQueue.splice(0)) {
    task.reject(error);
  }
}

/**
 * Handle authentication message
 */
messageHandlers.set('authenticate', async (ws, state, payload) => {
  if (!checkRateLimit(state, 'authAttempts', 'authWindowStart', RATE_LIMITS.authAttemptsMax, RATE_LIMITS.authWindowMs)) {
    sendError(ws, 'RATE_LIMITED', 'Too many authentication attempts. Please wait before retrying.');
    return;
  }

  const { token, apiKey, approvalCapable } = payload as AuthPayload;

  if (apiKey) {
    const key = validateApiKey(apiKey);
    if (key) {
      resetWebSocketExtensionsForIdentityChange(state, `key:${key.id}`);
      state.authenticated = true;
      state.keyId = key.id;
      state.keyUserId = key.userId;
      state.userId = undefined;
      state.deviceId = undefined;
      state.scopes = key.scopes;
      state.anonymousRemote = false;
      if (approvalCapable === true && mayAnswerConfirmations(state)) {
        state.approvalCapable = true;
      }
      send(ws, {
        type: 'authenticated',
        payload: { keyId: key.id, scopes: key.scopes },
        timestamp: new Date().toISOString(),
      });
      return;
    }
  }

  if (token && process.env.CODEBUDDY_BMP === 'true') {
    const { authenticateBmpToken } = await import('../bmp/auth.js');
    const identity = authenticateBmpToken(token);
    if (identity) {
      resetWebSocketExtensionsForIdentityChange(state, `bmp:${identity.aud}`);
      state.agent?.dispose?.();
      state.agent = undefined;
      state.agentInitializing = undefined;
      const { BmpSession } = await import('../bmp/session.js');
      state.bmpSession = new BmpSession(identity, (frame) => {
        send(ws, { ...frame, timestamp: new Date().toISOString() });
      });
      state.authenticated = true;
      state.scopes = [];
      state.userId = undefined;
      state.keyId = undefined;
      state.deviceId = undefined;
      state.jwtExpiresAt = undefined; // BMP owns expiry/revocation and its protocol error.
      state.anonymousRemote = false;
      send(ws, {
        type: 'authenticated',
        payload: { appId: identity.aud },
        timestamp: new Date().toISOString(),
      });
      return;
    }
  }

  if (token) {
    // JWT secret frozen at setup - if empty, authentication fails (secure by default)
    const jwtSecret = state.jwtSecret;
    const configuredToken = state.deviceJwtSecret ? verifyToken(token, state.deviceJwtSecret) : null;
    const deviceToken = Array.isArray(configuredToken?.amr) && configuredToken.amr.includes('device') ? configuredToken : null;
    if (!jwtSecret && !deviceToken) {
      sendError(ws, 'CONFIG_ERROR', 'Server JWT configuration missing');
      return;
    }
    const decoded = deviceToken ?? verifyToken(token, jwtSecret!);
    if (decoded) {
      const isDevice = Array.isArray(decoded.amr) && decoded.amr.includes('device');
      if (isDevice && (!Number.isFinite(decoded.exp) || decoded.exp * 1000 <= Date.now() || !getDeviceAuthStore().isActive(decoded.sub))) {
        sendError(ws, 'AUTH_FAILED', 'Invalid credentials');
        return;
      }
      const subject = decoded.userId ?? decoded.sub;
      resetWebSocketExtensionsForIdentityChange(state,
        `${isDevice ? 'device' : decoded.type === 'api_key' ? 'key' : 'user'}:${subject}`, decoded.profile !== undefined);
      state.authenticated = true;
      state.userId = subject;
      state.keyId = undefined;
      state.deviceId = isDevice ? decoded.sub : undefined;
      state.deviceAuthExpiresAt = isDevice ? decoded.exp * 1000 : undefined;
      state.jwtExpiresAt = Number.isFinite(decoded.exp) ? decoded.exp * 1000 : undefined;
      state.profile = decoded.profile === 'agent' || decoded.profile === 'companion' ? decoded.profile : undefined;
      state.identity = decoded.identity === 'owner' ? 'owner' : undefined;
      state.amr = Array.isArray(decoded.amr) ? Object.freeze(decoded.amr.filter((method): method is string => typeof method === 'string')) : undefined;
      state.scopes = decoded.scopes || ['chat'];
      state.anonymousRemote = false;
      if (approvalCapable === true && mayAnswerConfirmations(state)) {
        state.approvalCapable = true;
      }
      if (state.profile === 'agent') {
        // Native Android is an approval surface even when the PWA is disabled.
        state.approvalCapable = true;
        wireMobileConfirmationBridge({ broadcast, collectApprovalSurfaceIds, registerExtension: registerWebSocketExtension });
      }
      send(ws, {
        type: 'authenticated',
        payload: { userId: state.userId, scopes: state.scopes, ...sessionIdentityClaims(state),
          ...(process.env.CODEBUDDY_ALEXA_QUESTIONS === 'true' ? { sharedQuestions: true } : {}) },
        timestamp: new Date().toISOString(),
      });
      return;
    }
  }

  // Opt-in device-pairing flow (default off; leaves the api-key/JWT paths above
  // untouched). A paired device may authenticate with its scoped token; an
  // unknown device is queued for operator approval (`buddy gateway devices`).
  const auth = payload as AuthPayload;
  const deviceOutcome = authenticateDevice(getGatewayPairingStore(), {
    ...(auth.deviceId ? { deviceId: auth.deviceId } : {}),
    ...(auth.deviceToken ? { deviceToken: auth.deviceToken } : {}),
    ...(auth.displayName ? { displayName: auth.displayName } : {}),
    ...(auth.clientId ? { clientId: auth.clientId } : {}),
    ...(auth.requestedScopes ? { requestedScopes: auth.requestedScopes } : {}),
  });
  if (deviceOutcome.outcome === 'authenticated') {
    resetWebSocketExtensionsForIdentityChange(state, `paired:${deviceOutcome.deviceId}`);
    state.authenticated = true;
    state.deviceId = deviceOutcome.deviceId;
    state.userId = undefined;
    state.keyId = undefined;
    state.scopes = deviceOutcome.scopes ?? [];
    state.anonymousRemote = false;
    if (approvalCapable === true && mayAnswerConfirmations(state)) {
      state.approvalCapable = true;
    }
    send(ws, {
      type: 'authenticated',
      payload: { deviceId: deviceOutcome.deviceId, scopes: state.scopes, paired: true },
      timestamp: new Date().toISOString(),
    });
    return;
  }
  if (deviceOutcome.outcome === 'pending') {
    sendError(ws, 'PAIRING_PENDING', deviceOutcome.message ?? 'Device pairing required');
    return;
  }
  if (deviceOutcome.outcome === 'rejected') {
    sendError(ws, 'DEVICE_TOKEN_INVALID', deviceOutcome.message ?? 'Invalid device token');
    return;
  }

  sendError(ws, 'AUTH_FAILED', 'Invalid credentials');
});

/**
 * Lisa's reply for the mobile PWA (`assistant: 'companion'`).
 *
 * Delegates to `runCompanionTurn` — the SINGLE companion path, shared with the
 * channels surface: cached selfie first, then the companion profile (persona
 * spoken prompt + relational context + history) through the provider the
 * server is configured for. It no longer calls `defaultReply`, which is the
 * VOICE loop (fastest-model routing, empty history) and stays untouched.
 */
export async function produceCompanionReply(
  message: string,
  options: {
    history?: CompanionHistoryTurn[];
    /** Photos the phone attached — already validated by `validateChatAttachments`. */
    attachments?: ValidatedChatAttachment[];
    userId?: string;
    /** Already known, for a speaker without a user id. */
    identity?: CompanionIdentity;
    /** The speaker is not the owner: see RunCompanionTurnOptions. */
    withoutOwnerData?: boolean;
    /** Per-turn `<location_context>`; system prompt only, never remembered. */
    locationContext?: string;
  } = {},
): Promise<
  string | { text: string; image?: { mimeType: string; data: string }; kind?: 'selfie' | 'text'; imagePath?: string; historySuffix?: string }
> {
  const { runCompanionTurn } = await import('../../companion/companion-turn.js');
  const result = await runCompanionTurn(message, {
    surface: 'mobile',
    confirmationService: ConfirmationService.getInstance(),
    includeImageBytes: true,
    ...(options.userId ? { userId: options.userId } : {}),
    ...(options.identity ? { identity: options.identity } : {}),
    ...(options.withoutOwnerData ? { withoutOwnerData: true } : {}),
    ...(options.history ? { history: options.history } : {}),
    ...(options.attachments?.length ? { attachments: options.attachments } : {}),
    ...(options.locationContext ? { turnContext: options.locationContext } : {}),
  });
  if (result.image || result.kind === 'selfie' || result.imagePath) {
    return {
      text: result.text,
      ...(result.image ? { image: result.image } : {}),
      kind: result.kind,
      ...(result.imagePath ? { imagePath: result.imagePath } : {}),
      ...(result.historySuffix ? { historySuffix: result.historySuffix } : {}),
    };
  }
  return result.historySuffix
    ? { text: result.text, kind: 'text', historySuffix: result.historySuffix }
    : result.text;
}

/** Persistence identity for this connection, or undefined (memory-only). */
function companionHistoryIdentity(state: ConnectionState): string | undefined {
  // A paired device chooses its name: it must not open the conversation of the user who bears it.
  if (!state.userId && state.deviceId && configuredOwner()) return `paired:${state.deviceId}`;
  return state.userId ?? state.deviceId ?? state.keyId;
}

/** Who the companion is speaking to. The owner is the same person with a token, a key or on the machine itself. */
function companionSpeaker(state: ConnectionState): { userId?: string; identity?: CompanionIdentity } {
  const owner = configuredOwner();
  if (owner && (state.localOwner || state.identity === 'owner' || state.keyUserId === owner)) return { userId: owner };
  // Without a configured owner, everyone who may enter is the owner, as with a token (companion-identity.ts).
  if (!owner && !state.userId && (state.localOwner || state.keyUserId)) {
    return { identity: { role: 'owner', channel: 'pwa', confidence: 'high', reason: 'pwa_local_or_key_default_owner' } };
  }
  return { userId: state.userId };
}

/**
 * The connection's companion history, restored once from disk on first use so
 * a phone that reconnected mid-conversation does not start from nothing.
 */
function companionHistoryFor(state: ConnectionState): CompanionHistoryTurn[] {
  if (!state.companionHistory) {
    state.companionHistory = loadMobileCompanionHistory(companionHistoryIdentity(state));
  }
  return state.companionHistory;
}

/** Record one companion exchange; never stores image bytes. */
function rememberCompanionTurn(
  state: ConnectionState,
  userText: string,
  produced: string | { text: string; kind?: 'selfie' | 'text'; historySuffix?: string },
): void {
  const baseAssistantText = typeof produced === 'string' ? produced : produced.text;
  const historySuffix = typeof produced === 'string' ? '' : (produced.historySuffix ?? '');
  const assistantText = `${baseAssistantText}${historySuffix}`.trim();
  const kind = typeof produced === 'string' ? undefined : produced.kind;
  state.companionHistory = appendCompanionHistory(companionHistoryFor(state), [
    { role: 'user', content: userText },
    {
      role: 'assistant',
      content: assistantText,
      ...(kind === 'selfie' ? { kind: 'selfie' as const } : {}),
    },
  ]);
  saveMobileCompanionHistory(companionHistoryIdentity(state), state.companionHistory);
}

/**
 * The rounded position this principal shared from its phone, as a per-turn
 * block, or undefined. Empty unless the location bridge is wired and an
 * unexpired position exists for exactly this identity.
 */
function currentLocationContext(state: ConnectionState): string | undefined {
  if (!state.authenticated || state.anonymousRemote) return undefined;
  const location = getSharedLocationStore().get(extensionPrincipal(state).id);
  return location ? formatLocationContext(location, Date.now()) : undefined;
}

async function producePeerReply(peerId: string, message: string): Promise<string> {
  const { getFleetRegistry } = await import('../../fleet/fleet-registry.js');
  const entry = getFleetRegistry().get(peerId);
  if (!entry) {
    throw new Error(`Unknown fleet peer: ${peerId}`);
  }
  const result = await entry.listener.request('peer.chat', { prompt: message });
  if (result && typeof result === 'object' && typeof (result as { text?: unknown }).text === 'string') {
    return (result as { text: string }).text;
  }
  return typeof result === 'string' ? result : JSON.stringify(result ?? '');
}

async function runPlainChatTurn(
  ws: WebSocket,
  state: ConnectionState,
  turn: ConnectionTurn,
  options: {
    stream: boolean;
    produce: () => Promise<string | { text: string; image?: { mimeType: string; data: string } }>;
    clientMsgId?: string;
  },
): Promise<void> {
  const messageId = `msg_${Date.now()}`;
  if (options.stream) {
    state.streaming = true;
    send(ws, {
      type: 'stream_start',
      id: messageId,
      timestamp: new Date().toISOString(),
    });
    sendChatAck(ws, 'read', options.clientMsgId);
  }
  const produced = await options.produce();
  const content = typeof produced === 'string' ? produced : produced.text;
  const image = typeof produced === 'string' ? undefined : produced.image;
  if (turn.cancelled) return;
  if (options.stream) {
    if (content || image) {
      send(ws, {
        type: 'stream_chunk',
        id: messageId,
        payload: { delta: content, ...(image ? { image } : {}) },
        timestamp: new Date().toISOString(),
      });
    }
    send(ws, {
      type: 'stream_end',
      id: messageId,
      timestamp: new Date().toISOString(),
    });
  } else {
    sendChatAck(ws, 'read', options.clientMsgId);
    send(ws, {
      type: 'chat_response',
      payload: { content, finishReason: 'stop', ...(image ? { image } : {}) },
      timestamp: new Date().toISOString(),
    });
  }
}

messageHandlers.set('session.attach', async (ws, state, payload) => {
  if (state.anonymousRemote) {
    sendError(ws, 'REMOTE_AUTH_REQUIRED', 'Remote agent chat requires authentication');
    return;
  }
  if (!state.authenticated || !state.userId) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  const sessionIdRaw = payload && typeof payload === 'object'
    ? (payload as { sessionId?: unknown }).sessionId
    : undefined;
  const sessionId = typeof sessionIdRaw === 'string' ? sessionIdRaw.trim() : '';
  const persisted = await loadAccessibleResumeSession(sessionId, state.userId);
  if (!persisted) {
    sendError(ws, 'NOT_FOUND', 'Session not found');
    return;
  }
  const surface = payload && typeof payload === 'object'
    ? (payload as { surface?: unknown }).surface
    : undefined;
  bindConnectionToSharedSession(state, persisted.id, state.userId, surface);
  send(ws, {
    type: 'session_attached',
    payload: {
      sessionId: persisted.id,
      participants: listSharedParticipants(persisted.id),
    },
    timestamp: new Date().toISOString(),
  });
});

messageHandlers.set('session.detach', async (ws, state) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  const sessionId = state.boundSessionId ?? null;
  releaseConnectionSharedSession(state);
  send(ws, {
    type: 'session_detached',
    payload: { sessionId },
    timestamp: new Date().toISOString(),
  });
});

/**
 * Handle chat message
 */
messageHandlers.set('chat', async (ws, state, payload) => {
  if (state.anonymousRemote) {
    sendError(ws, 'REMOTE_AUTH_REQUIRED', 'Remote agent chat requires authentication');
    return;
  }
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }

  if (!state.scopes.includes('chat') && !state.scopes.includes('admin')) {
    sendError(ws, 'FORBIDDEN', 'Chat scope required');
    return;
  }

  if (!checkRateLimit(state, 'messageCount', 'messageWindowStart', RATE_LIMITS.messagesPerMinute, 60000)) {
    sendError(ws, 'RATE_LIMITED', 'Message rate limit exceeded. Please slow down.');
    return;
  }

  const {
    message,
    model,
    stream = true,
    sessionId: sessionIdRaw,
    assistant: assistantRaw,
    peerId: peerIdRaw,
    attachments: attachmentsRaw,
    replyTo: replyToRaw,
    clientMsgId: clientMsgIdRaw,
    voiceReply: voiceReplyRaw,
    durationMs: durationMsRaw,
    surface: surfaceRaw,
  } = payload as ChatPayload;

  if (message !== undefined && message !== null && typeof message !== 'string') {
    sendError(ws, 'INVALID_REQUEST', 'Message must be a string');
    return;
  }
  const rawMessage = typeof message === 'string' ? message : '';
  if (rawMessage.length > 100000) {
    sendError(ws, 'INVALID_REQUEST', 'Message exceeds maximum length of 100000 characters');
    return;
  }

  // Validate model if provided
  if (model !== undefined && model !== null) {
    if (typeof model !== 'string' || model.trim().length === 0) {
      sendError(ws, 'INVALID_REQUEST', 'Model must be a non-empty string if provided');
      return;
    }
  }

  const assistant = state.profile === 'agent' ? 'agent'
    : typeof assistantRaw === 'string' ? assistantRaw.trim() : state.profile ?? 'agent';
  const peerId = typeof peerIdRaw === 'string' ? peerIdRaw.trim() : '';
  // The companion has no tool for another user, and answers without the owner's data (below).
  if (assistant !== 'companion' && !isHostOwner(principalOf(state))) {
    sendError(ws, 'FORBIDDEN', OWNER_ONLY);
    return;
  }

  // Photos are accepted only for the companion; every other assistant keeps the
  // exact payload contract it had.
  const declaredDurationMs = readDeclaredDurationMs(durationMsRaw);
  const validatedAttachments = validateChatAttachments(
    assistant === 'companion' ? attachmentsRaw : undefined,
    { declaredDurationMs },
  );
  if (!validatedAttachments.ok) {
    sendError(ws, 'INVALID_REQUEST', validatedAttachments.error);
    return;
  }

  const audioAttachments = validatedAttachments.attachments.filter((item) => isAudioMime(item.mimeType));
  const imageAttachments = validatedAttachments.attachments.filter((item) =>
    item.mimeType.startsWith('image/'),
  );
  for (const audio of audioAttachments) {
    const duration = await assertVoiceNoteDuration(
      Buffer.from(audio.data, 'base64'),
      declaredDurationMs,
    );
    if (!duration.ok) {
      sendError(ws, 'INVALID_REQUEST', duration.error);
      return;
    }
  }
  if (rawMessage.trim().length === 0 && audioAttachments.length === 0) {
    sendError(
      ws,
      'INVALID_REQUEST',
      message ? 'Message cannot be empty or whitespace only' : 'Message is required',
    );
    return;
  }

  let userText = applyChatReplyContext(rawMessage, replyToRaw).trim();
  if (audioAttachments[0] && assistant === 'companion') {
    const transcript = await transcribeVoiceAttachment(audioAttachments[0]);
    if (transcript) {
      userText =
        userText && userText !== '(message vocal)' ? `${userText}\n\n${transcript}` : transcript;
    } else if (!userText) {
      userText = '(message vocal)';
    }
  }
  if (!userText) {
    sendError(ws, 'INVALID_REQUEST', 'Message cannot be empty or whitespace only');
    return;
  }

  const turn: ConnectionTurn = { cancelled: false, abortDelivered: false };
  state.activeTurn = turn;

  const clientMsgId = readClientMsgId(clientMsgIdRaw);
  sendChatAck(ws, 'received', clientMsgId);
  const wantVoiceReply = voiceReplyRaw === true;
  // Read at turn start: an update queued before this chat on the same
  // connection has already been applied. Never sent to fleet peers.
  const locationContext = currentLocationContext(state);

  try {
    if (assistant === 'companion') {
      let spoken = '';
      await runPlainChatTurn(ws, state, turn, {
        stream,
        clientMsgId,
        produce: async () => {
          const history = companionHistoryFor(state);
          const produced = await produceCompanionReply(userText, {
            history,
            ...companionSpeaker(state),
            withoutOwnerData: !isHostOwner(principalOf(state)),
            ...(imageAttachments.length ? { attachments: imageAttachments } : {}),
            ...(locationContext ? { locationContext } : {}),
          });
          spoken = typeof produced === 'string' ? produced : produced.text;
          if (!turn.cancelled) rememberCompanionTurn(state, userText, produced);
          return produced;
        },
      });
      if (wantVoiceReply && spoken && !turn.cancelled) {
        const audio = await synthesizeMobileVoiceReply(spoken);
        if (audio) {
          send(ws, {
            type: 'audio',
            payload: audio,
            timestamp: new Date().toISOString(),
          });
        }
      }
      return;
    }

    const resolvedPeerId = peerId || (assistant.startsWith('peer:') ? assistant.slice(5) : '');
    if (assistant === 'peer' || resolvedPeerId) {
      const target = resolvedPeerId || assistant;
      if (!target || target === 'peer' || target === 'agent' || target === 'companion') {
        sendError(ws, 'INVALID_REQUEST', 'peerId is required for peer chat');
        return;
      }
      await runPlainChatTurn(ws, state, turn, {
        stream,
        clientMsgId,
        produce: () => producePeerReply(target, userText),
      });
      return;
    }

    const requestedSessionId = typeof sessionIdRaw === 'string' ? sessionIdRaw.trim() : '';
    const candidateSessionId = requestedSessionId || state.boundSessionId || '';
    let boundResumeId: string | undefined;
    if (candidateSessionId) {
      const persisted = await loadAccessibleResumeSession(candidateSessionId, state.userId);
      if (!persisted) {
        sendError(ws, 'NOT_FOUND', 'Session not found');
        return;
      }
      if (state.userId) {
        bindConnectionToSharedSession(state, persisted.id, state.userId, surfaceRaw);
      }
      boundResumeId = persisted.id;
    }

    const runBoundAgentTurn = async (): Promise<void> => {
      const agent = await connectionAgent(state);
      // A stop/close can arrive while the lazy agent is being constructed. In
      // that case deliver the abort as soon as the agent exists and never start
      // a provider turn.
      if (turn.cancelled) {
        if (!turn.abortDelivered) {
          turn.abortDelivered = true;
          agent.abortCurrentOperation();
        }
        return;
      }

      if (boundResumeId) {
        const persisted = await loadAccessibleResumeSession(boundResumeId, state.userId);
        if (persisted) {
          const persistedSeq = resumePersistedSeq(persisted);
          const needsHydrate = state.resumeSessionId !== boundResumeId
            || (state.resumeHistorySeq ?? -1) < persistedSeq;
          if (needsHydrate) {
            hydrateAgentFromSharedSession(agent, persisted);
            state.resumeSessionId = boundResumeId;
            state.resumeHistorySeq = persistedSeq;
          }
        }
      }

      let assistantText = '';
      if (stream) {
        state.streaming = true;
        const messageId = `msg_${Date.now()}`;

        // Send stream start
        send(ws, {
          type: 'stream_start',
          id: messageId,
          timestamp: new Date().toISOString(),
        });
        sendChatAck(ws, 'read', clientMsgId);
        const sendChunk = (delta: string) => send(ws, {
          type: 'stream_chunk',
          id: messageId,
          payload: { delta },
          timestamp: new Date().toISOString(),
        });

        const streamGen = streamAgentDeltas(agent, userText, {
          model,
          surface: 'websocket',
          ...(locationContext ? { locationContext } : {}),
        });

        for await (const delta of streamGen) {
          if (turn.cancelled || !state.streaming) break;

          if (delta) {
            assistantText += delta;
            sendChunk(delta);
          }
        }

        if (!turn.cancelled) {
          // Only a naturally-completed stream receives stream_end. An explicit
          // cancellation is represented by stream_stopped from the stop handler.
          send(ws, {
            type: 'stream_end',
            id: messageId,
            timestamp: new Date().toISOString(),
          });
        }

        state.streaming = false;
      } else {
        // Use the streaming agent path internally even when the wire response is
        // non-streaming. CodeBuddyAgent's sequential collector has no abort
        // controller, while processUserMessageStream does; buffering its deltas
        // preserves the single chat_response protocol and makes stop/close/error
        // capable of releasing a blocked provider and the per-connection lane.
        for await (const delta of streamAgentDeltas(agent, userText, {
          model,
          surface: 'websocket',
          ...(locationContext ? { locationContext } : {}),
        })) {
          if (turn.cancelled) break;
          assistantText += delta;
        }

        if (!turn.cancelled) {
          sendChatAck(ws, 'read', clientMsgId);
          send(ws, {
            type: 'chat_response',
            payload: {
              content: assistantText,
              finishReason: 'stop',
            },
            timestamp: new Date().toISOString(),
          });
        }
      }

      if (!turn.cancelled && boundResumeId && state.userId) {
        await persistResumeTurnUnlocked(boundResumeId, state.userId, userText, assistantText);
        const after = await loadAccessibleResumeSession(boundResumeId, state.userId);
        if (after) state.resumeHistorySeq = resumePersistedSeq(after);
      }
    };

    if (boundResumeId) {
      await enqueueSessionTurn(boundResumeId, runBoundAgentTurn);
    } else {
      await runBoundAgentTurn();
    }
  } catch (error) {
    state.streaming = false;
    if (!turn.cancelled) {
      sendError(ws, 'CHAT_ERROR', error instanceof Error ? error.message : String(error));
    }
  } finally {
    state.streaming = false;
    if (state.activeTurn === turn) {
      state.activeTurn = undefined;
    }
  }
});

/**
 * Handle stop streaming
 */
messageHandlers.set('stop', async (ws, state, _payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  if (abortActiveTurn(state)) {
    send(ws, {
      type: 'stream_stopped',
      timestamp: new Date().toISOString(),
    });
  }
});

/**
 * Handle tool execution
 */
messageHandlers.set('execute_tool', async (ws, state, payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }

  if (!state.scopes.includes('tools:execute') && !state.scopes.includes('admin')) {
    sendError(ws, 'FORBIDDEN', 'Tool execution scope required');
    return;
  }

  if (!checkRateLimit(state, 'toolCount', 'toolWindowStart', RATE_LIMITS.toolExecutionsPerMinute, 60000)) {
    sendError(ws, 'RATE_LIMITED', 'Tool execution rate limit exceeded. Please slow down.');
    return;
  }

  const { name, parameters } = payload as ToolPayload;

  // Validate tool name
  if (!name) {
    sendError(ws, 'INVALID_REQUEST', 'Tool name is required');
    return;
  }
  if (typeof name !== 'string') {
    sendError(ws, 'INVALID_REQUEST', 'Tool name must be a string');
    return;
  }
  if (name.trim().length === 0) {
    sendError(ws, 'INVALID_REQUEST', 'Tool name cannot be empty');
    return;
  }
  // Validate tool name format (alphanumeric, underscores, hyphens)
  if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name)) {
    sendError(ws, 'INVALID_REQUEST', 'Tool name must start with a letter and contain only letters, numbers, underscores, or hyphens');
    return;
  }

  // Validate parameters if provided
  if (parameters !== undefined && parameters !== null) {
    if (typeof parameters !== 'object' || Array.isArray(parameters)) {
      sendError(ws, 'INVALID_REQUEST', 'Parameters must be an object if provided');
      return;
    }
  }

  try {
    const agent = await connectionAgent(state);
    const result = await executeServerTool(agent, name, parameters || {});

    send(ws, {
      type: 'tool_result',
      payload: {
        name,
        success: result.success,
        output: result.output,
        error: result.error,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    sendError(ws, 'TOOL_ERROR', error instanceof Error ? error.message : String(error));
  }
});

/**
 * Handle ping
 */
messageHandlers.set('ping', async (ws, state, _payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  if (!checkRateLimit(state, 'pingCount', 'pingWindowStart', RATE_LIMITS.pingsPerMinute, 60000)) {
    sendError(ws, 'RATE_LIMITED', 'Ping rate limit exceeded. Please slow down.');
    return;
  }
  send(ws, {
    type: 'pong',
    timestamp: new Date().toISOString(),
  });
});

/**
 * Handle get status
 */
messageHandlers.set('status', async (ws, state, payload) => {
  if (
    payload
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && (payload as { approvalCapable?: unknown }).approvalCapable === true
  ) {
    if (state.authenticated && !state.anonymousRemote && mayAnswerConfirmations(state)) {
      state.approvalCapable = true;
    } else {
      state.approvalCapable = false;
      logger.warn('[ws] status approvalCapable ignored — requires authenticated non-anonymous socket with tools and approvals scopes', {
        connectionId: state.id,
        authenticated: state.authenticated,
        anonymousRemote: state.anonymousRemote,
        scopes: state.scopes,
      });
    }
  } else {
    state.approvalCapable = false;
  }
  // Before authentication (or for an anonymous remote socket) the reply says
  // only that: no server version, uptime or connection counts to a stranger.
  if (!state.authenticated || state.anonymousRemote) {
    send(ws, {
      type: 'status',
      payload: { connectionId: state.id, authenticated: false },
      timestamp: new Date().toISOString(),
    });
    return;
  }
  send(ws, buildGatewayStatus({
    connection: {
      connectionId: state.id,
      authenticated: state.authenticated,
      ...(state.userId ? { userId: state.userId } : {}),
      ...(state.keyId ? { keyId: state.keyId } : {}),
      ...(state.deviceId ? { deviceId: state.deviceId } : {}),
      scopes: state.scopes,
      streaming: state.streaming,
      lastActivity: state.lastActivity,
    },
    server: {
      version: gatewayServerVersion(),
      protocolVersion: GATEWAY_PROTOCOL_VERSION,
      uptimeMs: serverStartedAt ? Date.now() - serverStartedAt : 0,
      pairingRequired: isDevicePairingRequired(),
    },
    ...(isHostOwner(principalOf(state)) ? { connections: getConnectionStats() } : {}),
  }));
});

/** Rebuild a MetaHuman renderer after reconnecting without replaying stale audio. */
messageHandlers.set('avatar.sync', async (ws, state, _payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  if (state.anonymousRemote) {
    sendError(ws, 'REMOTE_AUTH_REQUIRED', 'Remote avatar readers require authentication');
    return;
  }
  const { buildAvatarSyncMessage, canReadAvatarEvents } = await import(
    '../../avatar/avatar-gateway-bridge.js'
  );
  if (!canReadAvatarEvents(state.scopes)) {
    sendError(ws, 'FORBIDDEN', 'avatar:read scope required');
    return;
  }
  const [{ getAvatarEventBus }, { getAvatarRendererRegistry }] = await Promise.all([
    import('../../avatar/avatar-event-bus.js'),
    import('../../avatar/avatar-renderer-registry.js'),
  ]);
  send(
    ws,
    buildAvatarSyncMessage(
      getAvatarEventBus().history(24),
      new Date(),
      getAvatarRendererRegistry().list()
    )
  );
});

/** Register an Unreal/simulator renderer so Code Buddy knows its capabilities. */
messageHandlers.set('avatar.renderer.hello', async (ws, state, payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  if (state.anonymousRemote) {
    sendError(ws, 'REMOTE_AUTH_REQUIRED', 'Remote avatar renderers require authentication');
    return;
  }
  const { canReportAvatarStatus } = await import('../../avatar/avatar-gateway-bridge.js');
  if (!canReportAvatarStatus(state.scopes)) {
    sendError(ws, 'FORBIDDEN', 'avatar:write scope required');
    return;
  }
  const { getAvatarRendererRegistry } = await import(
    '../../avatar/avatar-renderer-registry.js'
  );
  const result = getAvatarRendererRegistry().register(state.id, payload);
  if (!result.ok) {
    sendError(ws, 'INVALID_AVATAR_RENDERER', result.error);
    return;
  }
  send(ws, {
    type: 'avatar.renderer.ack',
    payload: { kind: 'hello', renderer: result.renderer },
    timestamp: new Date().toISOString(),
  });
});

/** Receive bounded playback/health feedback from the active MetaHuman renderer. */
messageHandlers.set('avatar.renderer.status', async (ws, state, payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  if (state.anonymousRemote) {
    sendError(ws, 'REMOTE_AUTH_REQUIRED', 'Remote avatar renderers require authentication');
    return;
  }
  const { canReportAvatarStatus } = await import('../../avatar/avatar-gateway-bridge.js');
  if (!canReportAvatarStatus(state.scopes)) {
    sendError(ws, 'FORBIDDEN', 'avatar:write scope required');
    return;
  }
  const { getAvatarRendererRegistry } = await import(
    '../../avatar/avatar-renderer-registry.js'
  );
  const result = getAvatarRendererRegistry().report(state.id, payload);
  if (!result.ok) {
    sendError(ws, 'INVALID_AVATAR_STATUS', result.error);
    return;
  }
  send(ws, {
    type: 'avatar.renderer.ack',
    payload: { kind: 'status', renderer: result.renderer },
    timestamp: new Date().toISOString(),
  });
});

/** Inspect renderer readiness without exposing conversation or audio content. */
messageHandlers.set('avatar.status', async (ws, state, _payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  const { canReadAvatarEvents } = await import('../../avatar/avatar-gateway-bridge.js');
  if (!canReadAvatarEvents(state.scopes)) {
    sendError(ws, 'FORBIDDEN', 'avatar:read scope required');
    return;
  }
  const { getAvatarRendererRegistry } = await import(
    '../../avatar/avatar-renderer-registry.js'
  );
  send(ws, {
    type: 'avatar.status',
    payload: { renderers: getAvatarRendererRegistry().list() },
    timestamp: new Date().toISOString(),
  });
});

/**
 * Phase (d).13 — peer:request RPC handler. Routes to the peer-rpc
 * registry. Caller must hold the `peer:invoke` scope (analogous to
 * `fleet:listen` for read-only fleet event consumption).
 */
messageHandlers.set('peer:request', async (ws, state, payload) => {
  if (!state.authenticated) {
    sendError(ws, 'UNAUTHORIZED', 'Authentication required');
    return;
  }
  // payload is the request frame { id, method, params, traceId?, depth? }
  const frame = (payload ?? {}) as {
    id?: string;
    method?: string;
    params?: Record<string, unknown>;
    traceId?: string;
    depth?: number;
  };
  const requestId = frame.id ?? '';
  if (!state.scopes.includes('peer:invoke')) {
    // Match the rejected RPC so callers fail immediately instead of timing out.
    send(ws, {
      type: 'peer:response',
      payload: {
        id: requestId || 'unknown',
        ok: false,
        error: { code: 'FORBIDDEN', message: 'peer:invoke scope required' },
      },
      timestamp: new Date().toISOString(),
    });
    return;
  }
  if (!checkRateLimit(
    state,
    'peerRequestCount',
    'peerWindowStart',
    RATE_LIMITS.peerRequestsPerMinute,
    60_000,
  )) {
    send(ws, {
      type: 'peer:response',
      payload: {
        id: requestId || 'unknown',
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Peer request rate limit exceeded. Please slow down.',
        },
      },
      timestamp: new Date().toISOString(),
    });
    return;
  }
  const { dispatchPeerRequest } = await import('./peer-rpc.js');
  // Phase (d).19 — emitChunk forwards a partial result delta to the
  // caller as a `peer:chunk` frame keyed by the same request id. The
  // caller's FleetListener routes chunks to its onChunk callback. We
  // only forward when the WS is still open; closed sockets silently
  // drop chunks (the final response will fail with DISCONNECTED).
  const emitChunk = (delta: string): void => {
    if (ws.readyState !== ws.OPEN) return;
    send(ws, {
      type: 'peer:chunk',
      payload: { id: requestId, delta },
      timestamp: new Date().toISOString(),
    });
  };
  const response = await dispatchPeerRequest(
    {
      id: requestId,
      method: frame.method ?? '',
      params: frame.params,
      traceId: frame.traceId,
      depth: frame.depth,
    },
    {
      connectionId: state.id,
      scopes: state.scopes,
      ...(state.userId ? { principalId: state.userId } : {}),
      // Use the active server context when this request is part of a chain.
      traceId: peerCallContext.getStore()?.traceId ?? '',
      depth: peerCallContext.getStore()?.depth ?? 0,
      emitChunk,
    },
  );
  send(ws, {
    type: 'peer:response',
    payload: response as unknown as Record<string, unknown>,
    timestamp: new Date().toISOString(),
  });
});

/**
 * Process incoming message
 */
async function processMessage(ws: WebSocket, state: ConnectionState, data: RawData): Promise<void> {
  let decoded: unknown;

  try {
    decoded = JSON.parse(data.toString());
  } catch {
    sendError(ws, 'INVALID_JSON', 'Invalid JSON message');
    return;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    sendError(ws, 'INVALID_MESSAGE', 'Message must be a JSON object');
    return;
  }
  const message = decoded as WebSocketMessage;

  state.lastActivity = Date.now();

  const { type, payload } = message;
  const id = typeof message.id === 'string' ? message.id.slice(0, 256) : undefined;
  const requestId = typeof message.requestId === 'string'
    ? message.requestId.slice(0, 256)
    : undefined;

  if (typeof type !== 'string' || type.length === 0 || type.length > 128) {
    sendError(ws, 'INVALID_MESSAGE', 'Message type is required', id);
    return;
  }

  if (process.env.CODEBUDDY_BMP === 'true') {
    if (type.startsWith('bmp.') && (state.bmpSession || !messageHandlers.has(type))) {
      if (state.bmpSession) {
        state.bmpSession.handle(decoded);
      } else {
        send(ws, {
          type: 'bmp.error',
          ...(requestId ? { requestId } : {}),
          payload: { code: 'APP_FORBIDDEN', retryable: false },
          timestamp: new Date().toISOString(),
        });
      }
      return;
    }
    if (state.bmpSession && type !== 'authenticate' && type !== 'ping') {
      sendError(ws, 'FORBIDDEN', 'BMP application token cannot access legacy messages', id);
      return;
    }
  }

  const handler = messageHandlers.get(type);
  if (!handler) {
    sendError(ws, 'UNKNOWN_TYPE', `Unknown message type: ${type}`, id);
    return;
  }

  // Cancellation must not wait behind the active chat turn in the per-socket
  // lane queue; otherwise a blocked provider can never receive its abort.
  const envelope: WebSocketExtensionEnvelope = {
    ...(id ? { id } : {}),
    ...(requestId ? { requestId } : {}),
  };
  const invoke = async () => {
    // Work queued behind a turn must not run once its socket is gone: closing
    // only aborts the active turn, and queued chats would still run their
    // tools (writes, bash) for a client that left.
    if (ws.readyState !== ws.OPEN) return;
    if (type !== 'authenticate' && !deviceSessionIsActive(state)) {
      endExpiredSession(state);
      sendError(ws, 'AUTH_FAILED', 'Invalid credentials', id);
      return;
    }
    // Closed unless listed in owner-gate.ts, once an owner is configured.
    if (!mayUseMessage(principalOf(state), type)) {
      if (!state.authenticated) sendError(ws, 'UNAUTHORIZED', 'Authentication required', id);
      else if (state.anonymousRemote) sendError(ws, 'REMOTE_AUTH_REQUIRED', 'Remote access requires authentication', id);
      else sendError(ws, 'FORBIDDEN', OWNER_ONLY, id);
      return;
    }
    const run = () => handler(ws, state, payload ?? {}, envelope);
    const withIdentity = () => state.profile || state.identity || state.amr
      ? withDeviceSessionIdentity({
        ...sessionIdentityClaims(state), ...(state.deviceId ? { deviceId: state.deviceId } : {}),
      }, run)
      : run();
    if (state.profile === 'agent') {
      return getPermissionModeManager().withModeAsync('default', () =>
        ConfirmationService.getInstance().withApprovalContextAsync(`ws:${state.id}`, withIdentity));
    }
    return withIdentity();
  };
  if (laneBypassMessageTypes.has(type)) {
    try {
      await invoke();
    } catch (error) {
      sendError(ws, 'HANDLER_ERROR', error instanceof Error ? error.message : String(error), id);
    }
    return;
  }

  // Use the connection ID as the session key for lane queue serialization.
  // This ensures messages from the same WebSocket connection are processed
  // serially while different connections run in parallel.
  const sessionKey = `ws:${state.id}`;

  try {
    const enqueueMessage = await getEnqueueMessage();
    if (type === 'peer:request') {
      const frame = payload && typeof payload === 'object'
        ? payload as { id?: unknown }
        : {};
      const peerRequestId = typeof frame.id === 'string' ? frame.id : 'unknown';
      await enqueuePeerHandler(state, () => enqueueMessage(
        `${sessionKey}:peer:${peerRequestId}`,
        invoke,
        {
          parallel: true,
          // Channel default is 120s; cold local Ollama peer.chat exceeded it (GK17).
          timeout: PEER_REQUEST_LANE_TIMEOUT_MS,
        },
      ));
    } else {
      await enqueueMessage(sessionKey, invoke);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (type === 'peer:request') {
      const frame = payload && typeof payload === 'object'
        ? payload as { id?: unknown }
        : {};
      send(ws, {
        type: 'peer:response',
        payload: {
          id: typeof frame.id === 'string' ? frame.id : 'unknown',
          ok: false,
          error: { code: 'HANDLER_ERROR', message },
        },
        timestamp: new Date().toISOString(),
      });
    } else {
      sendError(ws, 'HANDLER_ERROR', message, id);
    }
  }
}

/**
 * Setup WebSocket server
 */
export async function setupWebSocket(
  server: HttpServer,
  config: ServerConfig
): Promise<WebSocketServer> {
  // Dynamic import ws
  const { WebSocketServer } = await import('ws');

  serverStartedAt = Date.now();
  // Legacy (non-device) JWTs keep their historical secret, JWT_SECRET, but it
  // is read ONCE here: a later write to process.env no longer moves it.
  const frozenJwtSecret = process.env.JWT_SECRET || '';

  if (isMobilePwaEnabled() || process.env.CODEBUDDY_ALEXA_QUESTIONS === 'true') {
    unwireMobileConfirmationBridge();
    wireMobileConfirmationBridge({
      broadcast,
      collectApprovalSurfaceIds,
      registerExtension: registerWebSocketExtension,
    });
  } else {
    unwireMobileConfirmationBridge();
  }
  bindSharedSessionBroadcaster(broadcast);

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    maxPayload: SERVER_CONFIG.WS_MAX_PAYLOAD_BYTES,
    verifyClient: (info, cb) => {
      // Synchronous verification + ws client registration serialize admissions.
      if (wss.clients.size >= (config.maxConnections ?? SERVER_CONFIG.DEFAULT_MAX_CONNECTIONS)) {
        cb(false, 503, 'WebSocket connection limit reached');
        return;
      }
      // Non-browser clients (CLI, fleet peers via the `ws` library) send no Origin
      // header — allow them. Browser clients must present an allowed Origin, which
      // blocks cross-site WebSocket hijacking (CSWSH). Mirrors the Gateway WS hardening
      // (GHSA-5wcw-8jjv-m286); the REST `/ws` endpoint previously had no Origin check.
      const origin = info.origin;
      if (!origin) {
        cb(true);
        return;
      }
      const allowedOrigins = config.authEnabled ? originEntries(config.corsOrigins) : namedLocalOrigins(config);
      if (isOriginAllowed(origin, allowedOrigins) || isOwnLocalPage(origin, info.req.headers.host)) {
        cb(true);
        return;
      }
      logger.warn(`[ws] Rejected WebSocket connection from disallowed origin: ${origin}. ${NAME_LOCAL_PAGE_HINT}`);
      cb(false, 403, 'Forbidden origin');
    },
  });

  // `ws` re-emits the HTTP server's errors here. Without a listener a listen
  // failure (EADDRINUSE, EACCES) threw before startServer's own error
  // handler could reject, and became an uncaught exception.
  wss.on('error', (error: Error) => {
    logger.debug('[ws] server error (handled by the HTTP server)', { error: error.message });
  });

  wss.on('connection', (ws: WebSocket, req) => {
    const now = Date.now();
    const loopback = isDirectLoopbackRequest(req.socket.remoteAddress, req.headers, namedLocalOrigins(config));
    const state: ConnectionState = {
      id: generateConnectionId(),
      authenticated: !config.authEnabled, // Auto-auth if auth disabled
      deviceJwtSecret: config.jwtSecret,
      jwtSecret: frozenJwtSecret,
      scopes: config.authEnabled
        ? []
        : [
          'chat',
          'tools',
          'sessions',
          'memory',
          ...(loopback
            ? [
              'avatar:read',
              'avatar:write',
              APPROVAL_SCOPE,
              'cognition:write',
              'cognition:write-local',
              'cognition:sense',
              'cognition:read',
              'cognition:read-local',
              'cognition:raw',
            ]
            : []),
        ],
      anonymousRemote: !config.authEnabled && !loopback,
      localOwner: !config.authEnabled && loopback,
      loopback,
      secure: Boolean((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted),
      lastActivity: now,
      streaming: false,
      pingCount: 0,
      pingWindowStart: now,
      authAttempts: 0,
      authWindowStart: now,
      messageCount: 0,
      messageWindowStart: now,
      toolCount: 0,
      toolWindowStart: now,
      peerRequestCount: 0,
      peerWindowStart: now,
      peerHandlersActive: 0,
      peerHandlerQueue: [],
      droppedBroadcasts: 0,
    };

    connections.set(ws, state);

    ws.on('message', async (data: RawData) => {
      await processMessage(ws, state, data);
    });

    // Greeting after the message listener so the first client frame cannot
    // be dropped (connected is what clients wait on before authenticate).
    send(ws, buildConnectedGreeting({
      connectionId: state.id,
      authRequired: config.authEnabled || Boolean(state.anonymousRemote),
      pairingRequired: isDevicePairingRequired(),
      serverVersion: gatewayServerVersion(),
      protocolVersion: GATEWAY_PROTOCOL_VERSION,
      methods: registeredMessageTypes(),
    }));

    // Protocol pings must count as activity. /fleet listen is receive-only
    // after auth; a slow peer.chat also sends no application frames. Without
    // this, WS_IDLE_TIMEOUT (60s) kills live fleet sockets (GK17).
    ws.on('pong', () => {
      state.lastActivity = Date.now();
    });

    ws.on('close', () => {
      state.approvalCapable = false;
      rejectQueuedPeerHandlers(state, 'WebSocket closed before peer request execution');
      abortActiveTurn(state);
      cleanupWebSocketExtensions(state);
      connections.delete(ws);
      releaseConnectionSharedSession(state);
      getAvatarRendererRegistry().disconnectConnection(state.id);
      releaseConnectionAgent(state);
    });

    ws.on('error', (error) => {
      logger.error(`WebSocket error [${state.id}]:`, error);
      state.approvalCapable = false;
      rejectQueuedPeerHandlers(state, 'WebSocket failed before peer request execution');
      abortActiveTurn(state);
      cleanupWebSocketExtensions(state);
      connections.delete(ws);
      releaseConnectionSharedSession(state);
      getAvatarRendererRegistry().disconnectConnection(state.id);
      releaseConnectionAgent(state);
    });
  });

  // Heartbeat to detect stale connections
  const heartbeatIntervalMs = resolveWsHeartbeatIntervalMs();
  const idleTimeoutMs = resolveWsIdleTimeoutMs();
  const heartbeatInterval = setInterval(() => {
    const now = Date.now();

    for (const [ws, state] of connections.entries()) {
      if (shouldTerminateIdleWs(state, now, idleTimeoutMs)) {
        state.approvalCapable = false;
        abortActiveTurn(state);
        cleanupWebSocketExtensions(state);
        connections.delete(ws);
        releaseConnectionSharedSession(state);
        releaseConnectionAgent(state);
        ws.terminate();
      } else {
        if (state.authenticated && !deviceSessionIsActive(state)) endExpiredSession(state);
        if (ws.readyState === 1) {
          ws.ping();
        }
      }
    }
  }, heartbeatIntervalMs);

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  return wss;
}

/**
 * Get active connection count
 */
export function getConnectionCount(): number {
  return connections.size;
}

/**
 * Read the broadcast buffer ceiling. Env override resolved per call so
 * tests can adjust without restarting the module.
 */
function getBroadcastBufferLimit(): number {
  const raw = process.env.CODEBUDDY_FLEET_BROADCAST_BUFFER_LIMIT;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return SERVER_CONFIG.WS_BROADCAST_BUFFER_LIMIT;
}

/**
 * Broadcast message to all authenticated connections.
 *
 * Phase (d).7 — drop-on-overflow: if a client's ws.bufferedAmount has
 * grown past WS_BROADCAST_BUFFER_LIMIT (default 2 MiB, env-overridable
 * via CODEBUDDY_FLEET_BROADCAST_BUFFER_LIMIT), this call is skipped for
 * that client and its `droppedBroadcasts` counter is incremented. Other
 * clients still receive the message. Prevents one stuck remote Claude
 * from inflating the server's ws send buffer indefinitely.
 *
 * Drops are logged at debug level once per 100 drops per client to keep
 * logs informative without spamming under sustained backpressure.
 */
export interface WsBroadcastTarget {
  readonly id: string;
  readonly authenticated: boolean;
  readonly scopes: readonly string[];
  readonly anonymousRemote: boolean;
  readonly approvalCapable: boolean;
  readonly userId?: string;
  readonly boundSessionId?: string;
}

function toBroadcastTarget(state: ConnectionState): WsBroadcastTarget {
  return {
    id: state.id,
    authenticated: state.authenticated,
    scopes: state.scopes,
    anonymousRemote: state.anonymousRemote === true,
    approvalCapable: state.approvalCapable === true,
    ...(state.userId ? { userId: state.userId } : {}),
    ...(state.boundSessionId ? { boundSessionId: state.boundSessionId } : {}),
  };
}

export function collectApprovalSurfaceIds(): string[] {
  const ids: string[] = [];
  for (const state of connections.values()) {
    if (!isMobilePwaEnabled() && state.profile !== 'agent') continue;
    if (!state.authenticated) continue;
    if (state.anonymousRemote) continue;
    if (state.approvalCapable !== true) continue;
    if (!mayAnswerConfirmations(state)) continue;
    if (!deviceSessionIsActive(state)) continue;
    ids.push(state.id);
  }
  return ids;
}

export function broadcast(
  message: WebSocketResponse,
  scopeFilter?: string,
  targetFilter?: (target: WsBroadcastTarget) => boolean,
): string[] {
  const delivered: string[] = [];
  const limit = getBroadcastBufferLimit();
  for (const [ws, state] of connections.entries()) {
    if (!state.authenticated) continue;
    if (!deviceSessionIsActive(state)) continue;
    if (scopeFilter && !state.scopes.includes(scopeFilter)) continue;
    if (!mayReceiveBroadcast(principalOf(state), message.type)) continue;
    if (targetFilter && !targetFilter(toBroadcastTarget(state))) continue;

    if (ws.bufferedAmount > limit) {
      state.droppedBroadcasts++;
      if (state.droppedBroadcasts % 100 === 1) {
        logger.debug('[ws] broadcast dropped — slow consumer', {
          connectionId: state.id,
          bufferedAmount: ws.bufferedAmount,
          limit,
          totalDropsForClient: state.droppedBroadcasts,
        });
      }
      continue;
    }

    send(ws, message);
    delivered.push(state.id);
  }
  return delivered;
}

/**
 * Close all connections
 */
export function closeAllConnections(): void {
  for (const [ws, state] of connections.entries()) {
    state.approvalCapable = false;
    abortActiveTurn(state);
    cleanupWebSocketExtensions(state);
    state.boundSessionId = undefined;
    detachSharedParticipant(state.id);
    ws.close(1001, 'Server shutting down');
  }
  connections.clear();
  resetSharedPresenceForTests();
}

/**
 * Test-only: register a pre-built connection state so unit tests can
 * exercise broadcast() / getConnectionStats() without spinning up a real
 * WS server. Pair with `_resetConnectionsForTests()` in beforeEach.
 */
export function _registerConnectionForTests(ws: WebSocket, state: ConnectionState): void {
  connections.set(ws, state);
}

/**
 * Test-only: clear the module-level connections map without invoking
 * ws.close() on the held instances (some tests use plain mocks without
 * a close method). Use in beforeEach/afterEach.
 */
export function _resetConnectionsForTests(): void {
  for (const state of connections.values()) cleanupWebSocketExtensions(state);
  connections.clear();
  resetSharedPresenceForTests();
}
