/**
 * `bmp.location.*` on `/ws` — the phone shares its last position with the
 * server so the agent can answer "where am I / how do I get home".
 *
 * Opt-in: only wired when `CODEBUDDY_LOCATION_SHARING=true`. The position is
 * kept by `SharedLocationStore` (memory only, one per identity) and reaches the
 * model as a rounded per-turn `<location_context>` block; this bridge never
 * logs coordinates.
 */
import {
  getSharedLocationStore,
  validateLocationUpdate,
  type SharedLocationStore,
} from '../../location/shared-location-store.js';
import { logger } from '../../utils/logger.js';
import {
  registerWebSocketExtension,
  type WebSocketExtensionContext,
  type WebSocketExtensionEnvelope,
} from './handler.js';

export const LOCATION_UPDATE = 'bmp.location.update';
export const LOCATION_STOP = 'bmp.location.stop';
export const LOCATION_ACK = 'bmp.location.ack';
export const LOCATION_STOPPED = 'bmp.location.stopped';
export const LOCATION_REJECTED = 'bmp.location.rejected';

export interface LocationBridgeOptions {
  /** Clock used to validate updates; defaults to Date.now. */
  now?: () => number;
}

function sendResponse(
  context: WebSocketExtensionContext,
  envelope: WebSocketExtensionEnvelope | undefined,
  type: string,
  payload: unknown,
): void {
  const requestId = envelope ? envelope.requestId ?? envelope.id : undefined;
  context.send({
    type,
    ...(requestId ? { requestId } : {}),
    payload,
    timestamp: new Date().toISOString(),
  });
}

/** Same gate as `chat`: an authenticated principal holding `chat` or `admin`. */
function refusal(context: WebSocketExtensionContext): 'unauthorized' | 'forbidden' | undefined {
  const { anonymousRemote, scopes } = context.principal;
  if (anonymousRemote || scopes.length === 0) return 'unauthorized';
  if (!scopes.includes('chat') && !scopes.includes('admin')) return 'forbidden';
  return undefined;
}

/**
 * Register the two message types. Returns an idempotent unwire function that
 * also erases every stored position.
 */
export function wireLocationBridge(
  store: SharedLocationStore = getSharedLocationStore(),
  options: LocationBridgeOptions = {},
): () => void {
  const now = options.now ?? Date.now;
  // Open connections per identity, to tell every one of them when a share ends.
  const listeners = new Map<string, Map<string, WebSocketExtensionContext>>();

  const track = (context: WebSocketExtensionContext): void => {
    const identity = context.principal.id;
    let byConnection = listeners.get(identity);
    if (!byConnection) {
      byConnection = new Map();
      listeners.set(identity, byConnection);
    }
    const isNew = !byConnection.has(context.connectionId);
    byConnection.set(context.connectionId, context);
    if (!isNew) return;
    // Closing the socket does not erase the position: the phone may reconnect
    // within a live share. Only stop, expiry or server shutdown erase it.
    context.onClose(() => {
      const current = listeners.get(identity);
      current?.delete(context.connectionId);
      if (current && current.size === 0) listeners.delete(identity);
    });
  };

  const notifyStopped = (
    identity: string,
    reason: 'user' | 'expired',
    except?: string,
  ): void => {
    for (const [connectionId, context] of listeners.get(identity) ?? []) {
      if (connectionId === except) continue;
      sendResponse(context, undefined, LOCATION_STOPPED, { reason });
    }
  };

  const previousOnExpire = store.onExpire;
  store.onExpire = (identity) => {
    logger.debug('[location-ws] shared position expired', { identity });
    notifyStopped(identity, 'expired');
  };

  const unregisterUpdate = registerWebSocketExtension({
    type: LOCATION_UPDATE,
    handle(context, payload, envelope) {
      const refused = refusal(context);
      if (refused) {
        sendResponse(context, envelope, LOCATION_REJECTED, { reason: refused });
        return;
      }
      const result = validateLocationUpdate(payload, now());
      if (!result.ok) {
        // A refused update leaves any previous valid position untouched.
        logger.debug('[location-ws] update rejected', {
          connectionId: context.connectionId,
          reason: result.reason,
        });
        sendResponse(context, envelope, LOCATION_REJECTED, { reason: result.reason });
        return;
      }
      store.set(context.principal.id, result.location);
      track(context);
      logger.debug('[location-ws] update accepted', {
        connectionId: context.connectionId,
        mode: result.location.mode,
      });
      sendResponse(context, envelope, LOCATION_ACK, {
        capturedAt: new Date(result.location.capturedAt).toISOString(),
        expiresAt: new Date(result.location.expiresAt).toISOString(),
      });
    },
  });

  const unregisterStop = registerWebSocketExtension({
    type: LOCATION_STOP,
    handle(context, _payload, envelope) {
      const refused = refusal(context);
      if (refused) {
        sendResponse(context, envelope, LOCATION_REJECTED, { reason: refused });
        return;
      }
      const identity = context.principal.id;
      store.clear(identity);
      sendResponse(context, envelope, LOCATION_STOPPED, { reason: 'user' });
      notifyStopped(identity, 'user', context.connectionId);
      logger.debug('[location-ws] share stopped', { connectionId: context.connectionId });
    },
  });

  let wired = true;
  return () => {
    if (!wired) return;
    wired = false;
    unregisterUpdate();
    unregisterStop();
    store.clearAll();
    store.onExpire = previousOnExpire;
    listeners.clear();
  };
}
