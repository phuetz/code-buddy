/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — reprise 1 : ouvrir une session depuis Accueil doit montrer la conversation.
 *
 * Défaut relevé par la contre-revue sur 709a4ff8fd : après « Envoyer » depuis Accueil, la session était
 * créée et activée, mais `primaryView` restait `home` : Accueil restait affiché et le conteneur de la
 * conversation portait `hidden`. Même défaut pour un lien profond (`__navigate('session')`).
 *
 * Ces tests montent le VRAI NewShell, le VRAI HomeView, le VRAI hook `useIPC` (chemin Electron, avec un
 * `electronAPI` factice qui ne remplace que la réponse IPC) et le VRAI store. Ils regardent ce que
 * l'utilisateur voit (Accueil présent ? conteneur de la conversation caché ?), pas l'appel IPC.
 * Seules les vues périphériques lourdes sont remplacées par des marqueurs.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => {
  const state = {
    listener: null as ((event: unknown) => void) | null,
    startCalls: 0,
  };
  const session = {
    id: 'qa-created',
    title: 'Demande',
    status: 'idle',
    cwd: '/tmp/projet',
    projectId: null,
    mountedPaths: [],
    allowedTools: [],
    memoryEnabled: false,
    createdAt: 1,
    updatedAt: 2,
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    invoke: vi.fn(async (event: { type: string }) => {
      if (event.type === 'session.start') {
        state.startCalls += 1;
        return session;
      }
      return null;
    }),
    send: vi.fn(),
    on: vi.fn((cb: (event: unknown) => void) => {
      state.listener = cb;
      return () => {
        state.listener = null;
      };
    }),
    config: { get: vi.fn(async () => ({})), isConfigured: vi.fn(async () => true) },
    getSystemTheme: vi.fn(async () => false),
  };
  return state;
});

function marker(id: string) {
  return () => React.createElement('div', { 'data-testid': id });
}
vi.mock('../src/renderer/components/DockWorkspace', () => ({ DockWorkspace: marker('view-dock') }));
vi.mock('../src/renderer/components/PlanPanel', () => ({ PlanPanel: marker('view-plan') }));
vi.mock('../src/renderer/components/FileActivityPanel', () => ({ FileActivityPanel: marker('view-workspace') }));
vi.mock('../src/renderer/components/ConversationHistoryDrawer', () => ({ ConversationHistoryDrawer: marker('view-drawer') }));
vi.mock('../src/renderer/components/shell/StatusBar', () => ({ StatusBar: marker('view-statusbar') }));
vi.mock('../src/renderer/components/onboarding/OnboardingTour', () => ({ OnboardingTour: marker('view-tour') }));
vi.mock('../src/renderer/components/studio/AppStudioView', () => ({ AppStudioView: marker('view-studio') }));
vi.mock('../src/renderer/components/os/MissionControlView', () => ({ MissionControlView: marker('view-mission') }));
vi.mock('../src/renderer/components/labs/LabsGallery', () => ({ LabsGallery: marker('view-labs') }));
vi.mock('../src/renderer/components/advanced/AdvancedCommandCenter', () => ({ AdvancedCommandCenter: marker('view-advanced') }));
vi.mock('../src/renderer/components/deliverables/CreationsView', () => ({ CreationsView: marker('view-creations'), CREATIONS_TABS: [] }));
vi.mock('../src/renderer/components/deliverables/MediaLibraryView', () => ({ MediaLibraryView: marker('view-library') }));
vi.mock('../src/renderer/components/videostudio/VideoStudioView', () => ({ VideoStudioView: marker('view-videostudio') }));
vi.mock('../src/renderer/components/MeetingLiveView', () => ({ MeetingLiveView: marker('view-meeting') }));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { NewShell } from '../src/renderer/components/NewShell';
import { useIPC } from '../src/renderer/hooks/useIPC';

function AppHost() {
  useIPC({ listen: true }); // Same subscription owner as App.tsx.
  return React.createElement(NewShell, { onboardingActive: false });
}

const known = {
  id: 'known',
  title: 'Une session connue',
  status: 'idle',
  cwd: '/tmp/projet',
  projectId: null,
  mountedPaths: [],
  allowedTools: [],
  memoryEnabled: false,
  createdAt: 1,
  updatedAt: 2,
};

function reset(over: Record<string, unknown> = {}) {
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  ipc.startCalls = 0;
  useAppStore.setState({
    sessions: [known],
    activeSessionId: null,
    openTabs: [],
    primaryView: 'home',
    primarySection: null,
    developerMode: false,
    showSettings: false,
    showOnboardingTour: false,
    workingDir: '/tmp/projet',
    activeProjectId: null,
    ...over,
  } as never);
}

/** Ce que l'utilisateur voit : Accueil à l'écran ? le conteneur de la conversation est-il caché ? */
function visible() {
  const dock = screen.queryByTestId('view-dock');
  return {
    homeShown: screen.queryByTestId('home-view') !== null,
    conversationShown: dock !== null && !dock.parentElement!.className.split(/\s+/).includes('hidden'),
  };
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  reset();
});
afterEach(() => cleanup());

describe('E7 reprise 1 — ouvrir une session depuis Accueil montre la conversation', () => {
  it('Accueil → saisir → Envoyer : la conversation est affichée, Accueil disparaît', async () => {
    render(React.createElement(AppHost));
    expect(visible()).toEqual({ homeShown: true, conversationShown: false });

    fireEvent.change(screen.getByTestId('home-input'), { target: { value: 'Fais-moi un tableau de bord' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('home-send'));
    });

    await waitFor(() => expect(useAppStore.getState().activeSessionId).toBe('qa-created'));
    expect(ipc.startCalls).toBe(1);
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'threads', primarySection: 'chat' });
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
    expect(screen.getByTestId('rail-threads').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('rail-home').getAttribute('aria-current')).toBeNull();
  });

  it('lien profond window.__navigate(session) depuis Accueil : conversation affichée', () => {
    render(React.createElement(AppHost));
    const navigate = (window as unknown as { __navigate: (p: string, t?: string, s?: string) => boolean }).__navigate;
    let ok = false;
    act(() => {
      ok = navigate('session', undefined, 'known');
    });
    expect(ok).toBe(true);
    expect(useAppStore.getState().activeSessionId).toBe('known');
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  });

  it('appelant non migré : setActiveSession avec un id NOUVEAU depuis Accueil va à Fils (dialogue, recherche : voir session-open-explicit-e7)', () => {
    render(React.createElement(AppHost));
    act(() => useAppStore.getState().setActiveSession('known'));
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  });

  it('Accueil rouvert volontairement pendant qu’une session est active : pas d’éjection vers Fils', () => {
    reset({ activeSessionId: 'known', primaryView: 'threads', primarySection: 'chat' });
    render(React.createElement(AppHost));
    fireEvent.click(screen.getByTestId('rail-home'));
    expect(visible().homeShown).toBe(true);
    // Un rafraîchissement qui re-sélectionne la même session ne doit pas ramener à Fils.
    act(() => useAppStore.getState().setActiveSession('known'));
    expect(useAppStore.getState().primaryView).toBe('home');
    expect(visible().homeShown).toBe(true);
  });

  it('les autres destinations gardent leur place quand une session s’ouvre (App Studio, Atelier)', () => {
    for (const view of ['studio', 'atelier', 'fleet'] as const) {
      reset({ primaryView: view });
      act(() => useAppStore.getState().setActiveSession('known'));
      expect(useAppStore.getState().primaryView, `ouvrir une session depuis ${view}`).toBe(view);
    }
  });

  it('le landing sur Fils est persisté : rechargé, l’application reste sur Fils', () => {
    act(() => useAppStore.getState().setActiveSession('known'));
    expect(JSON.parse(localStorage.getItem('cowork.primaryView')!)).toEqual({ view: 'threads', section: 'chat' });
  });
});

describe('E7 reprise 1 — nouvelle session repart d’Accueil', () => {
  it.each(['atelier', 'fleet', 'studio', 'threads'] as const)('startNewSession depuis %s', (view) => {
    reset({ primaryView: view, primarySection: view === 'atelier' ? 'library' : view === 'threads' ? 'chat' : view === 'fleet' ? 'mission' : null, activeSessionId: 'known', showSettings: true });
    render(React.createElement(AppHost));
    act(() => useAppStore.getState().startNewSession());
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: null, primaryView: 'home', showSettings: false });
    expect(visible().homeShown).toBe(true);
  });

  it('l’événement serveur « new-session » (Ctrl+N du menu natif) repart d’Accueil, via le vrai useIPC', async () => {
    reset({ primaryView: 'atelier', primarySection: 'library', activeSessionId: 'known' });
    render(React.createElement(AppHost));
    await waitFor(() => expect(ipc.listener).not.toBeNull());
    act(() => ipc.listener!({ type: 'new-session' }));
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: null, primaryView: 'home' });
    expect(visible().homeShown).toBe(true);
  });
});
