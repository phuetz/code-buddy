/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — un REFUS de navigation n'a aucun effet, quel que soit le geste.
 *
 * Contre-revue de e66497a183 : logo de la barre de titre, confirmation refusée → la session était quand
 * même désactivée (cas couvert dans `navigation-local-hosts-e7.test.tsx`). Cause : le geste enchaîne
 * plusieurs mutations et seule la navigation passe par la garde ; ce qui est fait AVANT elle (sélection
 * de session, projet, cible de message…) ou APRÈS sans regarder sa réponse (fermeture du panneau
 * d'origine, du volet vocal…) échappe au refus. La contre-revue de la reprise 4 l'avait déjà montré sur
 * le volet vocal (« Ouvrir le résultat » puis Annuler : volet fermé, saisie perdue).
 *
 * Ici, chaque geste de ce type monte son VRAI composant et le vrai store. Une garde est active (saisie
 * non enregistrée : /btw, export, ou la vraie saisie du volet vocal) :
 *   - refus (Annuler ou Échap : `window.confirm` rend `false`) → rien ne change, une seule question ;
 *   - acceptation → le geste a lieu en entier, toujours une seule question.
 * Seules les réponses IPC (`electronAPI`) et le hook `useIPC` sont doublés.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipcHook = vi.hoisted(() => ({ startSession: vi.fn(), continueSession: vi.fn() }));
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipcHook }));

const fx = vi.hoisted(() => {
  const session = (id: string, title: string) => ({
    id,
    title,
    status: 'idle',
    cwd: '/tmp/projet',
    projectId: null,
    mountedPaths: [],
    allowedTools: [],
    memoryEnabled: false,
    createdAt: 1,
    updatedAt: 2,
  });
  const summary = (id: string, title: string) => ({
    sessionId: id,
    title,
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
  });
  const completedMission = {
    id: 'voice-mission-complete',
    title: 'Recherche robotique',
    description: 'Faire une recherche approfondie sur la robotique.',
    status: 'completed',
    subTasks: [{ id: 't1', title: 'Exécuter la mission', status: 'completed', progress: 100, result: { sessionId: 'other' } }],
    progress: 100,
    createdAt: '2026-07-12T04:00:00.000Z',
    updatedAt: '2026-07-12T05:00:00.000Z',
    events: [
      { ts: '2026-07-12T04:00:00.000Z', type: 'voice_background_queued', message: 'Queued' },
      { ts: '2026-07-12T04:01:00.000Z', type: 'voice_background_session_started', message: 'Started', data: { sessionId: 'other' } },
      { ts: '2026-07-12T05:00:00.000Z', type: 'voice_background_completed', message: 'Completed', data: { sessionId: 'other', resultPreview: 'Rapport prêt.' } },
    ],
    costUsd: 0,
    tokens: 0,
  };
  return { session, summary, completedMission };
});

vi.hoisted(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    invoke: vi.fn(async () => null),
    send: vi.fn(),
    on: vi.fn(() => () => undefined),
    config: { get: vi.fn(async () => ({})), isConfigured: vi.fn(async () => true) },
    getSystemTheme: vi.fn(async () => false),
    session: { updateSettings: vi.fn(async () => true) },
    missions: { list: vi.fn(async () => ({ ok: true, missions: [fx.completedMission] })) },
    voice: { conversationStatus: vi.fn(async () => null), recordConversationEvent: vi.fn(async () => ({ ok: true })) },
    media: {
      list: vi.fn(async () => [
        { path: '/tmp/projet/image.png', kind: 'image', size: 10, mtimeMs: 1, root: '/tmp/projet', sessionId: 'other', prompt: 'un chat' },
      ]),
    },
    activity: {
      recent: vi.fn(async () => [
        { id: 1, type: 'session.completed', title: 'Session terminée', sessionId: 'other', projectId: 'p-autre', timestamp: 1 },
        { id: 2, type: 'scheduledTask.completed', title: 'Tâche planifiée', sessionId: 'other', projectId: 'p-autre', timestamp: 2 },
      ]),
    },
    bookmarks: {
      list: vi.fn(async () => [{ id: 7, sessionId: 'other', projectId: null, messageId: 'm1', preview: 'Signet sur l’autre session', role: 'user', createdAt: 1 }]),
      remove: vi.fn(async () => true),
    },
    sessionInsights: {
      list: vi.fn(async () => [fx.summary('other', 'Autre session')]),
      search: vi.fn(async () => [fx.summary('other', 'Autre session')]),
      detail: vi.fn(async () => ({ summary: fx.summary('other', 'Autre session'), messages: [], traceSteps: [] })),
    },
    search: {
      global: vi.fn(async () => ({
        hits: [
          {
            source: 'message',
            id: 'hit-1',
            title: 'Résultat dans l’autre session',
            snippet: 'bonjour',
            score: 1,
            context: { sessionId: 'other', projectId: 'p-autre', messageId: 'm1' },
          },
        ],
        totalByCategory: { session: 0, message: 1, memory: 0, knowledge: 0, file: 0 },
      })),
    },
  };
});

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { clearNavigationBlockers, setNavigationBlocker } from '../src/renderer/store/navigation-guards';
import { VoiceChatOverlay } from '../src/renderer/components/VoiceChatOverlay';
import { HomeView } from '../src/renderer/components/HomeView';
import { ConversationHistoryDrawer } from '../src/renderer/components/ConversationHistoryDrawer';
import { MediaLibraryPanel } from '../src/renderer/components/deliverables/MediaLibraryPanel';
import { ActivityFeed } from '../src/renderer/components/ActivityFeed';
import { GlobalSearchDialog } from '../src/renderer/components/GlobalSearchDialog';
import { SessionResumeDialog } from '../src/renderer/components/SessionResumeDialog';
import { BookmarksPanel } from '../src/renderer/components/BookmarksPanel';

/** Départ : session `known` active, Atelier/Médias ; une autre session `other` existe. */
function reset(over: Record<string, unknown> = {}) {
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  clearNavigationBlockers();
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [fx.session('known', 'Une session connue'), fx.session('other', 'Autre session')],
    activeSessionId: 'known',
    openTabs: [{ id: 'tab-known', sessionId: 'known', title: 'Une session connue' }],
    primaryView: 'atelier',
    primarySection: 'library',
    developerMode: false,
    showSettings: false,
    settingsTab: null,
    showOnboardingTour: false,
    showCommandPalette: false,
    showBtwQuickAsk: false,
    showVoiceChatOverlay: false,
    showConversationHistory: false,
    showActivityFeed: false,
    showBookmarksPanel: false,
    exportSessionId: null,
    previewFilePath: null,
    activeArtifact: null,
    chatComposerSeed: null,
    focusedMessageTarget: null,
    missionRuntime: {},
    missionRuntimeEvents: {},
    missionRuntimeHeartbeats: {},
    workingDir: '/tmp/projet',
    activeProjectId: 'p-courant',
    ...over,
  } as never);
}

/** Garde déclarée par une AUTRE surcouche (brouillon /btw, export en cours) : même registre. */
function guardElsewhere() {
  setNavigationBlocker('autre-surcouche', i18n.t('navigation.discardDraft'));
}

/** Ce qu'un refus ne doit pas changer. */
function snapshot() {
  const s = useAppStore.getState();
  return {
    view: s.primaryView,
    section: s.primarySection,
    session: s.activeSessionId,
    project: s.activeProjectId,
    settings: s.showSettings,
    settingsTab: s.settingsTab,
    seed: s.chatComposerSeed,
    focus: s.focusedMessageTarget,
    preview: s.previewFilePath,
    history: s.showConversationHistory,
    activity: s.showActivityFeed,
    bookmarks: s.showBookmarksPanel,
  };
}

/** Champs modifiés entre deux instantanés, lisibles dans le message d'échec. */
function changed(before: ReturnType<typeof snapshot>, after: ReturnType<typeof snapshot>): string[] {
  return (Object.keys(before) as (keyof typeof before)[])
    .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .map((k) => `${k}: ${JSON.stringify(before[k])} → ${JSON.stringify(after[k])}`);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  reset();
});
afterEach(() => {
  cleanup();
  clearNavigationBlockers();
  vi.restoreAllMocks();
});

describe('E7 — volet vocal « Ouvrir le résultat » (P1 de la contre-revue de la reprise 4)', () => {
  async function openWithDraft(onClose: () => void) {
    render(React.createElement(VoiceChatOverlay, { isOpen: true, onClose }));
    const open = await screen.findByTestId('voice-mission-open-voice-mission-complete');
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Brouillon vocal à conserver' } });
    return open;
  }

  it('refus : volet ouvert, saisie conservée, session et destination inchangées', async () => {
    const onClose = vi.fn();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const open = await openWithDraft(onClose);
    const before = snapshot();
    fireEvent.click(open);
    expect(ask).toHaveBeenCalledTimes(1);
    const changes = changed(before, snapshot()).join(' ; ');
    expect(changes, `changé malgré le refus : ${changes}`).toBe('');
    expect(onClose, 'le volet se ferme malgré le refus').not.toHaveBeenCalled();
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Brouillon vocal à conserver');
  });

  it('acceptation : session du résultat ouverte dans Fils, volet fermé, une seule question', async () => {
    const onClose = vi.fn();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const open = await openWithDraft(onClose);
    fireEvent.click(open);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: 'other', primaryView: 'threads', primarySection: 'chat' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('E7 — gestes de session hors volet vocal, une autre surcouche porte une saisie', () => {
  type Gesture = {
    name: string;
    mount: () => void;
    /** Déclenche le geste (clic réel sur l'élément du composant). */
    act: () => Promise<void>;
    /** État attendu après acceptation. */
    accepted: Record<string, unknown>;
    /** Contrôles complémentaires (panneau d'origine refermé ou non). */
    origin?: { onClose: ReturnType<typeof vi.fn> };
  };
  const onCloseSearch = vi.fn();
  const onCloseResume = vi.fn();
  const onCloseActivity = vi.fn();
  const GESTURES: Gesture[] = [
    {
      name: 'Accueil → session récente',
      mount: () => {
        reset({ primaryView: 'home', primarySection: null });
        render(React.createElement(HomeView));
      },
      act: async () => {
        fireEvent.click(within('home-recents', 'Autre session'));
      },
      accepted: { session: 'other', view: 'threads', section: 'chat' },
    },
    {
      name: 'Historique → session',
      mount: () => {
        reset({ showConversationHistory: true });
        render(React.createElement(ConversationHistoryDrawer));
      },
      act: async () => {
        fireEvent.click(within('conversation-history', 'Autre session'));
      },
      accepted: { session: 'other', view: 'threads', section: 'chat', history: false },
    },
    {
      name: 'Médias → voir la conversation',
      mount: () => render(React.createElement(MediaLibraryPanel)),
      act: async () => {
        fireEvent.click(await screen.findByTestId('media-open-conversation'));
      },
      accepted: { session: 'other', view: 'threads', section: 'chat' },
    },
    {
      name: 'Médias → utiliser dans le chat',
      mount: () => render(React.createElement(MediaLibraryPanel)),
      act: async () => {
        fireEvent.click(await screen.findByTestId('media-use-chat'));
      },
      accepted: { session: null, view: 'threads', section: 'chat', seed: 'En te servant du média /tmp/projet/image.png, ' },
    },
    {
      name: 'Fil d’activité → entrée de session',
      mount: () => {
        reset({ showActivityFeed: true });
        render(React.createElement(ActivityFeed, { open: true, onClose: onCloseActivity }));
      },
      act: async () => {
        fireEvent.click(await screen.findByTestId('activity-entry-1'));
      },
      accepted: { session: 'other', project: 'p-autre', view: 'threads', section: 'chat', activity: false },
      origin: { onClose: onCloseActivity },
    },
    {
      name: 'Fil d’activité → tâche planifiée (Réglages)',
      mount: () => {
        reset({ showActivityFeed: true });
        render(React.createElement(ActivityFeed, { open: true, onClose: onCloseActivity }));
      },
      act: async () => {
        fireEvent.click(await screen.findByTestId('activity-entry-2'));
      },
      accepted: { session: 'other', project: 'p-autre', settings: true, settingsTab: 'schedule', activity: false },
      origin: { onClose: onCloseActivity },
    },
    {
      name: 'Recherche globale → résultat dans une autre session',
      mount: () => render(React.createElement(GlobalSearchDialog, { open: true, onClose: onCloseSearch })),
      act: async () => {
        fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'bonjour' } });
        fireEvent.click(await screen.findByText('Résultat dans l’autre session', {}, { timeout: 2000 }));
      },
      accepted: { session: 'other', project: 'p-autre', view: 'threads', section: 'chat' },
      origin: { onClose: onCloseSearch },
    },
    {
      name: 'Reprendre une session',
      mount: () => render(React.createElement(SessionResumeDialog, { open: true, onClose: onCloseResume })),
      act: async () => {
        const resume = (await screen.findByTestId('session-resume-open')) as HTMLButtonElement;
        await waitFor(() => expect(resume.disabled).toBe(false));
        await act(async () => {
          fireEvent.click(resume);
        });
      },
      accepted: { session: 'other', view: 'threads', section: 'chat' },
      origin: { onClose: onCloseResume },
    },
    {
      name: 'Signets → message d’une autre session',
      mount: () => {
        reset({ showBookmarksPanel: true });
        render(React.createElement(BookmarksPanel));
      },
      act: async () => {
        fireEvent.click(await screen.findByText('Signet sur l’autre session'));
      },
      accepted: { session: 'other', view: 'threads', section: 'chat', bookmarks: false },
    },
  ];

  function within(testId: string, text: string): HTMLElement {
    const host = screen.getByTestId(testId);
    const el = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
    if (!el) throw new Error(`« ${text} » introuvable dans ${testId}`);
    return el;
  }

  beforeEach(() => {
    onCloseSearch.mockReset();
    onCloseResume.mockReset();
    onCloseActivity.mockReset();
  });

  it.each(GESTURES.map((g) => [g.name, g] as const))('%s — refus : rien ne change, une seule question', async (_name, g) => {
    g.mount();
    guardElsewhere();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    // Attendre le chargement asynchrone (listes IPC) avant de photographier l'état de départ.
    await act(async () => {
      await Promise.resolve();
    });
    const before = snapshot();
    await g.act();
    expect(ask).toHaveBeenCalledTimes(1);
    const changes = changed(before, snapshot()).join(' ; ');
    expect(changes, `changé malgré le refus : ${changes}`).toBe('');
    if (g.origin) expect(g.origin.onClose, 'le panneau d’origine se ferme malgré le refus').not.toHaveBeenCalled();
  });

  it.each(GESTURES.map((g) => [g.name, g] as const))('%s — acceptation : le geste a lieu en entier, une seule question', async (_name, g) => {
    g.mount();
    guardElsewhere();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await g.act();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(snapshot()).toMatchObject(g.accepted);
    if (g.origin) expect(g.origin.onClose).toHaveBeenCalled();
  });

  it.each(GESTURES.map((g) => [g.name, g] as const))('%s — sans garde : aucune question, le geste a lieu', async (_name, g) => {
    g.mount();
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await g.act();
    expect(ask).not.toHaveBeenCalled();
    expect(snapshot()).toMatchObject(g.accepted);
  });
});
