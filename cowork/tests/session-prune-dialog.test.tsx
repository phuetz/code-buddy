// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionPruneDialog } from '../src/renderer/components/SessionPruneDialog';
import { useAppStore } from '../src/renderer/store';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({ showSessionPrune: false, sessions: [], activeSessionId: null });
});

it('requires explicit zero for all ages and invalidates a previous preview', async () => {
  useAppStore.setState({ showSessionPrune: true });
  const preview = vi.fn(async () => ({ matches: [{ id: 'a', title: 'A', updatedAt: 1 }], ageSpan: null }));
  vi.stubGlobal('electronAPI', { sessionPrune: { preview } });
  render(<SessionPruneDialog />);
  const days = screen.getByTestId('prune-days');
  const button = screen.getByTestId('prune-preview') as HTMLButtonElement;
  fireEvent.change(days, { target: { value: '0' } });
  fireEvent.click(button);
  await screen.findByTestId('prune-apply');
  for (const value of ['-2', '']) {
    fireEvent.change(days, { target: { value } });
    expect(button.disabled).toBe(true);
    expect(screen.queryByTestId('prune-apply')).toBeNull();
  }
});

const sessions = ['a', 'b'].map(id => ({
  id, title: id, updatedAt: 1, createdAt: 1, status: 'idle' as const,
  memoryEnabled: false, mountedPaths: [], allowedTools: [],
}));
const preview = async () => ({ matches: sessions, ageSpan: null, revision: 1 });

function open(api: unknown) {
  useAppStore.setState({ showSessionPrune: true, sessions });
  vi.stubGlobal('electronAPI', { sessionPrune: api });
  render(<SessionPruneDialog />);
  fireEvent.click(screen.getByTestId('prune-preview'));
}

it.each(['close', 'active', 'pin'])('invalidates an old preview on %s', async change => {
  open({ preview });
  await screen.findByTestId('prune-apply');
  act(() => {
    if (change === 'close') useAppStore.setState({ showSessionPrune: false });
    if (change === 'active') useAppStore.setState({ activeSessionId: 'b' });
    if (change === 'pin') useAppStore.getState().updateSession('a', { pinned: true });
  });
  act(() => useAppStore.setState({ showSessionPrune: true }));
  expect(screen.queryByTestId('prune-apply')).toBeNull();
});

it('ignores a preview that arrives after closing', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof preview>>>();
  open({ preview: () => pending.promise });
  act(() => useAppStore.setState({ showSessionPrune: false }));
  await act(async () => pending.resolve(await preview()));
  act(() => useAppStore.setState({ showSessionPrune: true }));
  expect(screen.queryByTestId('prune-apply')).toBeNull();
});

it.each([undefined, { preview: async () => { throw new Error('test'); } }])('reports unavailable previews', async api => {
  open(api);
  await screen.findByRole('alert');
  expect((screen.getByTestId('prune-preview') as HTMLButtonElement).disabled).toBe(false);
});

it.each([false, true])('reports incomplete archive writes (throws %s)', async throws => {
  open({ preview, apply: async () => {
    if (throws) throw new Error('test');
    return { ok: false, archived: 1, archivedIds: ['b'] };
  } });
  fireEvent.click(await screen.findByTestId('prune-apply'));
  await screen.findByRole('alert');
  expect(screen.queryByTestId('prune-done')).toBeNull();
  expect(useAppStore.getState().sessions.filter(s => s.archived).map(s => s.id)).toEqual(throws ? [] : ['b']);
});

it('shows success only for confirmed writes', async () => {
  open({ preview, apply: async () => ({ ok: true, archived: 2, archivedIds: ['a', 'b'] }) });
  fireEvent.click(await screen.findByTestId('prune-apply'));
  await screen.findByTestId('prune-done');
  expect(useAppStore.getState().sessions.every(s => s.archived)).toBe(true);
});

it.each([
  ['en', 'Clean up sessions', 'Archive 2 sessions', 'Some sessions could not be archived'],
  ['fr', 'Nettoyer les sessions', 'Archiver 2 sessions', 'Certaines sessions n’ont pas pu être archivées'],
])('translates the preview and errors in %s', async (language, title, action, error) => {
  const { default: i18n } = await import('../src/renderer/i18n/config');
  await i18n.changeLanguage(language);
  open({ preview, apply: async () => ({ ok: false, archived: 0, archivedIds: [] }) });
  expect(screen.getByText(title)).toBeTruthy();
  fireEvent.click(await screen.findByText(action));
  expect((await screen.findByRole('alert')).textContent).toContain(error);
  expect(useAppStore.getState().sessions.some(s => s.archived)).toBe(false);
});
