/**
 * Live WebSocket connection table.
 *
 * Owned here so mobile status can read counters without importing the handler
 * (that import closed handler → mobile → status → handler).
 */

import type { WebSocket } from 'ws';
import type { ConnectionState } from './handler.js';

export const connections = new Map<WebSocket, ConnectionState>();

/**
 * Get connection stats. `totalBroadcastsDropped` is the cross-client sum
 * of broadcast() calls skipped due to backpressure since the affected
 * connections opened (Phase (d).7).
 */
export function getConnectionStats(): {
  total: number;
  authenticated: number;
  streaming: number;
  totalBroadcastsDropped: number;
} {
  let authenticated = 0;
  let streaming = 0;
  let totalBroadcastsDropped = 0;

  for (const state of connections.values()) {
    if (state.authenticated) authenticated++;
    if (state.streaming) streaming++;
    totalBroadcastsDropped += state.droppedBroadcasts;
  }

  return { total: connections.size, authenticated, streaming, totalBroadcastsDropped };
}
