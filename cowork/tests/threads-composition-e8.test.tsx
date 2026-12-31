/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E8 — composition de Fils dans le nouveau shell, et raccordement des anciens accès.
 *
 * Fils = liste des fils + conversation (+ panneau Résultat, dans la conversation). Sans fil choisi :
 * la liste et une invitation, sans second champ de saisie (l'Accueil garde le seul). Ctrl+Maj+E,
 * Ctrl+\ (actions du store appelées par les raccourcis, y compris personnalisés) et les anciennes
 * vues arrivent dans le Résultat du fil, sans volet superposé.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function marker(id: string) {
  return () => React.createElement('div', { 'data-testid': id });
}
vi.mock('../src/renderer/hooks/useIPC', () => ({
  useIPC: () => ({
    startSession: vi.fn(async () => null),
    continueSession: vi.fn(),
    stopSession: vi.fn(),
    getSessionMessages: vi.fn(async () => []),
    getSessionTraceSteps: vi.fn(async () => []),
  }),
}));
vi.mock('../src/renderer/components/DockWorkspace', () => ({ DockWorkspace: marker('view-dock') }));
vi.mock('../src/renderer/components/PlanPanel', () => ({ PlanPanel: marker('view-plan') }));
vi.mock('../src/renderer/components/HomeView', () => ({ HomeView: marker('view-home') }));
vi.mock('../src/renderer/components/shell/StatusBar', () => ({ StatusBar: marker('view-statusbar') }));
vi.mock('../src/renderer/components/onboarding/OnboardingTour', () => ({ OnboardingTour: marker('view-tour') }));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { clearNavigationBlockers, setNavigationBlocker } from '../src/renderer/store/navigation-guards';
import { matchesShortcut, saveShortcutBinding, resetShortcuts } from '../src/renderer/utils/shortcut-registry';
import { NewShell } from '../src/renderer/components/NewShell';
import { ThreadList } from '../src/renderer/components/threads/ThreadList';
import { setImmediate as nodeSetImmediate } from 'node:timers';

function session(id: string, title: string, updatedAt = Date.now()) {
  return { id, title, status: 'idle', cwd: `/tmp/${id}`, mountedPaths: [], allowedTools: [], memoryEnabled: false, createdAt: 1, updatedAt };
}

function reset(over: Record<string, unknown> = {}) {
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  clearNavigationBlockers();
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [session('A', 'Fil A'), session('B', 'Fil B')],
    activeSessionId: 'A',
    primaryView: 'threads',
    primarySection: 'chat',
    developerMode: false,
    showSettings: false,
    showOnboardingTour: false,
    showConversationHistory: false,
    showFileActivity: false,
    splitPaneEnabled: false,
    resultPanels: {},
    sessionStates: {},
    ...over,
  } as never);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.electronAPI = { session: { externalList: vi.fn(async () => []), updateSettings: vi.fn(async () => true) } } as unknown as Window['electronAPI'];
  reset();
});
afterEach(() => {
  cleanup();
  clearNavigationBlockers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('E8 — Fils : liste des fils + conversation', () => {
  it('avec un fil : liste des fils à gauche, conversation visible, sections Conversation et Plan seulement', () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    const list = screen.getByTestId('thread-list');
    expect(within(list).getByText('Fil A')).toBeTruthy();
    expect(within(list).getByText('Fil B')).toBeTruthy();
    expect(screen.getByTestId('view-dock').parentElement!.className.split(/\s+/)).not.toContain('hidden');
    expect(screen.queryByTestId('threads-landing')).toBeNull();
    expect(screen.queryByTestId('view-home')).toBeNull();
    expect(Array.from(screen.getByTestId('section-tabs').querySelectorAll('[role="tab"]')).map((tab) => tab.getAttribute('data-testid'))).toEqual(['section-chat', 'section-plan']);
  });

  it('choisir un autre fil dans la liste l’ouvre dans Fils ; un refus de navigation ne change rien', () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    setNavigationBlocker('brouillon', i18n.t('navigation.discardDraft'));
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(within(screen.getByTestId('thread-list')).getByText('Fil B'));
    expect(useAppStore.getState().activeSessionId).toBe('A');
    fireEvent.click(within(screen.getByTestId('thread-list')).getByText('Fil B'));
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: 'B', primaryView: 'threads', primarySection: 'chat' });
  });

  it('sans fil choisi : la liste et une invitation, aucun champ de saisie ; « Nouveau fil » mène à l’Accueil', () => {
    reset({ activeSessionId: null });
    render(React.createElement(NewShell, { onboardingActive: false }));
    const landing = screen.getByTestId('threads-landing');
    expect(within(landing).getByText(i18n.t('threads.choose'))).toBeTruthy();
    expect(within(landing).getByText('Fil B')).toBeTruthy();
    expect(screen.queryByTestId('view-home')).toBeNull();
    expect(landing.querySelector('textarea')).toBeNull();
    expect(screen.queryByTestId('section-tabs')).toBeNull();
    fireEvent.click(screen.getByTestId('threads-landing-new'));
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'home', activeSessionId: null });
  });

  it('en français, la liste et l’invitation suivent la langue', async () => {
    await i18n.changeLanguage('fr');
    reset({ activeSessionId: null });
    render(React.createElement(NewShell, { onboardingActive: false }));
    expect(screen.getByText('Choisissez un fil à poursuivre, ou commencez-en un depuis l’Accueil.')).toBeTruthy();
    expect(screen.getByPlaceholderText('Rechercher un fil…')).toBeTruthy();
  });

  it('largeur étroite : la liste se replie en bandeau, son bouton ouvre l’Historique', () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private cb: () => void) {} observe() {} disconnect() {} });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-testid') === 'threads-workspace' ? 900 : 0;
      },
    });
    try {
      render(React.createElement(NewShell, { onboardingActive: false }));
      expect(screen.getByTestId('thread-list-collapsed')).toBeTruthy();
      expect(screen.queryByTestId('thread-list')).toBeNull();
      fireEvent.click(screen.getByTestId('thread-list-expand'));
      expect(useAppStore.getState().showConversationHistory).toBe(true);
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    }
  });

  it('repli choisi à la main : persisté, et la liste revient au clic', () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    fireEvent.click(screen.getByTestId('thread-list-collapse'));
    expect(localStorage.getItem('cowork.threads.listCollapsed')).toBe('1');
    fireEvent.click(screen.getByTestId('thread-list-expand'));
    expect(screen.getByTestId('thread-list')).toBeTruthy();
    expect(localStorage.getItem('cowork.threads.listCollapsed')).toBeNull();
  });
});

describe('E8 — anciens accès raccordés au Résultat du fil (aucun volet superposé)', () => {
  it('Activité des fichiers (Ctrl+Maj+E, palette) : Résultat › Fichiers du fil actif, pas le volet', () => {
    act(() => useAppStore.getState().setShowFileActivity(true));
    expect(useAppStore.getState().showFileActivity).toBe(false);
    expect(useAppStore.getState().resultPanels.A).toMatchObject({ open: true, tab: 'files' });
    expect(useAppStore.getState().resultPanels.B).toBeUndefined();
  });

  it('Ctrl+\\ : ouvre puis replie le Résultat du fil, sans toucher au drapeau split persisté', () => {
    act(() => useAppStore.getState().toggleSplitPane());
    expect(useAppStore.getState().resultPanels.A?.open).toBe(true);
    act(() => useAppStore.getState().toggleSplitPane());
    expect(useAppStore.getState().resultPanels.A).toMatchObject({ open: false, closedForTurn: 0 });
    expect(useAppStore.getState().splitPaneEnabled).toBe(false);
    expect(localStorage.getItem('cowork.layout.splitEnabled')).toBeNull();
  });

  it('ancien shell, ou nouveau shell sans fil : comportements historiques conservés', () => {
    reset({ newShellEnabled: false });
    act(() => useAppStore.getState().setShowFileActivity(true));
    expect(useAppStore.getState().showFileActivity).toBe(true);
    act(() => useAppStore.getState().toggleSplitPane());
    expect(useAppStore.getState().splitPaneEnabled).toBe(true);
    reset({ activeSessionId: null });
    act(() => useAppStore.getState().setShowFileActivity(true));
    expect(useAppStore.getState().showFileActivity).toBe(true);
    act(() => useAppStore.getState().setPreviewFilePath('/tmp/x.md'));
    expect(useAppStore.getState().previewFilePath).toBe('/tmp/x.md');
  });

  it('raccourcis personnalisés : la liaison enregistrée est celle que reconnaît le gestionnaire', () => {
    resetShortcuts();
    saveShortcutBinding('fileActivity', 'Mod+Shift+Y');
    saveShortcutBinding('toggleSplitPane', 'Mod+Alt+R');
    const key = (k: string, mods: Partial<KeyboardEvent>) => new KeyboardEvent('keydown', { key: k, ctrlKey: true, ...mods });
    expect(matchesShortcut('fileActivity', key('Y', { shiftKey: true }))).toBe(true);
    expect(matchesShortcut('fileActivity', key('E', { shiftKey: true }))).toBe(false);
    expect(matchesShortcut('toggleSplitPane', key('r', { altKey: true }))).toBe(true);
    expect(matchesShortcut('toggleSplitPane', key('\\', {}))).toBe(false);
    resetShortcuts();
  });

  it('le volet Fichiers d’App.tsx n’est plus doublé : le shell ne monte aucun volet Fichiers dans Fils', () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    act(() => useAppStore.getState().setShowFileActivity(true));
    expect(screen.queryByTestId('file-activity-panel')).toBeNull();
  });
});

describe('E8 reprise 3 — liste des fils : sessions externes reçues après le démontage', () => {
  it('aucune mise à jour du composant démonté, aucun rejet non géré (même sans fenêtre)', async () => {
    let resolveList!: (value: unknown) => void;
    window.electronAPI = {
      session: { externalList: () => new Promise((resolve) => { resolveList = resolve; }), updateSettings: vi.fn(async () => true) },
    } as unknown as Window['electronAPI'];
    const { unmount } = render(React.createElement(ThreadList));
    unmount();
    // Let the DOM deliver the events already queued by the previous tests: React reads window for each of them.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => nodeSetImmediate(resolve));
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    vi.stubGlobal('window', undefined);
    try {
      resolveList([]);
      for (let i = 0; i < 5; i++) await new Promise((resolve) => nodeSetImmediate(resolve));
    } finally {
      vi.unstubAllGlobals();
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections.map(String)).toEqual([]);
  });
});

