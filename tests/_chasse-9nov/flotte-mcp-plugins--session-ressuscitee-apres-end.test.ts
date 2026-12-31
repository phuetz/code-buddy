/**
 * Chasse aux bugs 2026-11-09 — zone flotte-mcp-plugins.
 *
 * Défaut affirmé : un tour `continue` (ou `continue-stream`) en vol réécrit
 * sur disque une session déjà fermée par `peer.chat-session.end` (ou purgée
 * par le TTL), parce que `end` n'est pas sérialisé dans `session.pending` et
 * que le `save(snapshot(session))` de fin de tour ne vérifie pas que la
 * session est toujours dans la Map. Ces tests affirment le comportement
 * CORRECT : après `end` (ou purge), aucun fichier ne subsiste et la session
 * n'est pas réhydratée au redémarrage.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  dispatchPeerRequest,
  type PeerMethodContext,
} from '../../src/server/websocket/peer-rpc.js';
import {
  _listSessionsForTests,
  _unwireForTests,
  wirePeerSessionBridge,
} from '../../src/fleet/peer-session-bridge.js';
import {
  PeerSessionStore,
  _setPeerSessionStoreForTests,
  resetPeerSessionStore,
} from '../../src/fleet/peer-session-store.js';
import { removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/server/websocket/fleet-bridge.js', () => ({
  broadcastChatSessionStart: vi.fn(),
  broadcastChatSessionTurn: vi.fn(),
  broadcastChatSessionEnd: vi.fn(),
  broadcastChatSessionGoal: vi.fn(),
}));

let storeTmpDir: string;

beforeEach(() => {
  _unwireForTests();
  storeTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-session-ressuscitee-'));
  _setPeerSessionStoreForTests(new PeerSessionStore({ storeDir: storeTmpDir }));
});

afterEach(async () => {
  _unwireForTests();
  resetPeerSessionStore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await removeTestDir(storeTmpDir);
});

const ctx = (): PeerMethodContext => ({
  connectionId: 'test-conn',
  scopes: ['peer:invoke'],
  traceId: '',
  depth: 0,
});

function dispatch(method: string, params: Record<string, unknown>) {
  return dispatchPeerRequest(
    { id: `req-${Math.random().toString(36).slice(2, 10)}`, method, params },
    ctx(),
  );
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Client whose `chat()` signals its start, then waits for `release`. */
function makeHeldChatClient() {
  const started = deferred();
  const release = deferred();
  const client = {
    chat: vi.fn(async () => {
      started.resolve();
      await release.promise;
      return {
        choices: [{ message: { content: 'reponse du tour en vol' }, finish_reason: 'stop' }],
        usage: { total_tokens: 5, prompt_tokens: 2, completion_tokens: 3 },
      };
    }),
  };
  return { client, started, release };
}

/** Client whose `chatStream()` signals its start, then waits for `release`. */
function makeHeldStreamClient() {
  const started = deferred();
  const release = deferred();
  const client = {
    chat: vi.fn(),
    chatStream: vi.fn(async function* () {
      started.resolve();
      await release.promise;
      yield { choices: [{ delta: { content: 'reponse streamee' }, finish_reason: 'stop' }] };
    }),
  };
  return { client, started, release };
}

function listJsonFiles(): string[] {
  return fs.readdirSync(storeTmpDir).filter((f) => f.endsWith('.json'));
}

describe('peer.chat-session — une session fermée ne doit pas ressusciter', () => {
  it('continue en vol puis end : aucun fichier de session ne réapparaît', async () => {
    const { client, started, release } = makeHeldChatClient();
    await wirePeerSessionBridge(() => client as never);

    const startRes = await dispatch('peer.chat-session.start', {});
    const sessionId = (startRes.payload as { sessionId: string }).sessionId;
    const file = path.join(storeTmpDir, `${sessionId}.json`);

    const inFlight = dispatch('peer.chat-session.continue', {
      sessionId,
      prompt: 'secret conversation',
    });
    await started.promise;

    const endRes = await dispatch('peer.chat-session.end', { sessionId });
    expect((endRes.payload as { closed: boolean }).closed).toBe(true);
    expect(fs.existsSync(file)).toBe(false);

    release.resolve();
    await inFlight;

    expect(
      listJsonFiles(),
      'le tour en vol a réécrit la session fermée sur disque',
    ).toEqual([]);
  });

  it('continue-stream en vol puis end : aucun fichier de session ne réapparaît', async () => {
    const { client, started, release } = makeHeldStreamClient();
    await wirePeerSessionBridge(() => client as never);

    const startRes = await dispatch('peer.chat-session.start', {});
    const sessionId = (startRes.payload as { sessionId: string }).sessionId;

    const inFlight = dispatch('peer.chat-session.continue-stream', {
      sessionId,
      prompt: 'secret conversation',
    });
    await started.promise;

    const endRes = await dispatch('peer.chat-session.end', { sessionId });
    expect((endRes.payload as { closed: boolean }).closed).toBe(true);

    release.resolve();
    await inFlight;

    expect(
      listJsonFiles(),
      'le tour streamé en vol a réécrit la session fermée sur disque',
    ).toEqual([]);
  });

  it('après end et redémarrage dans le TTL, la session fermée n’est pas réhydratée', async () => {
    const { client, started, release } = makeHeldChatClient();
    await wirePeerSessionBridge(() => client as never);

    const startRes = await dispatch('peer.chat-session.start', {});
    const sessionId = (startRes.payload as { sessionId: string }).sessionId;

    const inFlight = dispatch('peer.chat-session.continue', {
      sessionId,
      prompt: 'secret conversation',
    });
    await started.promise;
    await dispatch('peer.chat-session.end', { sessionId });
    release.resolve();
    await inFlight;

    // Simule un redémarrage du serveur : mémoire vidée, pont recâblé.
    _unwireForTests();
    await wirePeerSessionBridge(() => client as never);

    expect(
      _listSessionsForTests().map((s) => s.sessionId),
      'la session fermée par end revient au redémarrage',
    ).not.toContain(sessionId);
  });

  it('continue en vol puis purge TTL : la session purgée n’est pas réécrite', async () => {
    vi.stubEnv('CODEBUDDY_PEER_SESSION_IDLE_MS', '1000');
    let clock = 1_000_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);

    const { client, started, release } = makeHeldChatClient();
    await wirePeerSessionBridge(() => client as never);

    const startRes = await dispatch('peer.chat-session.start', {});
    const sessionId = (startRes.payload as { sessionId: string }).sessionId;

    const inFlight = dispatch('peer.chat-session.continue', {
      sessionId,
      prompt: 'secret conversation',
    });
    await started.promise;

    // Tour long : le TTL s'écoule pendant l'appel LLM, puis un list purge.
    clock += 5_000;
    const listRes = await dispatch('peer.chat-session.list', {});
    expect((listRes.payload as { count: number }).count).toBe(0);
    expect(listJsonFiles()).toEqual([]);

    release.resolve();
    await inFlight;

    expect(
      listJsonFiles(),
      'le tour en vol a réécrit la session purgée par le TTL',
    ).toEqual([]);
  });
});
