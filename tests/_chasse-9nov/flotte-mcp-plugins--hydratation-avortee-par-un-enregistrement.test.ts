/**
 * Chasse aux bogues du 2026-11-09 — zone flotte-mcp-plugins.
 *
 * Un enregistrement de session JSON valide mais mal formé (objet sans
 * `messages` ni `lastUsedAt`) ne doit pas empêcher la réhydratation des
 * sessions valides voisines au démarrage (`wirePeerSessionBridge`), ni au
 * démarrage suivant. Le commentaire de `PeerSessionStore.loadAll` promet
 * qu'« a single corrupt entry doesn't break boot ».
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/server/websocket/fleet-bridge.js', () => ({
  broadcastChatSessionStart: vi.fn(),
  broadcastChatSessionTurn: vi.fn(),
  broadcastChatSessionEnd: vi.fn(),
  broadcastChatSessionGoal: vi.fn(),
}));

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
import { logger } from '../../src/utils/logger.js';

let storeDir: string;

beforeEach(() => {
  _unwireForTests();
  storeDir = makeTmpDir('chasse-9nov-peer-hydrate-');
  _setPeerSessionStoreForTests(new PeerSessionStore({ storeDir }));
});

afterEach(() => {
  _unwireForTests();
  resetPeerSessionStore();
  vi.restoreAllMocks();
  removeTestDir(storeDir);
});

function writeValid(sessionId: string, now: number): void {
  fs.writeFileSync(
    path.join(storeDir, `${sessionId}.json`),
    JSON.stringify({
      sessionId,
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1' },
      ],
      createdAt: now - 1_000,
      lastUsedAt: now - 1_000,
    }),
  );
}

describe('peer-session-bridge — hydratation face à un enregistrement mal formé', () => {
  it('réhydrate les sessions valides malgré un objet sans messages, à chaque démarrage', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const now = Date.now();
    fs.writeFileSync(path.join(storeDir, 'sess_a.json'), JSON.stringify({ sessionId: 'sess_a' }));
    writeValid('sess_b', now);
    writeValid('sess_c', now);
    writeValid('sess_d', now);

    await wirePeerSessionBridge(() => null);
    const firstBoot = _listSessionsForTests().map((s) => s.sessionId).sort();
    const firstWarnings = JSON.stringify(warn.mock.calls);
    expect(firstBoot, `premier démarrage — avertissements : ${firstWarnings}`).toEqual([
      'sess_b',
      'sess_c',
      'sess_d',
    ]);

    // Démarrage suivant : même dossier, mémoire vidée.
    _unwireForTests();
    await wirePeerSessionBridge(() => null);
    const secondBoot = _listSessionsForTests().map((s) => s.sessionId).sort();
    expect(secondBoot, `second démarrage — avertissements : ${JSON.stringify(warn.mock.calls)}`).toEqual([
      'sess_b',
      'sess_c',
      'sess_d',
    ]);
  });
});
