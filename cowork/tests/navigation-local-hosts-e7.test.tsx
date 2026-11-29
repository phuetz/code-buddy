/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — reprise 4 : les surcouches hors `show*` obéissent aussi à la navigation.
 *
 * Défaut relevé par la 4e contre-revue sur 7aace44e40 : session ouverte, dialogue d'export ouvert par
 * son contrat réel (`cowork:open-export`), puis Ctrl K → « Go to App Studio » : la destination change,
 * mais le dialogue reste par-dessus. Cause : `sessionId` en état React local d'`ExportDialogHost`.
 * Même classe trouvée à l'inventaire de l'arbre de rendu : volet vocal de la barre de titre (état
 * local ouvert par `cowork:open-voice-chat`), aperçu de fichier et artefact (valeurs du store qui ne
 * sont pas des `show*`), menu de thème du rail (état local).
 *
 * Ici : les VRAIS NewShell, CommandPalette, ExportDialogHost + ExportDialog, Titlebar, FilePreviewPane,
 * ArtifactPanel et BtwQuickAsk. Seuls `electronAPI`, les vues lourdes et le contenu du volet vocal
 * (marqueur qui respecte `isOpen`) sont doublés. L'hôte reproduit le montage d'App.tsx ; la recette
 * Electron prouve l'App réelle.
 *
 * Puis la garde (conseil de modèles) : une surcouche avec une saisie non enregistrée demande
 * confirmation ; un refus ne change RIEN (destination, session active, surcouche, saisie).
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    invoke: vi.fn(async () => null),
    send: vi.fn(),
    on: vi.fn(() => () => {}),
    config: { get: vi.fn(async () => ({})), isConfigured: vi.fn(async () => true) },
    getSystemTheme: vi.fn(async () => false),
    window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() },
    presence: { list: vi.fn(async () => []) },
    runner: { status: vi.fn(async () => ({ runner: 'engine', engineReady: true, bootError: null })) },
    server: { status: vi.fn(async () => ({ running: false })) },
    permission: { setMode: vi.fn(async () => true) },
    session: { updateSettings: vi.fn(async () => true) },
  };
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
vi.mock('../src/renderer/components/VoiceChatOverlay', () => ({
  VoiceChatOverlay: ({ isOpen }: { isOpen: boolean }) => (isOpen ? React.createElement('div', { 'data-testid': 'voice-chat-overlay' }) : null),
}));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { clearNavigationBlockers, confirmNavigation, setNavigationBlocker } from '../src/renderer/store/navigation-guards';
import { NewShell } from '../src/renderer/components/NewShell';
import { CommandPalette } from '../src/renderer/components/CommandPalette';
import { ExportDialogHost } from '../src/renderer/components/ExportDialogHost';
import { Titlebar } from '../src/renderer/components/Titlebar';
import { FilePreviewPane } from '../src/renderer/components/FilePreviewPane';
import { ArtifactPanel } from '../src/renderer/components/ArtifactPanel';
import { BtwQuickAsk } from '../src/renderer/components/BtwQuickAsk';
import { APP_NAME } from '../src/renderer/brand';

type Dest = 'home' | 'threads' | 'studio' | 'atelier' | 'fleet';
const ALL: readonly Dest[] = ['home', 'threads', 'studio', 'atelier', 'fleet'];
const PALETTE_LABEL: Record<Dest, string> = {
  home: 'Go to Home',
  threads: 'Go to Threads',
  studio: 'Go to App Studio',
  atelier: 'Go to Atelier',
  fleet: 'Go to Fleet',
};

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

function reset(dest: Dest, withSession: boolean) {
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  clearNavigationBlockers();
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [known],
    activeSessionId: withSession ? 'known' : null,
    openTabs: withSession ? [{ id: 'tab-known', sessionId: 'known', title: known.title }] : [],
    // Départ différent de la destination visée : Atelier/Médias, ou Flotte/Pilotage pour Atelier.
    primaryView: dest === 'atelier' ? 'fleet' : 'atelier',
    primarySection: dest === 'atelier' ? 'mission' : 'library',
    developerMode: false,
    showSettings: false,
    showOnboardingTour: false,
    showCommandPalette: false,
    showBtwQuickAsk: false,
    showVoiceChatOverlay: false,
    exportSessionId: null,
    previewFilePath: null,
    activeArtifact: null,
    resultPanels: {},
    permissionMode: 'default',
    workingDir: '/tmp/projet',
    activeProjectId: null,
  } as never);
}

/** Montage d'App.tsx pour ces hôtes (même conditions de rendu). */
function Host() {
  const showSettings = useAppStore((s) => s.showSettings);
  const showBtw = useAppStore((s) => s.showBtwQuickAsk);
  const showPalette = useAppStore((s) => s.showCommandPalette);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  return React.createElement(
    'div',
    null,
    React.createElement(Titlebar),
    React.createElement(NewShell, { onboardingActive: false, settingsOpen: showSettings }),
    showSettings ? React.createElement('div', { 'data-testid': 'settings-panel' }) : null,
    React.createElement(ExportDialogHost),
    showBtw ? React.createElement(BtwQuickAsk, { onClose: () => useAppStore.getState().setShowBtwQuickAsk(false) }) : null,
    // App.tsx : `(!newShellEnabled || !activeSessionId) && <FilePreviewPane />` (idem ArtifactPanel).
    !activeSessionId ? React.createElement(FilePreviewPane) : null,
    !activeSessionId ? React.createElement('div', { 'data-testid': 'artifact-host' }, React.createElement(ArtifactPanel)) : null,
    showPalette
      ? React.createElement(CommandPalette, {
          onClose: () => useAppStore.getState().setShowCommandPalette(false),
          onNewSession: () => useAppStore.getState().startNewSession(),
          onResumeSession: vi.fn(),
          onOpenSettings: () => useAppStore.getState().setShowSettings(true),
          onToggleTheme: vi.fn(),
          onShowShortcuts: vi.fn(),
          isDark: false,
        })
      : null,
  );
}

async function viaPalette(dest: Dest) {
  act(() => useAppStore.getState().setShowCommandPalette(true));
  fireEvent.change(await screen.findByPlaceholderText(i18n.t('commandPalette.searchPlaceholder')), {
    target: { value: PALETTE_LABEL[dest] },
  });
  fireEvent.click(screen.getByText(PALETTE_LABEL[dest]));
}

async function expectShown(dest: Dest) {
  expect(useAppStore.getState().primaryView).toBe(dest);
  expect(useAppStore.getState().showCommandPalette).toBe(false);
  const shellBody = screen.getByTestId('new-shell').firstElementChild as HTMLElement;
  expect(shellBody.className.split(/\s+/)).not.toContain('invisible');
  const ids: Record<Dest, string[]> = {
    home: ['view-home'],
    // E8 : Fils sans fil choisi montre la liste des fils (threads-landing), plus l'Accueil.
    threads: ['view-dock', 'view-plan', 'threads-landing'],
    studio: ['view-studio'],
    atelier: ['view-creations', 'view-library', 'view-videostudio', 'view-meeting'],
    fleet: ['view-mission', 'view-labs', 'view-advanced'],
  };
  await waitFor(() => expect(ids[dest].some((id) => screen.queryByTestId(id))).toBe(true));
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  clearNavigationBlockers();
  vi.restoreAllMocks();
});

describe('E7 reprise 4 — dialogue d’export (contre-revue 4, P1)', () => {
  const ORIGINS = [
    ['Ctrl K (vraie palette)', viaPalette],
    ['rail', async (d: Dest) => fireEvent.click(screen.getByTestId(`rail-${d}`))],
  ] as const;
  it.each(ALL.flatMap((d) => ORIGINS.map(([name, run]) => [d, name, run] as const)))(
    'export ouvert par cowork:open-export → %s par %s : le dialogue disparaît, la destination est montrée',
    async (dest, _name, run) => {
      reset(dest, true);
      render(React.createElement(Host));
      act(() => {
        window.dispatchEvent(new CustomEvent('cowork:open-export', { detail: { sessionId: 'known' } }));
      });
      expect(await screen.findByTestId('export-dialog')).toBeTruthy();
      await run(dest);
      expect(screen.queryByTestId('export-dialog'), 'le dialogue d’export recouvre encore la destination').toBeNull();
      expect(useAppStore.getState().exportSessionId).toBeNull();
      await expectShown(dest);
    },
  );

  it('le dialogue garde le titre de la session et se ferme par son bouton', async () => {
    reset('studio', true);
    render(React.createElement(Host));
    act(() => {
      window.dispatchEvent(new CustomEvent('cowork:open-export', { detail: { sessionId: 'known' } }));
    });
    const dialog = await screen.findByTestId('export-dialog');
    expect(dialog.textContent).toContain(known.title);
    fireEvent.click(dialog);
    expect(screen.queryByTestId('export-dialog')).toBeNull();
  });
});

describe('E7 reprise 4 — autres hôtes trouvés par l’inventaire de l’arbre de rendu', () => {
  it.each(ALL)('volet vocal de la barre de titre (cowork:open-voice-chat) → %s par Ctrl K : le volet se ferme', async (dest) => {
    reset(dest, true);
    render(React.createElement(Host));
    act(() => {
      window.dispatchEvent(new Event('cowork:open-voice-chat'));
    });
    expect(await screen.findByTestId('voice-chat-overlay')).toBeTruthy();
    await viaPalette(dest);
    expect(screen.queryByTestId('voice-chat-overlay'), 'le volet vocal recouvre encore la destination').toBeNull();
    await expectShown(dest);
  });

  it.each(ALL)('aperçu de fichier et artefact (tiroirs sans session) → %s par Ctrl K : les deux tiroirs se ferment', async (dest) => {
    reset(dest, false);
    render(React.createElement(Host));
    act(() => {
      useAppStore.getState().setPreviewFilePath('/tmp/projet/notes.md');
      useAppStore.getState().setActiveArtifact({ id: 'a1', type: 'code', title: 'Artefact', source: 'const x = 1;', language: 'ts' } as never);
    });
    expect(await screen.findByTestId('file-preview-pane')).toBeTruthy();
    expect(screen.getByTestId('artifact-host').childElementCount).toBe(1);
    await viaPalette(dest);
    expect(screen.queryByTestId('file-preview-pane'), 'l’aperçu recouvre encore la destination').toBeNull();
    expect(screen.getByTestId('artifact-host').childElementCount, 'l’artefact recouvre encore la destination').toBe(0);
    await expectShown(dest);
  });

  // Avec une session, aperçu et artefact vivent DANS la conversation : la navigation ne doit pas les
  // vider, sinon Chat → Plan → Chat perdrait l'aperçu ouvert. E8 : ils appartiennent au panneau
  // Résultat DU FIL (un emplacement d'aperçu par fil), plus à un emplacement global du store.
  it.each([
    ['l’aperçu de fichier', () => useAppStore.getState().setPreviewFilePath('/tmp/projet/notes.md'), { kind: 'file', path: '/tmp/projet/notes.md' }],
    [
      'l’artefact',
      () => useAppStore.getState().setActiveArtifact({ id: 'a1', type: 'code', title: 'Artefact', source: 'const x = 1;', language: 'ts' } as never),
      { kind: 'artifact', artifact: { id: 'a1', type: 'code', title: 'Artefact', source: 'const x = 1;', language: 'ts' } },
    ],
  ] as const)('session active : Fils/Chat → Plan → Chat, puis Ctrl K → App Studio, conservent %s ancré au fil', async (_name, open, expected) => {
    reset('threads', true);
    useAppStore.setState({ primaryView: 'threads', primarySection: 'chat' } as never);
    render(React.createElement(Host));
    act(() => open());
    act(() => useAppStore.getState().setPrimaryView('threads', 'plan'));
    act(() => useAppStore.getState().setPrimaryView('threads', 'chat'));
    await viaPalette('studio');
    expect(useAppStore.getState().resultPanels.known?.preview).toEqual(expected);
    expect(useAppStore.getState().previewFilePath).toBeNull();
    expect(useAppStore.getState().activeArtifact).toBeNull();
    // Session active : App.tsx ne monte pas les tiroirs, rien ne recouvre Studio.
    expect(screen.queryByTestId('file-preview-pane')).toBeNull();
    await expectShown('studio');
  });

  it('session active + aperçu → nouvelle session : aperçu et artefact vidés, aucun tiroir ne recouvre Accueil', async () => {
    reset('home', true);
    render(React.createElement(Host));
    act(() => {
      useAppStore.getState().setPreviewFilePath('/tmp/projet/notes.md');
      useAppStore.getState().setActiveArtifact({ id: 'a1', type: 'code', title: 'Artefact', source: 'x', language: 'ts' } as never);
    });
    act(() => useAppStore.getState().startNewSession());
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: null, previewFilePath: null, activeArtifact: null });
    expect(screen.queryByTestId('file-preview-pane')).toBeNull();
    expect(screen.getByTestId('artifact-host').childElementCount).toBe(0);
    await expectShown('home');
  });

  it.each(ALL)('menu de thème du rail (état local) → %s par Ctrl K : le menu se referme', async (dest) => {
    reset(dest, true);
    render(React.createElement(Host));
    fireEvent.click(screen.getByTestId('rail-theme'));
    expect(screen.getByTestId('theme-picker')).toBeTruthy();
    await viaPalette(dest);
    await waitFor(() => expect(screen.queryByTestId('theme-picker')).toBeNull());
    await expectShown(dest);
  });
});

describe('E7 reprise 4 — garde : une saisie non enregistrée n’est pas perdue sans confirmation', () => {
  async function openBtwWithDraft(text: string) {
    act(() => useAppStore.getState().setShowBtwQuickAsk(true));
    const input = (await screen.findByTestId('btw-input')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: text } });
    return input;
  }

  it('refus : ni la destination, ni la session active, ni la surcouche, ni sa saisie ne changent', async () => {
    reset('studio', true);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(React.createElement(Host));
    await openBtwWithDraft('ma question en cours');
    await viaPalette('studio');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toBe(i18n.t('navigation.discardDraft'));
    const s = useAppStore.getState();
    expect({ view: s.primaryView, section: s.primarySection, session: s.activeSessionId, btw: s.showBtwQuickAsk }).toEqual({
      view: 'atelier',
      section: 'library',
      session: 'known',
      btw: true,
    });
    expect((screen.getByTestId('btw-input') as HTMLTextAreaElement).value).toBe('ma question en cours');
    // Une nouvelle session refusée ne vide pas non plus la session active.
    act(() => useAppStore.getState().startNewSession());
    expect(useAppStore.getState().activeSessionId).toBe('known');
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('acceptation : la navigation a lieu et la surcouche se ferme', async () => {
    reset('studio', true);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(React.createElement(Host));
    await openBtwWithDraft('ma question en cours');
    await viaPalette('studio');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('btw-input')).toBeNull();
    await expectShown('studio');
  });

  it('sans saisie, aucune confirmation n’est demandée et la surcouche se ferme', async () => {
    reset('fleet', true);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(React.createElement(Host));
    await openBtwWithDraft('   ');
    await viaPalette('fleet');
    expect(ask).not.toHaveBeenCalled();
    expect(screen.queryByTestId('btw-input')).toBeNull();
    await expectShown('fleet');
  });

  it('la garde se retire quand la surcouche se ferme (pas de confirmation fantôme)', async () => {
    reset('home', true);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(React.createElement(Host));
    await openBtwWithDraft('brouillon');
    act(() => useAppStore.getState().setShowBtwQuickAsk(false));
    act(() => useAppStore.getState().setPrimaryView('home'));
    expect(ask).not.toHaveBeenCalled();
    expect(useAppStore.getState().primaryView).toBe('home');
  });

  // Contre-revue de e66497a183 : logo « Code Buddy Studio » de la barre de titre, atteint au clavier
  // (Maj+Tab) puis Entrée, confirmation refusée → la session était quand même désactivée, Accueil
  // remplaçait la conversation. Cause : `setActiveSession(null)` AVANT la navigation gardée. Entrée et
  // Espace sur un bouton focalisé produisent un clic de `detail` 0 : même gestionnaire que la souris.
  // « Annuler » et Échap sur la confirmation native rendent tous deux `false`.
  const LOGO_START = {
    'Atelier/Médias': { primaryView: 'atelier', primarySection: 'library' },
    'Fils/conversation': { primaryView: 'threads', primarySection: 'chat' },
    'Flotte/Pilotage': { primaryView: 'fleet', primarySection: 'mission' },
  } as const;
  type LogoStart = keyof typeof LOGO_START;
  function activateLogo(how: 'clavier' | 'souris') {
    const logo = screen.getByRole('button', { name: APP_NAME });
    if (how === 'clavier') {
      logo.focus();
      expect(document.activeElement).toBe(logo);
      fireEvent.click(logo, { detail: 0 });
    } else {
      fireEvent.click(logo, { detail: 1 });
    }
  }

  it.each([
    ['clavier', 'Atelier/Médias', 'brouillon /btw'],
    ['souris', 'Fils/conversation', 'brouillon /btw'],
    ['clavier', 'Flotte/Pilotage', 'brouillon /btw'],
    ['souris', 'Atelier/Médias', 'garde du volet vocal ou de l’export'],
    ['clavier', 'Fils/conversation', 'garde du volet vocal ou de l’export'],
  ] as const)(
    'logo activé au %s depuis %s avec %s, confirmation refusée (Annuler ou Échap) : rien ne change',
    async (how, start: LogoStart, guard) => {
      reset('studio', true);
      useAppStore.setState(LOGO_START[start] as never);
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
      render(React.createElement(Host));
      if (guard === 'brouillon /btw') await openBtwWithDraft('brouillon à garder');
      else setNavigationBlocker('volet-ou-export', i18n.t('navigation.discardDraft'));
      activateLogo(how);
      expect(ask).toHaveBeenCalledTimes(1);
      const s = useAppStore.getState();
      expect(s.activeSessionId, 'session désactivée malgré le refus').toBe('known');
      expect({ view: s.primaryView, section: s.primarySection }).toEqual({
        view: LOGO_START[start].primaryView,
        section: LOGO_START[start].primarySection,
      });
      if (guard === 'brouillon /btw') {
        expect(s.showBtwQuickAsk).toBe(true);
        expect((screen.getByTestId('btw-input') as HTMLTextAreaElement).value).toBe('brouillon à garder');
      }
      // La conversation reste montrée quand on partait de Fils (le défaut affichait Accueil).
      if (start === 'Fils/conversation') {
        await expectShown('threads');
        expect(screen.queryByTestId('view-dock'), 'conversation démontée').not.toBeNull();
        expect(screen.queryByTestId('view-home'), 'Accueil remplace la conversation').toBeNull();
      }
    },
  );

  it('logo, confirmation acceptée : plus de session active, Accueil montré, /btw fermé, une seule question', async () => {
    reset('studio', true);
    useAppStore.setState(LOGO_START['Fils/conversation'] as never);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(React.createElement(Host));
    await openBtwWithDraft('brouillon abandonné');
    activateLogo('clavier');
    expect(ask).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().activeSessionId).toBeNull();
    expect(screen.queryByTestId('btw-input')).toBeNull();
    await expectShown('home');
  });

  it('logo sans garde active : aucune question, plus de session active, Accueil montré', async () => {
    reset('studio', true);
    useAppStore.setState(LOGO_START['Atelier/Médias'] as never);
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(React.createElement(Host));
    activateLogo('souris');
    expect(ask).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeSessionId).toBeNull();
    await expectShown('home');
  });

  it('module pur : sans garde vrai sans demander ; messages dédoublonnés ; refus propagé', () => {
    clearNavigationBlockers();
    const ask = vi.fn(() => false);
    expect(confirmNavigation(ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    setNavigationBlocker('a', 'm');
    setNavigationBlocker('b', 'm');
    expect(confirmNavigation(ask)).toBe(false);
    expect(ask).toHaveBeenCalledWith('m');
    setNavigationBlocker('a', null);
    setNavigationBlocker('b', null);
    expect(confirmNavigation(ask)).toBe(true);
  });
});
