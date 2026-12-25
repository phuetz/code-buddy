/**
 * Chasse aux bugs 2026-11-09 — zone flotte-mcp-plugins.
 *
 * Défaut affirmé : `peer.chat-stream` et `peer.chat-session.continue-stream`
 * appellent `client.chatStream` sans passer par `executeCostCappedFleetCall`,
 * donc sans vérification de budget, sans plafond `maxTokens` et sans charge.
 *
 * Ce test affirme le comportement CORRECT (parité avec les variantes non
 * streamées). Les cas témoins sur `peer.chat` / `peer.chat-session.continue`
 * prouvent que le banc sait voir la garde quand elle existe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTestDir } from '../helpers/tmp.js';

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

const providerInfo = { provider: 'openai' as const, model: 'gpt-4o', isLocal: false };

const baseContext: PeerMethodContext = {
  connectionId: 'remote-peer-stream',
  scopes: ['peer:invoke'],
  traceId: '',
  depth: 0,
};

let storeDir: string;
let requestIndex = 0;

function makeClient() {
  const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
  return {
    getCurrentModel: vi.fn(() => 'gpt-4o'),
    chat: vi.fn(async () => ({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage,
    })),
    chatStream: vi.fn(async function* () {
      yield { choices: [{ delta: { content: 'streamed' }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: 'stop' }], usage };
    }),
  };
}

async function dispatch(method: string, params: Record<string, unknown>) {
  requestIndex += 1;
  return dispatchPeerRequest(
    { id: `stream-cap-${requestIndex}`, method, params, traceId: `trace-stream-cap-${requestIndex}` },
    { ...baseContext, emitChunk: () => undefined },
  );
}

beforeEach(() => {
  unwireChatForTests();
  unwireSessionForTests();
  for (const key of ENV_KEYS) delete process.env[key];
  tracker.isWithinBudget.mockReset().mockResolvedValue({ allowed: true, remainingUsd: 0.9 });
  tracker.charge.mockReset().mockResolvedValue(undefined);
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-stream-cap-'));
  _setPeerSessionStoreForTests(new PeerSessionStore({ storeDir }));
});

afterEach(() => {
  unwireChatForTests();
  unwireSessionForTests();
  resetPeerSessionStore();
  for (const key of ENV_KEYS) delete process.env[key];
  removeTestDir(storeDir);
});

describe('peer.chat-stream respecte le plafond de coût de la flotte', () => {
  it('témoin : peer.chat est refusé quand le budget est épuisé', async () => {
    process.env.CODEBUDDY_FLEET_MAX_DAILY_USD = '0';
    tracker.isWithinBudget.mockResolvedValue({ allowed: false, reason: 'Daily cap reached' });
    const client = makeClient();
    wirePeerChatBridge(() => client as never, providerInfo);

    const response = await dispatch('peer.chat', { prompt: 'p', maxTokens: 999_999 });

    expect(response.ok).toBe(false);
    expect(response.error?.message).toContain('FLEET_BUDGET_EXCEEDED');
    expect(client.chat).not.toHaveBeenCalled();
  });

  it('peer.chat-stream est refusé avec FLEET_BUDGET_EXCEEDED, sans appeler le LLM', async () => {
    process.env.CODEBUDDY_FLEET_MAX_DAILY_USD = '0';
    tracker.isWithinBudget.mockResolvedValue({ allowed: false, reason: 'Daily cap reached' });
    const client = makeClient();
    wirePeerChatBridge(() => client as never, providerInfo);

    const response = await dispatch('peer.chat-stream', { prompt: 'p', maxTokens: 999_999 });

    expect({ ok: response.ok, error: response.error?.message }).toMatchObject({
      ok: false,
      error: expect.stringContaining('FLEET_BUDGET_EXCEEDED'),
    });
    expect(tracker.isWithinBudget).toHaveBeenCalled();
    expect(client.chatStream).not.toHaveBeenCalled();
  });

  it('peer.chat-stream autorisé : maxTokens plafonné et coût imputé', async () => {
    process.env.CODEBUDDY_FLEET_MAX_TOKENS_PER_CALL = '512';
    const client = makeClient();
    wirePeerChatBridge(() => client as never, providerInfo);

    const response = await dispatch('peer.chat-stream', {
      prompt: 'p',
      model: 'gpt-4o',
      maxTokens: 999_999,
    });

    expect(response.ok).toBe(true);
    expect(client.chatStream).toHaveBeenCalledTimes(1);
    expect(client.chatStream.mock.calls[0]?.[2]).toMatchObject({ model: 'gpt-4o', maxTokens: 512 });
    expect(tracker.charge).toHaveBeenCalledTimes(1);
  });
});

describe('peer.chat-session.continue-stream respecte le plafond de coût de la flotte', () => {
  it('témoin : peer.chat-session.continue est refusé quand le budget est épuisé', async () => {
    const client = makeClient();
    await wirePeerSessionBridge(() => client as never, providerInfo);
    const started = await dispatch('peer.chat-session.start', { model: 'gpt-4o' });
    const sessionId = (started.payload as { sessionId: string }).sessionId;
    process.env.CODEBUDDY_FLEET_MAX_DAILY_USD = '0';
    tracker.isWithinBudget.mockResolvedValue({ allowed: false, reason: 'Daily cap reached' });

    const response = await dispatch('peer.chat-session.continue', {
      sessionId,
      prompt: 'p',
      maxTokens: 999_999,
    });

    expect(response.ok).toBe(false);
    expect(response.error?.message).toContain('FLEET_BUDGET_EXCEEDED');
    expect(client.chat).not.toHaveBeenCalled();
  });

  it('peer.chat-session.continue-stream est refusé avec FLEET_BUDGET_EXCEEDED, sans appeler le LLM', async () => {
    const client = makeClient();
    await wirePeerSessionBridge(() => client as never, providerInfo);
    const started = await dispatch('peer.chat-session.start', { model: 'gpt-4o' });
    const sessionId = (started.payload as { sessionId: string }).sessionId;
    process.env.CODEBUDDY_FLEET_MAX_DAILY_USD = '0';
    tracker.isWithinBudget.mockResolvedValue({ allowed: false, reason: 'Daily cap reached' });

    const response = await dispatch('peer.chat-session.continue-stream', {
      sessionId,
      prompt: 'p',
      maxTokens: 999_999,
    });

    expect({ ok: response.ok, error: response.error?.message }).toMatchObject({
      ok: false,
      error: expect.stringContaining('FLEET_BUDGET_EXCEEDED'),
    });
    expect(tracker.isWithinBudget).toHaveBeenCalled();
    expect(client.chatStream).not.toHaveBeenCalled();
  });

  it('peer.chat-session.continue-stream autorisé : maxTokens plafonné et coût imputé', async () => {
    process.env.CODEBUDDY_FLEET_MAX_TOKENS_PER_CALL = '256';
    const client = makeClient();
    await wirePeerSessionBridge(() => client as never, providerInfo);
    const started = await dispatch('peer.chat-session.start', { model: 'gpt-4o' });
    const sessionId = (started.payload as { sessionId: string }).sessionId;

    const response = await dispatch('peer.chat-session.continue-stream', {
      sessionId,
      prompt: 'p',
      maxTokens: 999_999,
    });

    expect(response.ok).toBe(true);
    expect(client.chatStream).toHaveBeenCalledTimes(1);
    expect(client.chatStream.mock.calls[0]?.[2]).toMatchObject({ model: 'gpt-4o', maxTokens: 256 });
    expect(tracker.charge).toHaveBeenCalledTimes(1);
  });
});
