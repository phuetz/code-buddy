/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E8 — en-tête allégé du fil (nouveau shell).
 *
 * Avant : dix commandes alignées (aide, contexte, budget, intelligence, compagnon, Yolo, permission,
 * mode tâche, branche, voix). Après : titre, branche, permission, intelligence, compagnon, voix et
 * Résultat restent visibles ; contexte, Yolo, mode tâche, connecteurs et aide passent dans « Plus »
 * — mêmes composants, mêmes effets. Le budget vit dans la barre d'état E5, le modèle et le mode dans le
 * champ E4. L'ancien shell garde son en-tête.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({ isElectron: true, updateSessionSettings: vi.fn() }));
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipc }));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { ChatHeader } from '../src/renderer/components/ChatHeader';
import { APP_NAME } from '../src/renderer/brand';

const updateSettings = vi.fn(async () => true);

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  updateSettings.mockClear();
  window.electronAPI = {
    mcp: { getServerStatus: vi.fn(async () => [{ id: 'gh', name: 'GitHub', connected: true, toolCount: 3 }]) },
    session: { updateSettings, branches: vi.fn(async () => [{ name: 'feature/e8', isCurrent: true }]) },
    model: { capabilities: vi.fn(async () => ({ contextWindow: 128000 })) },
    config: { get: vi.fn(async () => ({})), save: vi.fn(async () => true) },
    permission: { setMode: vi.fn(async () => true) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [{ id: 'A', title: 'Fil A — correctif', status: 'idle', cwd: '/tmp/A', mountedPaths: [], allowedTools: [], memoryEnabled: false, createdAt: 1, updatedAt: 2, permissionMode: 'default', executionMode: 'chat' }],
    activeSessionId: 'A',
    resultPanels: {},
    permissionMode: 'default',
    appConfig: {
      provider: 'openai',
      model: 'gpt-x',
      activeConfigSetId: 'default',
      configSets: [{ id: 'default', name: 'Default', activeProfileKey: 'openai', profiles: { openai: { provider: 'openai', model: 'gpt-x' } } }],
    },
  } as never);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('E8 — en-tête du fil allégé', () => {
  it('visibles : titre, branche, permission, intelligence, voix, Plus et Résultat ; ni budget ni Yolo ni mode tâche en vue', async () => {
    await act(async () => {
      render(React.createElement(ChatHeader));
    });
    const header = screen.getByTestId('thread-header');
    expect(within(header).getByRole('heading').textContent).toBe('Fil A — correctif');
    const controls = screen.getByTestId('thread-header-controls');
    await waitFor(() => expect(within(controls).getByTitle(i18n.t('branch.switcherTooltip')).textContent).toContain('feature/e8'));
    expect(within(controls).getByTitle(/^Permission/)).toBeTruthy();
    expect(within(controls).getByTestId('session-intelligence-bar')).toBeTruthy();
    const actions = screen.getByTestId('thread-header-actions');
    expect(within(actions).getByTestId('thread-header-more')).toBeTruthy();
    expect(within(actions).getByTestId('thread-header-result')).toBeTruthy();
    expect(screen.getByTestId('thread-header').getAttribute('data-layout')).toBe('row');
    // Déplacés, pas supprimés : présents dans « Plus », masqué tant qu'il n'est pas ouvert.
    const more = screen.getByTestId('thread-header-more-panel');
    expect(more.className.split(/\s+/)).toContain('hidden');
    expect(within(more).getByTestId('yolo-toggle')).toBeTruthy();
    expect(within(more).getByTitle(i18n.t('helpDocs.openForScreen', 'Help for this screen'))).toBeTruthy();
    await waitFor(() => expect(within(more).getByText(i18n.t('chat.connectorCount', { count: 1 }))).toBeTruthy());
    // Budget : barre d'état E5 ; nom de l'application : barre de titre.
    expect(header.textContent).not.toContain(APP_NAME);
  });

  it('« Plus » s’ouvre et se ferme au clavier (Échap rend le focus) ; le mode tâche y garde son effet réel', async () => {
    await act(async () => {
      render(React.createElement(ChatHeader));
    });
    const button = screen.getByTestId('thread-header-more');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const panel = screen.getByRole('dialog', { name: i18n.t('chatHeader.moreTitle') });
    expect(panel.className.split(/\s+/)).not.toContain('hidden');
    fireEvent.click(within(panel).getByTitle(i18n.t('taskMode.chatTooltip')));
    fireEvent.click(within(panel).getByText(i18n.t('taskMode.task')));
    expect(updateSettings).toHaveBeenCalledWith('A', { executionMode: 'task' });
    expect(updateSettings).toHaveBeenCalledWith('A', { permissionMode: 'dontAsk' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
  });

  it('la permission reste dans l’en-tête et écrit vraiment le réglage du fil', async () => {
    await act(async () => {
      render(React.createElement(ChatHeader));
    });
    fireEvent.click(within(screen.getByTestId('thread-header-controls')).getByTitle(/^Permission/));
    fireEvent.click(screen.getByText(i18n.t('shell.topbar.modes.plan', 'Plan')));
    expect(updateSettings).toHaveBeenCalledWith('A', { permissionMode: 'plan' });
    expect(useAppStore.getState().sessions[0]!.permissionMode).toBe('plan');
  });

  it('Résultat : bascule le panneau DU fil actif', async () => {
    await act(async () => {
      render(React.createElement(ChatHeader));
    });
    const toggle = screen.getByTestId('thread-header-result');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('result-panel-A');
    fireEvent.click(toggle);
    expect(useAppStore.getState().resultPanels.A?.open).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(useAppStore.getState().resultPanels.A?.open).toBe(false);
  });

  it('en-tête étroit (conversation de 430 px à 1440×900) : deux lignes, titre + Plus + Résultat d’abord', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-testid') === 'thread-header' ? 430 : 0;
      },
    });
    try {
      await act(async () => {
        render(React.createElement(ChatHeader));
      });
      const header = screen.getByTestId('thread-header');
      expect(header.getAttribute('data-layout')).toBe('compact');
      const firstRow = header.firstElementChild as HTMLElement;
      expect(within(firstRow).getByRole('heading').textContent).toBe('Fil A — correctif');
      expect(within(firstRow).getByTestId('thread-header-more')).toBeTruthy();
      expect(within(firstRow).getByTestId('thread-header-result')).toBeTruthy();
      expect(within(firstRow).queryByTestId('thread-header-controls')).toBeNull();
      expect(screen.getByTestId('thread-header-controls').className).toContain('flex-wrap');
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });

  it('ancien shell : l’en-tête historique, inchangé', async () => {
    useAppStore.setState({ newShellEnabled: false } as never);
    await act(async () => {
      render(React.createElement(ChatHeader));
    });
    expect(screen.queryByTestId('thread-header')).toBeNull();
    expect(screen.getByText(APP_NAME)).toBeTruthy();
    expect(screen.getByTestId('yolo-toggle')).toBeTruthy();
  });
});
