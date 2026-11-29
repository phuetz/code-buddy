/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — reprise 3 : toute navigation ferme ou réconcilie les surcouches.
 *
 * Défaut relevé par la contre-revue sur 687a066f6c : Réglages ouvert → Ctrl K → « Go to App Studio »
 * change la destination, mais Réglages reste affiché par-dessus. Ce n'était qu'un cas d'une classe :
 * une navigation, quelle qu'en soit l'origine (rail, Ctrl K, raccourci, lien interne, ancien
 * identifiant, IPC, nav-server, barre de titre), doit montrer la destination, donc fermer Réglages et
 * les autres surcouches (modales, tiroirs, panneaux).
 *
 * Matrice : 5 destinations × origines × 2 états de départ (Réglages seul ; « tout ouvert »). La liste
 * des surcouches vérifiées est écrite ICI, indépendamment de la liste de production, pour que le test
 * ne puisse pas se contenter de recopier le code.
 *
 * Le shell est le VRAI NewShell, la palette la VRAIE CommandPalette, la barre de titre la VRAIE
 * Titlebar, l'événement IPC passe par le VRAI hook useIPC. Seuls `electronAPI` et les vues lourdes
 * (marqueurs) sont doublés. L'hôte de Réglages reproduit la règle d'App.tsx (`showSettings &&
 * <SettingsPanel/>` par-dessus `<NewShell settingsOpen>`) ; la recette Electron prouve l'App réelle.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => {
  const state = { listener: null as ((event: unknown) => void) | null };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    invoke: vi.fn(async () => null),
    send: vi.fn(),
    on: vi.fn((cb: (event: unknown) => void) => {
      state.listener = cb;
      return () => {
        state.listener = null;
      };
    }),
    config: { get: vi.fn(async () => ({})), isConfigured: vi.fn(async () => true) },
    getSystemTheme: vi.fn(async () => false),
    window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() },
    presence: { list: vi.fn(async () => []) },
    runner: { status: vi.fn(async () => ({ runner: 'engine', engineReady: true, bootError: null })) },
    server: { status: vi.fn(async () => ({ running: false })) },
    permission: { setMode: vi.fn(async () => true) },
    session: { updateSettings: vi.fn(async () => true) },
  };
  return state;
});

function marker(id: string) {
  return () => React.createElement('div', { 'data-testid': id });
}
vi.mock('../src/renderer/components/DockWorkspace', () => ({ DockWorkspace: marker('view-dock') }));
vi.mock('../src/renderer/components/HomeView', () => ({ HomeView: marker('view-home') }));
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
import { CommandPalette } from '../src/renderer/components/CommandPalette';
import { Titlebar } from '../src/renderer/components/Titlebar';
import { APP_NAME } from '../src/renderer/brand';

type Dest = 'home' | 'threads' | 'studio' | 'atelier' | 'fleet';

/**
 * Surcouches qu'une navigation doit fermer, écrites indépendamment de la production : Réglages, des
 * modales (recherche, reprise, raccourcis, Command Center, migration…), des tiroirs (activité,
 * historique, signets, mémoire…), des panneaux plein écran (Skills, Kanban, équipe…), la cloche, et
 * les trois surcouches qu'App.tsx gardait en état local (sous-agents, diagnostics, /btw).
 */
const OVERLAYS = [
  'showSettings',
  'showGlobalSearch',
  'showResumeChooser',
  'showShortcutsDialog',
  'showFleetCommandCenter',
  'showActivityFeed',
  'showFileActivity',
  'showSessionInsights',
  'showConversationHistory',
  'showBookmarksPanel',
  'showMemoryEditor',
  'showSkillsManager',
  'showKanban',
  'showTeamPanel',
  'showMissionBoard',
  'showCompanionPanel',
  'showNotificationCenter',
  'showHelpDocs',
  'showEvolutionPanel',
  'showFocusView',
  'showLiveLauncher',
  // Pas `showAutonomyPanel` ni `showReasoningViewer` : ce sont des onglets rc-dock ancrés DANS la
  // conversation (DockWorkspace), ils ne recouvrent aucune destination (vérifié dans DockWorkspace.tsx).
  'showSubAgentDashboard',
  'showDiagnostics',
  'showBtwQuickAsk',
] as const;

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

type Start = 'reglages' | 'tout-ouvert';

function reset(start: Start) {
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  // Tout fermer d'abord : `setState` fusionne, un cas ne doit pas hériter des surcouches du précédent.
  const open: Record<string, boolean> = Object.fromEntries(OVERLAYS.map((k) => [k, false]));
  if (start === 'reglages') open.showSettings = true;
  else for (const k of OVERLAYS) open[k] = true;
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [known],
    activeSessionId: 'known',
    openTabs: [{ id: 'tab-known', sessionId: 'known', title: known.title }],
    // Point de départ volontairement différent de toutes les destinations testées : Atelier/Médias,
    // sauf pour la destination Atelier où l'on part de Flotte.
    primaryView: 'atelier',
    primarySection: 'library',
    developerMode: false,
    settingsTab: 'api',
    showOnboardingTour: false,
    showCommandPalette: false,
    permissionMode: 'default',
    workingDir: '/tmp/projet',
    activeProjectId: null,
    ...open,
  } as never);
}

/** Reproduit la règle d'App.tsx : Réglages par-dessus le shell, shell rendu invisible dessous. */
function Host({ palette, titlebar }: { palette: boolean; titlebar: boolean }) {
  useIPC({ listen: true }); // Same subscription owner as App.tsx.
  const showSettings = useAppStore((s) => s.showSettings);
  return React.createElement(
    'div',
    null,
    titlebar ? React.createElement(Titlebar) : null,
    React.createElement(NewShell, { onboardingActive: false, settingsOpen: showSettings }),
    showSettings ? React.createElement('div', { 'data-testid': 'settings-panel' }) : null,
    palette
      ? React.createElement(CommandPalette, {
          onClose: () => useAppStore.getState().setShowCommandPalette(false),
          onNewSession: () => useAppStore.getState().startNewSession(),
          onResumeSession: vi.fn(),
          // Comme App.tsx : `onOpenSettings={() => setShowSettings(true)}`.
          onOpenSettings: () => useAppStore.getState().setShowSettings(true),
          onToggleTheme: vi.fn(),
          onShowShortcuts: vi.fn(),
          isDark: false,
        })
      : null,
  );
}

const PALETTE_LABEL: Record<Dest, string> = {
  home: 'Go to Home',
  threads: 'Go to Threads',
  studio: 'Go to App Studio',
  atelier: 'Go to Atelier',
  fleet: 'Go to Fleet',
};

/** Une ancienne valeur (état persisté, ancien lien) qui atterrit sur la destination. */
const LEGACY_FOR: Partial<Record<Dest, string>> = {
  threads: 'plan',
  studio: 'studio',
  atelier: 'videostudio',
  fleet: 'os',
};

interface Origin {
  name: string;
  dests: readonly Dest[];
  palette?: boolean;
  titlebar?: boolean;
  run: (dest: Dest) => void | Promise<void>;
}

const ALL: readonly Dest[] = ['home', 'threads', 'studio', 'atelier', 'fleet'];

const ORIGINS: Origin[] = [
  { name: 'rail', dests: ALL, run: (d) => { fireEvent.click(screen.getByTestId(`rail-${d}`)); } },
  {
    name: 'Ctrl K (vraie palette)',
    dests: ALL,
    palette: true,
    run: (d) => {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: PALETTE_LABEL[d] } });
      fireEvent.click(screen.getByText(PALETTE_LABEL[d]));
    },
  },
  { name: 'lien interne (setPrimaryView)', dests: ALL, run: (d) => useAppStore.getState().setPrimaryView(d) },
  {
    name: 'ancien identifiant',
    dests: ['threads', 'studio', 'atelier', 'fleet'],
    run: (d) => useAppStore.getState().setPrimaryView(LEGACY_FOR[d] as never),
  },
  // App.tsx, gestionnaire de ⌘B : `setPrimaryView('advanced')` (Flotte/Avancé, mode développeur).
  { name: 'raccourci Ctrl+B', dests: ['fleet'], run: () => useAppStore.getState().setPrimaryView('advanced') },
  { name: 'ouverture de session (openSession)', dests: ['threads'], run: () => useAppStore.getState().openSession('known') },
  {
    name: 'nav-server __navigate(session)',
    dests: ['threads'],
    run: () => {
      (window as unknown as { __navigate: (p: string, t?: string, s?: string) => boolean }).__navigate('session', undefined, 'known');
    },
  },
  {
    name: 'nav-server __navigate(welcome)',
    dests: ['home'],
    run: () => {
      (window as unknown as { __navigate: (p: string) => boolean }).__navigate('welcome');
    },
  },
  { name: 'nouvelle session (Ctrl K, menu)', dests: ['home'], run: () => useAppStore.getState().startNewSession() },
  {
    name: 'IPC new-session (vrai useIPC)',
    dests: ['home'],
    run: async () => {
      await waitFor(() => expect(ipc.listener).not.toBeNull());
      ipc.listener!({ type: 'new-session' });
    },
  },
  {
    name: 'barre de titre (nom de l’application)',
    dests: ['home'],
    titlebar: true,
    run: () => { fireEvent.click(screen.getByRole('button', { name: APP_NAME })); },
  },
];

const CASES = ORIGINS.flatMap((o) =>
  o.dests.flatMap((d) => (['reglages', 'tout-ouvert'] as const).map((start) => [o.name, d, start, o] as const)),
);

/** La destination est-elle réellement montrée (et non montée derrière un panneau) ? */
async function expectShown(dest: Dest) {
  expect(screen.queryByTestId('settings-panel'), 'Réglages ne doit plus recouvrir la destination').toBeNull();
  const shellBody = screen.getByTestId('new-shell').firstElementChild as HTMLElement;
  expect(shellBody.className.split(/\s+/)).not.toContain('invisible');
  if (dest === 'home') {
    expect(await screen.findByTestId('view-home')).toBeTruthy();
  } else if (dest === 'threads') {
    // Fils montre sa section : la conversation (section chat) ou Plan / Activité / Fichiers.
    const section = useAppStore.getState().primarySection;
    if (section === 'chat') {
      const dock = await screen.findByTestId('view-dock');
      expect(dock.parentElement!.className.split(/\s+/)).not.toContain('hidden');
    } else {
      expect(await screen.findByTestId(`view-${section}`)).toBeTruthy();
    }
  } else if (dest === 'studio') {
    expect(await screen.findByTestId('view-studio')).toBeTruthy();
  } else if (dest === 'atelier') {
    await waitFor(() =>
      expect(['view-creations', 'view-library', 'view-videostudio', 'view-meeting'].some((id) => screen.queryByTestId(id))).toBe(true),
    );
  } else {
    await waitFor(() => expect(['view-mission', 'view-labs', 'view-advanced'].some((id) => screen.queryByTestId(id))).toBe(true));
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => cleanup());

describe('E7 reprise 3 — toute navigation montre la destination et ferme les surcouches', () => {
  it.each(CASES)('%s → %s, départ « %s »', async (_name, dest, start, origin) => {
    reset(start);
    if (dest === 'atelier') useAppStore.setState({ primaryView: 'fleet', primarySection: 'mission' } as never);
    render(React.createElement(Host, { palette: Boolean(origin.palette), titlebar: Boolean(origin.titlebar) }));
    await act(async () => {
      await origin.run(dest);
    });
    const s = useAppStore.getState() as unknown as Record<string, unknown>;
    expect(s.primaryView).toBe(dest);
    const stillOpen = OVERLAYS.filter((k) => s[k] === true);
    expect(stillOpen, 'surcouches restées ouvertes après la navigation').toEqual([]);
    await expectShown(dest);
  });
});

describe('E7 reprise 3 — réconcilier sans tout fermer', () => {
  it('ancienne valeur « capabilities » : Réglages s’ouvre sur son onglet, les autres surcouches se ferment, la destination ne change pas', () => {
    reset('tout-ouvert');
    act(() => useAppStore.getState().setPrimaryView('capabilities'));
    const s = useAppStore.getState() as unknown as Record<string, unknown>;
    expect(s).toMatchObject({ showSettings: true, settingsTab: 'capabilities', primaryView: 'atelier' });
    expect(OVERLAYS.filter((k) => k !== 'showSettings' && s[k] === true)).toEqual([]);
  });

  // Ouvrir Réglages est aussi une navigation : Réglages s'affiche par-dessus la destination courante,
  // les autres surcouches (tiroir, modale, cloche) se ferment, sinon elles resteraient au-dessus de lui.
  it.each([
    ['bouton Réglages du rail (vrai NewShell)', false, () => fireEvent.click(screen.getByTestId('rail-settings'))],
    ['Ctrl K « Settings » (vraie palette)', true, () => {
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'settings' } });
      fireEvent.click(screen.getByText('Open settings panel'));
    }],
    ['raccourci clavier et liens internes (setShowSettings(true))', false, () => useAppStore.getState().setShowSettings(true)],
    ['IPC « navigate: settings » (vrai useIPC)', false, async () => {
      await waitFor(() => expect(ipc.listener).not.toBeNull());
      ipc.listener!({ type: 'navigate', payload: 'settings' });
    }],
    ['nav-server __navigate(settings, capabilities)', false, () => {
      (window as unknown as { __navigate: (p: string, t?: string) => boolean }).__navigate('settings', 'capabilities');
    }],
  ] as const)('%s : Réglages s’ouvre, les autres surcouches se ferment, la destination ne change pas', async (_name, palette, run) => {
    reset('tout-ouvert');
    useAppStore.setState({ showSettings: false } as never);
    render(React.createElement(Host, { palette, titlebar: false }));
    await act(async () => {
      await run();
    });
    const s = useAppStore.getState() as unknown as Record<string, unknown>;
    expect(s).toMatchObject({ showSettings: true, primaryView: 'atelier' });
    expect(OVERLAYS.filter((k) => k !== 'showSettings' && s[k] === true)).toEqual([]);
    expect(screen.getByTestId('settings-panel')).toBeTruthy();
  });

  it('une capacité qui navigue PUIS ouvre son panneau garde ce panneau (Ctrl K « Autonomy »)', () => {
    reset('reglages');
    render(React.createElement(Host, { palette: true, titlebar: false }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Autonomy' } });
    fireEvent.click(screen.getByText('Autonomy'));
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'threads', showSettings: false, showAutonomyPanel: true });
  });

  it('les préférences d’affichage et les opérations en cours ne sont pas des surcouches de navigation', () => {
    reset('reglages');
    useAppStore.setState({ showFlightPlan: true, showComputerUseOverlay: true, showBrowserOperatorOverlay: true } as never);
    act(() => useAppStore.getState().setPrimaryView('studio'));
    expect(useAppStore.getState()).toMatchObject({ showFlightPlan: true, showComputerUseOverlay: true, showBrowserOperatorOverlay: true });
  });
});
