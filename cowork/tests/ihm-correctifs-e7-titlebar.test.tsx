/**
 * @vitest-environment jsdom
 *
 * Cowork E7 — recette du 11/10/2026, DEF-06 : le fil d'Ariane ne garde pas le titre de la
 * dernière session sur les destinations qui ne portent pas sur elle.
 */
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { Titlebar } from '../src/renderer/components/Titlebar';

beforeEach(async () => {
  await i18n.changeLanguage('fr');
  window.electronAPI = {
    platform: 'linux', window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() },
    permission: { setMode: vi.fn(async () => true) },
    session: { updateSettings: vi.fn(async () => true) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [{ id: 's1', title: 'Corriger le bug de connexion', status: 'idle', createdAt: 0, updatedAt: 0 }],
    activeSessionId: 's1', openTabs: [], permissionMode: 'default', primarySection: null,
  } as never);
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const breadcrumb = () => document.querySelector(`nav[aria-label="${i18n.t('shell.topbar.breadcrumb')}"]`)?.textContent ?? '';

describe('DEF-06 — fil d’Ariane fidèle à la destination', () => {
  it.each(['home', 'atelier', 'fleet'])('%s : session active en arrière-plan, son titre n’apparaît pas', async (view) => {
    useAppStore.setState({ primaryView: view } as never);
    await act(async () => render(<Titlebar />));
    expect(breadcrumb()).toContain(i18n.t(`shell.rail.${view}.label`));
    expect(breadcrumb()).not.toContain('Corriger le bug de connexion');
  });

  it.each(['threads', 'studio'])('%s : la destination porte sur la session, son titre est affiché', async (view) => {
    useAppStore.setState({ primaryView: view } as never);
    await act(async () => render(<Titlebar />));
    expect(breadcrumb()).toContain('Corriger le bug de connexion');
  });
});
