/**
 * peer.dispatch must ignore a client-chosen id and show the result
 * only to the connection that queued it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _unwireForTests,
  getDispatchState,
  wirePeerChatBridge,
} from '../../src/fleet/peer-chat-bridge.js';
import { _resetFleetLoadForTests } from '../../src/fleet/fleet-load.js';
import {
  _resetPeerRpcForTests,
  DISPATCH_RUN_ID_PREFIX,
  dispatchPeerRequest,
  type PeerMethodContext,
} from '../../src/server/websocket/peer-rpc.js';

const owner: PeerMethodContext = {
  connectionId: 'ws_owner',
  scopes: ['peer:invoke'],
  traceId: 'trace-owner',
  depth: 0,
};

const stranger: PeerMethodContext = {
  connectionId: 'ws_stranger',
  scopes: ['peer:invoke'],
  traceId: 'trace-stranger',
  depth: 0,
};

describe('peer.dispatch server id and owner', () => {
  beforeEach(() => {
    _unwireForTests();
    _resetPeerRpcForTests();
    _resetFleetLoadForTests();
    wirePeerChatBridge(() => ({
      chat: vi.fn(async () => ({
        choices: [{ message: { role: 'assistant', content: 'secret answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })),
    }) as never);
  });

  it('does not store the id chosen by the client', async () => {
    const accepted = await dispatchPeerRequest(
      {
        id: 'frame-dispatch',
        method: 'peer.dispatch',
        params: { id: 'client-chosen-id', prompt: 'secret prompt' },
      },
      owner,
    );
    expect(accepted.ok).toBe(true);
    const runId = (accepted.payload as { runId?: string }).runId;
    expect(runId).toEqual(expect.any(String));
    expect(runId).not.toBe('client-chosen-id');
    expect(runId?.startsWith(DISPATCH_RUN_ID_PREFIX)).toBe(true);
    expect(DISPATCH_RUN_ID_PREFIX).toBe('disp_');
    expect(getDispatchState('client-chosen-id')).toBeNull();
  });

  it('hides dispatch status from another connection', async () => {
    const accepted = await dispatchPeerRequest(
      {
        id: 'frame-dispatch-2',
        method: 'peer.dispatch',
        params: { id: 'client-chosen-id', prompt: 'secret prompt' },
      },
      owner,
    );
    const runId = (accepted.payload as { runId: string }).runId;
    const hidden = await dispatchPeerRequest(
      {
        id: 'frame-status-stranger',
        method: 'peer.dispatchStatus',
        params: { runId },
      },
      stranger,
    );
    expect(hidden.payload).toEqual({ found: false });

    const visible = await dispatchPeerRequest(
      {
        id: 'frame-status-owner',
        method: 'peer.dispatchStatus',
        params: { runId },
      },
      owner,
    );
    expect(visible.payload).toMatchObject({ found: true, runId });
  });
});
