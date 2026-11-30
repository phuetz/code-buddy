import { AsyncLocalStorage } from 'node:async_hooks';

export const peerCallContext = new AsyncLocalStorage<{ traceId: string; depth: number }>();

/** A handler cannot reset the chain when it issues another RPC. */
export function outgoingPeerContext(options: { traceId?: string; depth?: number }) {
  const parent = peerCallContext.getStore();
  if (!parent) return options;
  const depth = parent.depth + 1;
  if (options.depth !== undefined && options.depth < depth) {
    throw new Error('INVALID_DEPTH: outgoing peer depth would reset the active chain');
  }
  return { traceId: parent.traceId, depth: Math.max(depth, options.depth ?? depth) };
}
