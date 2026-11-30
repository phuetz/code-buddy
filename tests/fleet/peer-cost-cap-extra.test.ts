import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const tracker = vi.hoisted(() => ({
  isWithinBudget: vi.fn(),
  charge: vi.fn(),
}));

vi.mock('../../src/fleet/cost-tracker.js', () => ({
  DEFAULT_BUDGET: { maxDailyUsd: 5, maxSagaUsd: 1 },
  getCostTracker: () => tracker,
}));

import {
  dispatchPeerRequest,
  type PeerMethodContext,
} from '../../src/server/websocket/peer-rpc.js';
import {
  _unwireForTests as unwireChatForTests,
  getDispatchState,
  wirePeerChatBridge,
} from '../../src/fleet/peer-chat-bridge.js';
import {
  _unwireForTests as unwireSessionForTests,
  wirePeerSessionBridge,
} from '../../src/fleet/peer-session-bridge.js';
import {
  PeerSessionStore,
  _setPeerSessionStoreForTests,
  resetPeerSessionStore,
} from '../../src/fleet/peer-session-store.js';

const ENV_KEYS = [
  'CODEBUDDY_FLEET_MAX_TOKENS_PER_CALL',
  'CODEBUDDY_FLEET_MAX_DAILY_USD',
  'CODEBUDDY_FLEET_MAX_SAGA_USD',
] as const;

const providerInfo = {
  provider: 'openai' as const,
  model: 'gpt-4o',
  isLocal: false,
};

const baseContext: PeerMethodContext = {
  connectionId: 'remote-peer-1',
  scopes: ['peer:invoke'],
  traceId: '',
  depth: 0,
};

let storeDir: string;
let requestIndex = 0;

function makeClient(usage = {
  prompt_tokens: 120,
  completion_tokens: 30,
  total_tokens: 150,
}) {
  return {
    getCurrentModel: vi.fn(() => 'gpt-4o'),
    chat: vi.fn(async () => ({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage,
    })),
    chatStream: vi.fn(async function* stream() {
      yield {
        choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
        usage,
      };
    }),
  };
}

async function dispatch(method: string, params: Record<string, unknown>) {
  requestIndex += 1;
  return dispatchPeerRequest(
    {
      id: `cost-cap-${requestIndex}`,
      method,
      params,
      traceId: `trace-cost-cap-${requestIndex}`,
    },
    baseContext,
  );
}

beforeEach(() => {
  unwireChatForTests();
  unwireSessionForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  tracker.isWithinBudget.mockReset().mockResolvedValue({
    allowed: true,
    remainingUsd: 0.9,
  });
  tracker.charge.mockReset().mockResolvedValue(undefined);
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-cost-cap-'));
  _setPeerSessionStoreForTests(new PeerSessionStore({ storeDir }));
});

afterEach(() => {
  unwireChatForTests();
  unwireSessionForTests();
  resetPeerSessionStore();
  for (const key of ENV_KEYS) delete process.env[key];
  fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('fleet cost cap additional cases', () => {
  it('records a conservative charge when a stream fails after emitting content', async () => {
    const client = makeClient();
    client.chatStream.mockImplementationOnce(async function* () {
      yield { choices: [{ delta: { content: 'partial' }, finish_reason: null }], usage: undefined } as never;
      throw new Error('stream interrupted');
    });
    wirePeerChatBridge(() => client as never, providerInfo);

    const response = await dispatch('peer.chat-stream', { prompt: 'partial', model: 'gpt-4o' });

    expect(response.ok).toBe(false);
    expect(response.error?.message).toContain('stream interrupted');
    expect(tracker.charge).toHaveBeenCalledWith(expect.objectContaining({
      peerId: 'remote-peer-1', tokensOut: 4096,
    }));
  });

  it('charges returned usage for an allowed streamed session turn', async () => {
    const client = makeClient({ prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 });
    await wirePeerSessionBridge(() => client as never, providerInfo);
    const started = await dispatch('peer.chat-session.start', { model: 'gpt-4o' });
    const sessionId = (started.payload as { sessionId: string }).sessionId;

    const response = await dispatch('peer.chat-session.continue-stream', { sessionId, prompt: 'allowed' });

    expect(response.ok).toBe(true);
    expect(tracker.charge).toHaveBeenCalledWith(expect.objectContaining({
      peerId: 'remote-peer-1', runId: sessionId, tokensIn: 40, tokensOut: 8,
    }));
  });

  it('charges returned usage after an allowed background call', async () => {
    const client = makeClient({ prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 });
    wirePeerChatBridge(() => client as never, providerInfo);
    const accepted = await dispatch('peer.dispatch', { prompt: 'allowed dispatch', model: 'gpt-4o' });
    const runId = (accepted.payload as { runId: string }).runId;

    await vi.waitFor(() => expect(getDispatchState(runId)?.status).toBe('completed'));
    expect(tracker.charge).toHaveBeenCalledWith(expect.objectContaining({
      peerId: 'remote-peer-1', runId, tokensIn: 40, tokensOut: 8,
    }));
  });
});
