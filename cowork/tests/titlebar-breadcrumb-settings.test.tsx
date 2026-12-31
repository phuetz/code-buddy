/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { Titlebar } from '../src/renderer/components/Titlebar';

// Essai réel du 21/11, point 8 : Paramètres ouverts depuis la Flotte, le fil
// d'Ariane affichait encore « Flotte ».
beforeEach(async () => {
  await i18n.changeLanguage('fr');
  window.electronAPI = {
    platform: 'linux', window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() },
    presence: { list: vi.fn(async () => []) },
    runner: { status: vi.fn(async () => ({ runner: 'engine', engineReady: true, bootError: null })) },
    server: { status: vi.fn(async () => ({ running: false })) },
    permission: { setMode: vi.fn(async () => true) },
    session: { updateSettings: vi.fn(async () => true) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({ newShellEnabled: true, sessions: [], activeSessionId: null, openTabs: [], permissionMode: 'default', primaryView: 'fleet', showSettings: false, showGlobalSearch: false, showNotificationCenter: false });
});
afterEach(cleanup);

function breadcrumb(): HTMLElement {
  return screen.getByRole('navigation', { name: i18n.t('shell.topbar.breadcrumb') });
}

it('shows Settings, not the destination underneath, while Settings are open', async () => {
  await act(async () => render(<Titlebar />));
  expect(within(breadcrumb()).getByText(i18n.t('shell.rail.fleet.label'))).toBeTruthy();
  await act(async () => useAppStore.getState().setShowSettings(true));
  expect(within(breadcrumb()).queryByText(i18n.t('shell.rail.fleet.label'))).toBeNull();
  expect(within(breadcrumb()).getByText(i18n.t('settings.title'))).toBeTruthy();
  await act(async () => useAppStore.getState().setShowSettings(false));
  expect(within(breadcrumb()).getByText(i18n.t('shell.rail.fleet.label'))).toBeTruthy();
});

it('does not append the session title over Settings', async () => {
  useAppStore.getState().addSession({ id: 's', title: 'Rapport mensuel', status: 'idle', createdAt: 0, updatedAt: 0 } as never);
  useAppStore.getState().setActiveSession('s');
  useAppStore.setState({ primaryView: 'threads' });
  await act(async () => render(<Titlebar />));
  expect(within(breadcrumb()).getByText('Rapport mensuel')).toBeTruthy();
  await act(async () => useAppStore.getState().setShowSettings(true));
  expect(within(breadcrumb()).queryByText('Rapport mensuel')).toBeNull();
});
