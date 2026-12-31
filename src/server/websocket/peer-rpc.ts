/**
 * Peer RPC registry (Phase (d).13 V0.4.1).
 *
 * Server-side handler for `peer:request` WS messages. Mirror of OpenClaw's
 * `node.invoke` pattern adapted for our mesh topology: any peer Code Buddy
 * can call any method on any other peer that exposes it, getting a typed
 * response back via `peer:response` keyed on the request id.
 *
 * Design choices:
 * - Method registry is module-level (one registry per process). Methods
 *   are registered by feature owners (e.g. `peer.describe` is registered
 *   here as a default; future modules can call `registerPeerMethod()`).
 * - Methods receive (params, ctx) and return a Promise. Throwing OR
 *   rejecting becomes an error response with `code='METHOD_ERROR'`.
 * - Permission gate: caller must hold the `peer:invoke` scope. This is
 *   enforced in handler.ts before routing here — this module just trusts
 *   the message arrived through the right scope.
 * - Default methods exposed at boot: `peer.describe`, `peer.ping`,
 *   `peer.echo` (last one is for connectivity smoke tests).
 * - Caller-side timeout / cancel logic lives in FleetListener.request()
 *   on the OTHER end. Server processes synchronously and responds.
 */

import { randomBytes } from 'node:crypto';
import os from 'os';
import { peerCallContext } from '../../fleet/peer-call-context.js';
import {
  FLEET_DISPATCH_PROFILES,
  isFleetDispatchProfile,
  normalizeDispatchProfile,
} from '../../fleet/dispatch-profile.js';
import type { PeerChatProviderId } from '../../fleet/peer-chat-client-factory.js';
import { isFleetSaturated } from '../../fleet/fleet-load.js';

/** Prefix of a server-assigned peer.dispatch run id. Client ids are ignored. */
export const DISPATCH_RUN_ID_PREFIX = 'disp_';

export function createDispatchRunId(): string {
  return `${DISPATCH_RUN_ID_PREFIX}${randomBytes(16).toString('hex')}`;
}
import { logger } from '../../utils/logger.js';
import {
  _clearPeerMethodsForTests,
  getPeerMethodHandler,
  listPeerMethods,
  registerPeerMethod,
  type PeerMethodContext,
} from './peer-method-registry.js';

export {
  getPeerMethodHandler,
  listPeerMethods,
  registerPeerMethod,
  unregisterPeerMethod,
  type PeerMethodContext,
  type PeerMethodHandler,
} from './peer-method-registry.js';

// ──────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────

/** Request frame received over WS (peer:request type). */
export interface PeerRequestFrame {
  /** Caller-generated request id (uuid). */
  id: string;
  /** Dotted method name, e.g. "peer.describe". */
  method: string;
  /** Method params (method-specific shape). */
  params?: Record<string, unknown>;
  /**
   * Phase (d).14 — call-chain trace id. When omitted, the dispatcher
   * generates a fresh one (treats this as a top-level / external call).
   * When present, it's propagated to ctx so handlers fanning out can
   * keep the chain visible.
   */
  traceId?: string;
  /**
   * Phase (d).14 — current depth in the chain. Defaults to 0 when
   * absent (top-level request). Each peer that fans out a sub-request
   * increments. The dispatcher rejects with MAX_DEPTH_EXCEEDED when
   * the value would push past the configured ceiling.
   */
  depth?: number;
}

/** Response frame sent back over WS (peer:response type). */
export interface PeerResponseFrame {
  /** Echoed request id for correlation. */
  id: string;
  /** True on success, false on any error. */
  ok: boolean;
  /** Result payload when ok=true. */
  payload?: unknown;
  /** Error info when ok=false. */
  error?: { code: string; message: string };
}

// ──────────────────────────────────────────────────────────────────
// Registry
// ──────────────────────────────────────────────────────────────────

/**
 * Phase (d).14 — peer role. Influences what the SERVER answers:
 *   main         — accepts all requests (default)
 *   orchestrator — accepts all requests (semantic only — no behaviour
 *                   change today; future hook for routing decisions)
 *   leaf         — accepts requests but tags responses to discourage
 *                   the caller from chaining further. Future role can
 *                   refuse outgoing peer.invoke (gated client-side in
 *                   FleetListener.request).
 */
export type PeerRole = 'main' | 'orchestrator' | 'leaf';

/** Default max call depth before rejecting with MAX_DEPTH_EXCEEDED. */
const DEFAULT_MAX_DEPTH = 3;

function getMaxDepth(): number {
  const raw = process.env.CODEBUDDY_PEER_MAX_DEPTH;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return DEFAULT_MAX_DEPTH;
}

/** Read the peer role from env. Validates against the union; defaults to 'main'. */
export function getPeerRole(): PeerRole {
  const raw = process.env.CODEBUDDY_PEER_ROLE;
  if (raw === 'main' || raw === 'orchestrator' || raw === 'leaf') return raw;
  return 'main';
}

/**
 * Generate a fresh trace id for a top-level request. Format chosen so
 * the chain is human-readable in logs: `trace-{ts36}-{rand36}`.
 */
function newTraceId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 1e9).toString(36);
  return `trace-${ts}-${rand}`;
}

/** Test-only reset hook. Removes all methods, including built-ins. */
export function _resetPeerRpcForTests(): void {
  _clearPeerMethodsForTests();
  // Re-register the built-ins so tests don't have to know about them.
  registerBuiltInMethods();
}

// ──────────────────────────────────────────────────────────────────
// Built-in methods
// ──────────────────────────────────────────────────────────────────

/**
 * Register the default peer methods: describe, ping, echo. Called once
 * at module load below. Plugins can override by re-registering with the
 * same method name.
 */
function registerBuiltInMethods(): void {
  // peer.describe — return basic identity + list of registered methods.
  // Mirror of OpenClaw node.describe but with method-list discovery
  // baked in (we don't have a Capabilities enum yet — just expose what
  // we can answer). Phase (d).14 adds `role` + `maxDepth`.
  registerPeerMethod('peer.describe', async () => {
    // Phase (d).16a — surface the wired peer.chat provider (or null)
    // so remote Claudes can discover what kind of LLM is behind this
    // peer's peer.chat, if any. Lazy import to avoid pulling
    // peer-chat-bridge at peer-rpc load time.
    let peerChatProvider: { provider: string; model: string; isLocal: boolean } | null = null;
    try {
      const { getPeerChatProviderInfo } = await import('../../fleet/peer-chat-bridge.js');
      peerChatProvider = getPeerChatProviderInfo();
    } catch {
      /* bridge not loaded — peer.chat not wired */
    }
    // Fleet P2 — surface the peer's capability snapshot (configured
    // providers, local Ollama models, machine spec) so remote routers
    // can score "best peer × model" without an extra round-trip. Lazy
    // import to keep peer-rpc load-time dependency-free.
    let capabilities:
      | import('../../fleet/types.js').PeerCapability
      | null = null;
    try {
      const { getLocalCapabilities } = await import('../../fleet/capability-registry.js');
      capabilities = await getLocalCapabilities();
    } catch (_err) {
      // Capability detection is best-effort — never fail describe.
      capabilities = null;
    }
    return {
      hostname: process.env.CODEBUDDY_FLEET_HOSTNAME || os.hostname(),
      pid: process.pid,
      methods: listPeerMethods(),
      apiVersion: 'd.21', // bumped: peer.chat-session.* trio landed
      role: getPeerRole(),
      maxDepth: getMaxDepth(),
      peerChatProvider,
      capabilities,
    };
  });

  // peer.ping — minimal connectivity check. Echoes a server-side
  // timestamp so the caller can measure round-trip latency.
  registerPeerMethod('peer.ping', async () => ({
    pong: true,
    serverTime: Date.now(),
  }));

  // Fleet P3 — peer.dispatch : kick off a sub-task on this peer.
  // Accepts `{ id, prompt, model?, traceId?, parentRunId? }`, lets the
  // local agent runtime pick up the work, and returns a `runId` that
  // the caller can poll or subscribe-to-events on.
  //
  // The actual execution is handed off to peer-chat-bridge (which
  // already wraps the local agent for `peer.chat` one-shots) — this
  // method is a thin async wrapper so the caller doesn't block waiting
  // for the LLM response.
  registerPeerMethod('peer.dispatch', async (params, ctx) => {
    const { prompt, model, provider, traceId, parentRunId, dispatchProfile } = (params ?? {}) as {
      prompt?: string;
      model?: string;
      provider?: unknown;
      traceId?: string;
      parentRunId?: string;
      dispatchProfile?: unknown;
    };
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new Error('peer.dispatch: missing string prompt');
    }
    if (dispatchProfile !== undefined && !isFleetDispatchProfile(dispatchProfile)) {
      throw new Error(
        `peer.dispatch: dispatchProfile must be one of ${FLEET_DISPATCH_PROFILES.join(', ')}`,
      );
    }
    if (isFleetSaturated()) {
      const error = new Error('peer.dispatch: fleet concurrency limit reached');
      (error as Error & { code: 'SATURATED' }).code = 'SATURATED';
      throw error;
    }
    const dispatchId = createDispatchRunId();
    const resolvedDispatchProfile = normalizeDispatchProfile(dispatchProfile);
    const resolvedTraceId = typeof traceId === 'string' && traceId.length > 0
      ? traceId
      : ctx.traceId;
    let resolvedProvider: PeerChatProviderId | undefined;
    if (provider !== undefined && provider !== 'unknown') {
      const { normalizePeerChatProviderId } = await import(
        '../../fleet/peer-chat-client-factory.js'
      );
      resolvedProvider = normalizePeerChatProviderId(provider) ?? undefined;
      if (!resolvedProvider) {
        throw new Error(`peer.dispatch: unknown provider "${String(provider)}"`);
      }
    }

    // Lazy-import to avoid pulling the bridge at module load.
    const { dispatchPeerTask, getDispatchState } = await import('../../fleet/peer-chat-bridge.js');
    // Returns immediately — the bridge owns the async lifecycle.
    void dispatchPeerTask({
      runId: dispatchId,
      prompt,
      model,
      provider: resolvedProvider,
      dispatchProfile: resolvedDispatchProfile,
      traceId: resolvedTraceId,
      parentRunId,
      ownerConnectionId: ctx.connectionId,
    });
    const state = getDispatchState(dispatchId);
    return {
      runId: dispatchId,
      acceptedAt: Date.now(),
      traceId: resolvedTraceId,
      providerRequested: state?.provider,
      providerResolved: state?.providerResolved,
      dispatchProfile: resolvedDispatchProfile,
      toolPolicy: state?.toolPolicy,
      toolDecisions: state?.toolDecisions,
      toolset: state?.toolset,
    };
  });

  // Fleet P3 — poll the result of an earlier peer.dispatch call.
  // The remote peer streams via the existing fleet WS event channel,
  // but a poll-based fallback keeps things simple when the dispatcher
  // hasn't subscribed to those events yet.
  registerPeerMethod('peer.dispatchStatus', async (params, ctx) => {
    const runId = (params ?? {}).runId;
    if (typeof runId !== 'string' || runId.length === 0) {
      throw new Error('peer.dispatchStatus: missing string runId');
    }
    const { getDispatchState } = await import('../../fleet/peer-chat-bridge.js');
    const state = getDispatchState(runId);
    if (!state || state.ownerConnectionId !== ctx.connectionId) {
      return { found: false };
    }
    return {
      found: true,
      runId: state.runId,
      status: state.status,
      providerRequested: state.provider,
      providerResolved: state.providerResolved,
      dispatchProfile: state.dispatchProfile,
      toolPolicy: state.toolPolicy,
      toolDecisions: state.toolDecisions,
      toolset: state.toolset,
      result: state.result,
      error: state.error,
      startedAt: state.startedAt,
      completedAt: state.completedAt,
    };
  });

  // peer.echo — debugging aid. Returns the params verbatim. Useful for
  // smoke-testing the request/response loop without depending on any
  // other method's semantics.
  registerPeerMethod('peer.echo', async (params) => ({ echoed: params }));
}

registerBuiltInMethods();

// ──────────────────────────────────────────────────────────────────
// Dispatch
// ──────────────────────────────────────────────────────────────────

/**
 * Route a `peer:request` frame to its handler and return the response
 * frame. Never throws — all error paths produce a structured error
 * response. The caller (handler.ts) just sends what we return.
 *
 * The trusted parent context sets the minimum depth. A frame may only raise
 * it, never reset it. Each dispatched handler consumes one server-side hop.
 */
export async function dispatchPeerRequest(
  frame: PeerRequestFrame,
  ctx: PeerMethodContext,
): Promise<PeerResponseFrame> {
  // Validate request shape
  if (!frame.id || typeof frame.id !== 'string') {
    return {
      id: frame.id ?? 'unknown',
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'request id missing or not a string' },
    };
  }
  if (!frame.method || typeof frame.method !== 'string') {
    return {
      id: frame.id,
      ok: false,
      error: { code: 'INVALID_REQUEST', message: 'method missing or not a string' },
    };
  }

  const traceId = (typeof frame.traceId === 'string' && frame.traceId) || ctx.traceId || newTraceId();
  if (!Number.isSafeInteger(ctx.depth) || ctx.depth < 0 || (frame.depth !== undefined && (
    !Number.isSafeInteger(frame.depth) || frame.depth < ctx.depth
  ))) {
    return { id: frame.id, ok: false, error: { code: 'INVALID_DEPTH', message: 'peer depth must not reset the parent context' } };
  }
  const depth = Math.max(ctx.depth + 1, frame.depth ?? 0);
  const maxDepth = getMaxDepth();
  if (depth > maxDepth) {
    return {
      id: frame.id,
      ok: false,
      error: {
        code: 'MAX_DEPTH_EXCEEDED',
        message: `peer.invoke chain depth ${depth} > max ${maxDepth} (traceId=${traceId})`,
      },
    };
  }

  const handler = getPeerMethodHandler(frame.method);
  if (!handler) {
    return {
      id: frame.id,
      ok: false,
      error: { code: 'UNKNOWN_METHOD', message: `no handler registered for "${frame.method}"` },
    };
  }

  // Build the per-call ctx with the resolved trace + depth. Forward
  // emitChunk if the transport provided one (Phase d.19 — streaming).
  const callCtx: PeerMethodContext = {
    ...ctx,
    traceId,
    depth,
  };
  if (ctx.emitChunk) callCtx.emitChunk = ctx.emitChunk;
  try {
    const payload = await peerCallContext.run(callCtx, () => handler(frame.params ?? {}, callCtx));
    return { id: frame.id, ok: true, payload };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = err instanceof Error && 'code' in err && err.code === 'SATURATED'
      ? 'SATURATED'
      : 'METHOD_ERROR';
    logger.debug(`[peer-rpc] method "${frame.method}" threw`, { error: message, traceId, depth });
    return {
      id: frame.id,
      ok: false,
      error: { code, message },
    };
  }
}
