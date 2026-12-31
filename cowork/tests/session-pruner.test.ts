import { expect, it, vi } from 'vitest';
import { createSessionPruner } from '../src/main/session/session-pruner';

it('rechecks the active session and the database at apply time, returns only confirmed ids', async () => {
  const ids = ['active', 'pin', 'changed', 'renamed', 'archived', 'running', 'gone', 'ok', 'failed', 'throws'];
  const listSessions = () => ids.map(id => ({ id, title: id, pinned: false, archived: false, updatedAt: 1, status: 'idle' }));
  const getSession = (id: string) => id === 'gone' ? null : {
    id, title: id === 'renamed' ? 'new' : id, pinned: id === 'pin', archived: id === 'archived',
    updatedAt: id === 'changed' ? 2 : 1, status: id === 'running' ? 'running' : 'idle',
  };
  const updateSessionSettings = vi.fn((id: string) => {
    if (id === 'throws') throw new Error('test');
    return id !== 'failed';
  });
  const pruner = createSessionPruner(() => ({ listSessions, getSession, updateSessionSettings }), async () => 'active');
  const stale = await pruner.preview({});
  const current = await pruner.preview({});
  await expect(pruner.apply(stale.revision)).rejects.toThrow();
  expect(await pruner.apply(current.revision)).toEqual({ ok: false, archived: 1, archivedIds: ['ok'] });
  expect(updateSessionSettings.mock.calls.map(([id]) => id)).toEqual(['ok', 'failed', 'throws']);
  await expect(pruner.apply(current.revision)).rejects.toThrow();
});

it('does not write when the active conversation cannot be read', async () => {
  const updateSessionSettings = vi.fn(() => true);
  const pruner = createSessionPruner(() => ({
    listSessions: () => [{ id: 'a', updatedAt: 1 }],
    getSession: () => ({ id: 'a', updatedAt: 1 }), updateSessionSettings,
  }), async () => { throw new Error('unavailable'); });
  await expect(pruner.preview({})).rejects.toThrow('unavailable');
  expect(updateSessionSettings).not.toHaveBeenCalled();
});

it('protects the current conversation, remote channels and pending voice missions on both passes', async () => {
  const rows = ['ui', 'remote', 'voice', 'later', 'approval', 'same', 'ok'].map(id => ({
    id, title: id, updatedAt: 1, tags: ['old'],
  }));
  const updateSessionSettings = vi.fn(() => true);
  let later = false;
  const pruner = createSessionPruner(() => ({
    listSessions: () => rows, getSession: id => rows.find(row => row.id === id) ?? null, updateSessionSettings,
  }), async () => 'ui', id => id === 'remote' || (later && id === 'later'), () => [
    { id: 'm', status: later ? 'waiting_approval' : 'planning', title: '', description: '', progress: 0,
      updatedAt: '', events: [{ type: 'voice_background_queued' },
        { type: 'voice_background_session_started', data: { sessionId: later ? 'approval' : 'voice' } }] },
  ]);
  const preview = await pruner.preview({});
  expect.soft(preview.matches.map(row => row.id)).toEqual(['later', 'approval', 'same', 'ok']);
  later = true;
  rows.find(row => row.id === 'same')!.tags.push('changed');
  expect((await pruner.apply(preview.revision)).archivedIds).toEqual(['ok']);
});

it('invalidates an older preview on missing input', async () => {
  const row = { id: 'a', updatedAt: 1 };
  const pruner = createSessionPruner(() => ({
    listSessions: () => [row], getSession: () => row, updateSessionSettings: () => true,
  }), async () => null);
  const old = await pruner.preview({});
  expect((await pruner.preview(undefined)).matches).toEqual([]);
  await expect(pruner.apply(old.revision)).rejects.toThrow();
});

it('rejects a stale concurrent preview and refuses to apply if the window disappears', async () => {
  const row = { id: 'a', updatedAt: 1 };
  const updateSessionSettings = vi.fn(() => true);
  let release!: (value: string | null) => void;
  const active = vi.fn<() => Promise<string | null>>()
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('window unavailable'));
  const pruner = createSessionPruner(() => ({
    listSessions: () => [row], getSession: () => row, updateSessionSettings,
  }), active);
  const old = pruner.preview({});
  const current = await pruner.preview({});
  release(null);
  await expect(old).rejects.toThrow('unavailable');
  await expect(pruner.apply(current.revision)).rejects.toThrow('window unavailable');
  expect(updateSessionSettings).not.toHaveBeenCalled();
});
