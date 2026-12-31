/**
 * @vitest-environment jsdom
 *
 * The history drawer is a full-window overlay (backdrop over every view). Real
 * run 21/11 under Xvfb: once opened from the rail, Escape left it in place and
 * it kept intercepting clicks on the rail (Settings unreachable). Every other
 * overlay of the shell closes on Escape; the drawer must too, without
 * stealing Escape from an inline rename (which stops propagation).
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/components/threads/ConversationList', () => ({
  ConversationList: () =>
    React.createElement('input', {
      'data-testid': 'history-rename-input',
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === 'Escape') e.stopPropagation();
      },
    }),
}));

import { useAppStore } from '../src/renderer/store';
import { ConversationHistoryDrawer } from '../src/renderer/components/ConversationHistoryDrawer';

describe('ConversationHistoryDrawer Escape', () => {
  beforeEach(() => {
    act(() => useAppStore.getState().setShowConversationHistory(true));
  });
  afterEach(() => {
    cleanup();
    act(() => useAppStore.getState().setShowConversationHistory(false));
  });

  it('closes on Escape', () => {
    render(React.createElement(ConversationHistoryDrawer));
    expect(screen.getByTestId('conversation-history')).toBeTruthy();
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(useAppStore.getState().showConversationHistory).toBe(false);
    expect(screen.queryByTestId('conversation-history')).toBeNull();
  });

  it('leaves an inline rename to handle its own Escape', () => {
    render(React.createElement(ConversationHistoryDrawer));
    act(() => {
      fireEvent.keyDown(screen.getByTestId('history-rename-input'), { key: 'Escape' });
    });
    expect(useAppStore.getState().showConversationHistory).toBe(true);
  });
});
