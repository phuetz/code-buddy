import { describe, expect, it } from 'vitest';
import { initializeDatabase } from '../../src/database/database-manager.js';
import { getSessionRepository } from '../../src/database/repositories/session-repository.js';
import { SessionStore } from '../../src/persistence/session-store.js';

describe('a deleted session is gone from search', () => {
  async function saved(word: string) {
    await initializeDatabase();
    const store = new SessionStore();
    const session = await store.createSession(`probe ${word}`);
    await store.addMessageToCurrentSession({ type: 'user', content: `${word} please`, timestamp: new Date() });
    store['currentSessionId'] = null;
    expect(await store.searchSessions(word)).toHaveLength(1);
    return { store, id: session.id };
  }

  it('after deleteSession', async () => {
    const { store, id } = await saved('zebraquartz');
    expect(await store.deleteSession(id)).toBe(true);
    expect(await store.searchSessions('zebraquartz')).toEqual([]);
    expect(getSessionRepository().getSessionById(id)).toBeFalsy();
  });

  it('after retention pruning', async () => {
    const { store, id } = await saved('yakbasalt');
    const later = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    expect(await store.pruneSessionsOlderThan(1, later)).toContain(id);
    expect(await store.searchSessions('yakbasalt')).toEqual([]);
  });
});
