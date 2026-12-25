/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — reprise 2 : une ouverture EXPLICITE de session montre toujours la conversation.
 *
 * Défaut relevé par la contre-revue sur 51a759fe6b : session A ouverte dans Fils, clic sur Accueil (A reste
 * active), puis lien profond `__navigate('session', A)` ou Ctrl K → Reprendre → A. L'id ne change pas, donc
 * `setActiveSession` (qui ne bascule vers Fils que sur un id NOUVEAU, pour ne pas éjecter l'utilisateur
 * d'Accueil lors d'un rafraîchissement technique) ne fait rien : Accueil reste affiché, conversation cachée.
 *
 * Correction attendue : une action nommée `openSession` pour les demandes explicites de l'utilisateur
 * (lien profond, Reprendre, recherche globale, signets…) qui va toujours à Fils/conversation ; le setter
 * brut garde son garde-fou pour les rafraîchissements.
 *
 * Ces tests montent le VRAI NewShell, le VRAI SessionResumeDialog, le VRAI GlobalSearchDialog et le VRAI
 * store ; seules les réponses IPC (`electronAPI`) et les vues périphériques lourdes sont doublées. Ils
 * regardent ce que l'utilisateur voit, pas l'identifiant actif.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const summary = {
    sessionId: 'known',
    title: 'Une session connue',
    status: 'idle',
    cwd: '/tmp/projet',
    createdAt: 1,
    updatedAt: 2,
    messageCount: 1,
    userMessageCount: 1,
    assistantMessageCount: 0,
    toolCallCount: 0,
    tokenInput: 0,
    tokenOutput: 0,
    totalTokens: 0,
    totalExecutionTimeMs: 0,
    transcriptPreview: 'bonjour',
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    invoke: vi.fn(async () => null),
    send: vi.fn(),
    on: vi.fn(() => () => undefined),
    config: { get: vi.fn(async () => ({})), isConfigured: vi.fn(async () => true) },
    getSystemTheme: vi.fn(async () => false),
    sessionInsights: {
      list: vi.fn(async () => [summary]),
      search: vi.fn(async () => [summary]),
      detail: vi.fn(async () => ({ summary, messages: [], traceSteps: [] })),
    },
    search: {
      global: vi.fn(async () => ({
        hits: [
          {
            source: 'session',
            id: 'known',
            title: 'Résultat session connue',
            snippet: 'bonjour',
            score: 1,
            context: { sessionId: 'known' },
          },
        ],
        totalByCategory: { session: 1, message: 0, memory: 0, knowledge: 0, file: 0 },
      })),
    },
  };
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
import { SessionResumeDialog } from '../src/renderer/components/SessionResumeDialog';
import { GlobalSearchDialog } from '../src/renderer/components/GlobalSearchDialog';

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

/** Session A ouverte dans Fils, puis clic sur Accueil : A reste active, Accueil affiché. */
function reset(over: Record<string, unknown> = {}) {
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  useAppStore.setState({
    sessions: [known],
    activeSessionId: 'known',
    openTabs: [{ id: 'tab-known', sessionId: 'known', title: known.title }],
    primaryView: 'threads',
    primarySection: 'chat',
    developerMode: false,
    showSettings: false,
    showOnboardingTour: false,
    workingDir: '/tmp/projet',
    activeProjectId: null,
    ...over,
  } as never);
}

function visible() {
  const dock = screen.queryByTestId('view-dock');
  return {
    homeShown: screen.queryByTestId('home-view') !== null,
    conversationShown: dock !== null && !dock.parentElement!.className.split(/\s+/).includes('hidden'),
  };
}

/** Monte le shell, ouvre A dans Fils puis revient à Accueil par le rail (le parcours de la revue). */
function goHomeWithActiveSession() {
  render(React.createElement(NewShell, { onboardingActive: false }));
  expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  fireEvent.click(screen.getByTestId('rail-home'));
  expect(useAppStore.getState().activeSessionId).toBe('known');
  expect(visible()).toEqual({ homeShown: true, conversationShown: false });
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  reset();
});
afterEach(() => cleanup());

describe('E7 reprise 2 — rouvrir la session DÉJÀ active depuis Accueil montre la conversation', () => {
  it('lien profond window.__navigate(session) vers la session active', () => {
    goHomeWithActiveSession();
    const navigate = (window as unknown as { __navigate: (p: string, t?: string, s?: string) => boolean }).__navigate;
    let ok = false;
    act(() => {
      ok = navigate('session', undefined, 'known');
    });
    expect(ok).toBe(true);
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'threads', primarySection: 'chat' });
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  });

  it.each(['en', 'fr'])('vrai dialogue Reprendre → session active (%s)', async (lang) => {
    await i18n.changeLanguage(lang);
    goHomeWithActiveSession();
    const onClose = vi.fn();
    render(React.createElement(SessionResumeDialog, { open: true, onClose }));
    const resume = await screen.findByTestId('session-resume-open');
    await waitFor(() => expect((resume as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.click(resume);
    });
    expect(onClose).toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: 'known', primaryView: 'threads', primarySection: 'chat' });
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  });

  it('vraie recherche globale → résultat de la session active', async () => {
    goHomeWithActiveSession();
    const onClose = vi.fn();
    render(React.createElement(GlobalSearchDialog, { open: true, onClose }));
    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'bonjour' } });
    const hit = await screen.findByText('Résultat session connue', {}, { timeout: 2000 });
    act(() => {
      fireEvent.click(hit);
    });
    expect(onClose).toHaveBeenCalled();
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  });
});

describe('E7 reprise 2 — openSession : la demande explicite va à Fils depuis toutes les destinations', () => {
  it.each([
    ['home', null],
    ['studio', null],
    ['atelier', 'library'],
    ['fleet', 'mission'],
    ['threads', 'plan'],
  ] as const)('depuis %s/%s', (view, section) => {
    reset({ primaryView: view, primarySection: section });
    act(() => useAppStore.getState().openSession('known'));
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: 'known', primaryView: 'threads', primarySection: 'chat' });
    expect(JSON.parse(localStorage.getItem('cowork.primaryView')!)).toEqual({ view: 'threads', section: 'chat' });
  });

  it('openSession ouvre aussi une session qui n’était pas active (onglet créé, conversation visible)', () => {
    reset({ activeSessionId: null, openTabs: [], primaryView: 'atelier', primarySection: 'creations' });
    render(React.createElement(NewShell, { onboardingActive: false }));
    act(() => useAppStore.getState().openSession('known'));
    expect(useAppStore.getState().openTabs.map((t) => t.sessionId)).toEqual(['known']);
    expect(visible()).toEqual({ homeShown: false, conversationShown: true });
  });
});

describe('E7 reprise 2 — contrôle : le setter brut garde son garde-fou', () => {
  it('setActiveSession(même id) depuis Accueil (rafraîchissement technique) ne quitte pas Accueil', () => {
    goHomeWithActiveSession();
    act(() => useAppStore.getState().setActiveSession('known'));
    expect(useAppStore.getState().primaryView).toBe('home');
    expect(visible().homeShown).toBe(true);
  });

  it('setActiveSession depuis App Studio ne quitte pas App Studio (StudioProjectHistory)', () => {
    reset({ activeSessionId: null, primaryView: 'studio', primarySection: null });
    act(() => useAppStore.getState().setActiveSession('known'));
    expect(useAppStore.getState().primaryView).toBe('studio');
  });
});
