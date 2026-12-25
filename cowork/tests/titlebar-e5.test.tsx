/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { Titlebar } from '../src/renderer/components/Titlebar';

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
  useAppStore.setState({ newShellEnabled: true, sessions: [], activeSessionId: null, openTabs: [], permissionMode: 'default', primaryView: 'threads', showGlobalSearch: false, showNotificationCenter: false });
});
afterEach(cleanup);

it('E5 : la barre du haut est limitée à 5 contrôles applicatifs, même avec plusieurs sessions', async () => {
  for (let i = 0; i < 6; i++) {
    useAppStore.getState().addSession({ id: `s${i}`, title: `Session ${i}`, status: 'idle', createdAt: i, updatedAt: i } as never);
    useAppStore.getState().setActiveSession(`s${i}`);
  }
  const { container } = await act(async () => render(<Titlebar />));
  // The three native Linux/Windows window controls are outside the app toolbar.
  const nativeTitles = ['window.minimize', 'window.maximize', 'window.close'].map((key) => i18n.t(key));
  const controls = [...container.querySelectorAll('button, select, input, [role="button"]')].filter((node) => !nativeTitles.includes(node.getAttribute('title') ?? ''));
  expect(controls.length, `Contrôles applicatifs trouvés : ${controls.map((node) => node.textContent || node.getAttribute('aria-label') || node.getAttribute('title')).join(' | ')}`).toBeLessThanOrEqual(5);
  expect(screen.queryByText('Enregistrer un visage')).toBeNull();
  expect(screen.queryByTestId('clipboard-summary-button')).toBeNull();
  expect(screen.queryByTestId('runner-badge')).toBeNull();
});

it('E5 : recherche, cloche et permission sont raccordées à la session active', async () => {
  useAppStore.getState().addSession({ id: 'session', title: 'Rapport', status: 'idle', createdAt: 0, updatedAt: 0 } as never);
  useAppStore.getState().setActiveSession('session');
  render(<Titlebar />);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('globalSearch.placeholder') }));
  expect(useAppStore.getState().showGlobalSearch).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('notifications.title') }));
  expect(useAppStore.getState().showNotificationCenter).toBe(true);
  await act(async () => fireEvent.change(screen.getByRole('combobox', { name: i18n.t('shell.topbar.permission') }), { target: { value: 'plan' } }));
  expect(window.electronAPI.session.updateSettings).toHaveBeenCalledWith('session', { permissionMode: 'plan' });
  expect(useAppStore.getState().sessions[0].permissionMode).toBe('plan');
});

it('E5 : une permission refusée conserve la posture et affiche une erreur traduite', async () => {
  window.electronAPI.permission.setMode = vi.fn(async () => false) as never;
  render(<Titlebar />);
  await act(async () => fireEvent.change(screen.getByRole('combobox', { name: i18n.t('shell.topbar.permission') }), { target: { value: 'plan' } }));
  expect(useAppStore.getState().permissionMode).toBe('default');
  expect(useAppStore.getState().globalNotice?.message).toBe(i18n.t('shell.topbar.permissionFailed'));
});
