// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BookmarksPanel } from '../src/renderer/components/BookmarksPanel';
import { MessageCard } from '../src/renderer/components/MessageCard';
import { useAppStore } from '../src/renderer/store';

vi.mock('../src/renderer/utils/i18n-format', () => ({ formatAppDateTime: () => 'date' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../src/renderer/components/message/ContentBlockView', () => ({ ContentBlockView: () => null }));
vi.mock('../src/renderer/components/ScreenHelpButton', () => ({ ScreenHelpButton: () => null }));

beforeEach(() => {
  useAppStore.setState({ activeSessionId: 's', bookmarkedMessageIds: new Set(['m']), showBookmarksPanel: true });
  vi.stubGlobal('electronAPI', {
    bookmarks: {
      list: async () => [{ id: 1, sessionId: 's', messageId: 'm', preview: 'demo', createdAt: 1 }],
      toggle: async () => ({ bookmarked: false, error: 'bookmark_write_failed' }),
      remove: async () => ({ success: false }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAppStore.setState({ activeSessionId: null, bookmarkedMessageIds: new Set(), showBookmarksPanel: false });
});

it('keeps the star after a rejected toggle', async () => {
  render(<MessageCard message={{
    id: 'm', sessionId: 's', role: 'user', timestamp: 1, content: [{ type: 'text', text: 'demo' }],
  }} />);
  fireEvent.click(screen.getByTitle('bookmarks.remove'));
  await screen.findByRole('alert');
  expect(useAppStore.getState().bookmarkedMessageIds.has('m')).toBe(true);
});

it('keeps the bookmark after a failed panel removal', async () => {
  render(<BookmarksPanel />);
  fireEvent.click(await screen.findByTestId('bookmark-remove-1'));
  await screen.findByRole('alert');
  expect(screen.getByText('demo')).toBeTruthy();
  expect(useAppStore.getState().bookmarkedMessageIds.has('m')).toBe(true);
});

it('hides the bookmark until the response is final', () => {
  render(<MessageCard isStreaming message={{
    id: 'partial-1', sessionId: 's', role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'draft' }],
  }} />);
  expect(screen.queryByTitle('bookmarks.add')).toBeNull();
});

it('uses the latest text when a message keeps its id', async () => {
  const toggle = vi.fn(async () => ({ bookmarked: true, error: 'test' }));
  vi.stubGlobal('electronAPI', { bookmarks: { toggle } });
  const card = (text: string) => <MessageCard message={{
    id: 'm', sessionId: 's', role: 'assistant', timestamp: 1, content: [{ type: 'text', text }],
  }} />;
  const { rerender } = render(card('draft'));
  rerender(card('final'));
  fireEvent.click(screen.getByTitle('bookmarks.remove'));
  await screen.findByRole('alert');
  expect(toggle).toHaveBeenCalledWith(expect.objectContaining({ preview: 'final' }));
});

it('serializes bookmark clicks and ignores the response after a session change', async () => {
  const pending = Promise.withResolvers<{ bookmarked: boolean }>();
  const toggle = vi.fn(() => pending.promise);
  vi.stubGlobal('electronAPI', { bookmarks: { toggle } });
  render(<MessageCard message={{ id: 'm', sessionId: 's', role: 'user', timestamp: 1, content: [] }} />);
  const button = screen.getByTitle('bookmarks.remove');
  fireEvent.click(button);
  fireEvent.click(button);
  expect.soft(toggle).toHaveBeenCalledOnce();
  expect.soft(toggle).toHaveBeenCalledWith(expect.objectContaining({ preview: 'bookmarks.userMessage' }));
  act(() => useAppStore.setState({ activeSessionId: 'next', bookmarkedMessageIds: new Set(['m']) }));
  await act(async () => pending.resolve({ bookmarked: false }));
  expect(useAppStore.getState().bookmarkedMessageIds.has('m')).toBe(true);
});

it('hides the bookmark on a streaming user card', () => {
  render(<MessageCard isStreaming message={{ id: 'm', sessionId: 's', role: 'user', timestamp: 1, content: [] }} />);
  expect(screen.queryByTitle('bookmarks.remove')).toBeNull();
});

it.each(['text', 'thinking'])('renders an empty response for a malformed %s block', type => {
  render(<MessageCard message={{
    id: 'm', sessionId: 's', role: 'assistant', timestamp: 1, content: [{ type } as never],
  }} />);
  expect(screen.getByText('messageCard.emptyResponse')).toBeTruthy();
});
