/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — « Rail à cinq, avec les anciennes vues en alias ».
 *
 * Critères du plan :
 *  - rail ≤ 5 entrées, plus Réglages ;
 *  - un test par ancienne valeur (les 14) : elle atterrit sur la bonne destination ;
 *  - un état persisté avec une ancienne valeur se recharge sur la bonne destination ;
 *  - Ctrl K ouvre la destination au lieu d'empiler un panneau ;
 *  - une seule langue par écran pour les nouveaux libellés (en, fr, zh).
 *
 * Les vues lourdes sont remplacées par des marqueurs : on vérifie QUELLE vue le shell monte,
 * pas ce qu'elle contient.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import {
  LEGACY_PRIMARY_VIEWS,
  PRIMARY_VIEWS,
  PRIMARY_VIEW_STORAGE_KEY,
  DEVELOPER_MODE_STORAGE_KEY,
  readPersistedView,
  type LegacyPrimaryView,
  type PrimaryView,
  type PrimarySection,
} from '../src/renderer/store/primary-view';
import { NewShell } from '../src/renderer/components/NewShell';
import { CommandPalette } from '../src/renderer/components/CommandPalette';

interface Landing {
  view: PrimaryView | null;
  section: PrimarySection | null;
  settingsTab?: string;
  developer?: boolean;
  /** Marqueur monté par le shell ; `null` quand la destination n'est pas rendue ici. */
  marker: string | null;
  /** E8 : onglet du panneau Résultat ouvert sur le fil actif (anciennes vues Activité / Fichiers). */
  resultTab?: 'journal' | 'files';
}

/**
 * Les 14 anciennes valeurs de `PrimaryView` et la destination où chacune doit atterrir (plan E7).
 * `chat` dépend de la session active, il a donc deux lignes.
 *
 * E8 : Activité et Fichiers ne sont plus des sections de Fils. Avec une session, ils ouvrent la
 * conversation du fil et son panneau Résultat sur Journal / Fichiers ; sans session, Fils montre la
 * liste des fils et l'invitation à en choisir un (pas l'Accueil).
 */
const LEGACY_LANDINGS: Array<{ old: LegacyPrimaryView; session?: boolean; landing: Landing }> = [
  { old: 'chat', landing: { view: 'home', section: null, marker: 'view-home' } },
  { old: 'chat', session: true, landing: { view: 'threads', section: 'chat', marker: 'view-dock' } },
  { old: 'plan', landing: { view: 'threads', section: 'plan', marker: 'view-plan' } },
  { old: 'activity', landing: { view: 'threads', section: 'chat', marker: 'threads-landing' } },
  { old: 'activity', session: true, landing: { view: 'threads', section: 'chat', resultTab: 'journal', marker: 'view-dock' } },
  { old: 'workspace', landing: { view: 'threads', section: 'chat', marker: 'threads-landing' } },
  { old: 'workspace', session: true, landing: { view: 'threads', section: 'chat', resultTab: 'files', marker: 'view-dock' } },
  { old: 'studio', landing: { view: 'studio', section: null, marker: 'view-studio' } },
  { old: 'creations', landing: { view: 'atelier', section: 'creations', marker: 'view-creations' } },
  { old: 'library', landing: { view: 'atelier', section: 'library', marker: 'view-library' } },
  { old: 'videostudio', landing: { view: 'atelier', section: 'videostudio', marker: 'view-videostudio' } },
  { old: 'meeting', landing: { view: 'atelier', section: 'meeting', marker: 'view-meeting' } },
  { old: 'os', landing: { view: 'fleet', section: 'mission', marker: 'view-mission' } },
  { old: 'assistant', landing: { view: null, section: null, settingsTab: 'assistant', marker: null } },
  { old: 'capabilities', landing: { view: null, section: null, settingsTab: 'capabilities', marker: null } },
  { old: 'labs', landing: { view: 'fleet', section: 'labs', developer: true, marker: 'view-labs' } },
  { old: 'advanced', landing: { view: 'fleet', section: 'advanced', developer: true, marker: 'view-advanced' } },
];

function resetStore(over: Record<string, unknown> = {}) {
  localStorage.clear();
  useAppStore.setState({
    sessions: [],
    activeSessionId: null,
    primaryView: 'home',
    primarySection: null,
    developerMode: false,
    showSettings: false,
    settingsTab: null,
    showFleetCommandCenter: false,
    showOnboardingTour: false,
    resultPanels: {},
    ...over,
  } as never);
}

function withSession(on: boolean): Record<string, unknown> {
  return on
    ? {
        activeSessionId: 's1',
        sessions: [
          { id: 's1', title: 'Une session', status: 'idle', mountedPaths: [], allowedTools: [], memoryEnabled: true, createdAt: 1, updatedAt: 2 },
        ],
      }
    : {};
}

beforeEach(async () => {
  localStorage.setItem('cowork.tourSeen', '1');
  await i18n.changeLanguage('en');
  resetStore();
});
afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('E7 — le rail', () => {
  it('compte au plus 5 entrées, plus Réglages', () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    const entries = Array.from(document.querySelectorAll('[data-rail-destination]')).map((el) =>
      el.getAttribute('data-rail-destination'),
    );
    expect(entries.length).toBeLessThanOrEqual(5);
    expect(entries).toEqual([...PRIMARY_VIEWS]);
    // Aucune des anciennes entrées n'a gardé son bouton.
    for (const old of LEGACY_PRIMARY_VIEWS) {
      if ((PRIMARY_VIEWS as readonly string[]).includes(old)) continue;
      expect(screen.queryByTestId(`rail-${old}`), `rail-${old} ne doit plus exister`).toBeNull();
    }
    // Réglages est un bouton à part, hors des cinq destinations.
    const settings = screen.getByTestId('rail-settings');
    expect(settings.hasAttribute('data-rail-destination')).toBe(false);
    expect(useAppStore.getState().showSettings).toBe(false);
    fireEvent.click(settings);
    expect(useAppStore.getState().showSettings).toBe(true);
  });

  it('un profil neuf (mode développeur éteint) ne propose ni Labs ni Avancé', async () => {
    resetStore({ primaryView: 'fleet', primarySection: 'mission' });
    render(React.createElement(NewShell, { onboardingActive: false }));
    expect(await screen.findByTestId('view-mission')).toBeTruthy();
    expect(screen.queryByTestId('section-labs')).toBeNull();
    expect(screen.queryByTestId('section-advanced')).toBeNull();
  });

  it('cliquer une entrée ouvre sa destination et marque aria-current', async () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    fireEvent.click(screen.getByTestId('rail-atelier'));
    expect(useAppStore.getState().primaryView).toBe('atelier');
    expect(screen.getByTestId('rail-atelier').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('rail-home').getAttribute('aria-current')).toBeNull();
    expect(await screen.findByTestId('view-creations')).toBeTruthy();
  });

  it('les sous-vues d’une destination restent joignables (Plan sous Fils ; Activité et Fichiers dans Résultat, E8)', () => {
    resetStore(withSession(true));
    useAppStore.getState().setPrimaryView('threads');
    render(React.createElement(NewShell, { onboardingActive: false }));
    expect(screen.getByTestId('view-dock').parentElement?.className).not.toContain('hidden');
    expect(screen.queryByTestId('section-activity')).toBeNull();
    expect(screen.queryByTestId('section-workspace')).toBeNull();
    fireEvent.click(screen.getByTestId('section-plan'));
    expect(screen.getByTestId('view-plan')).toBeTruthy();
    expect(screen.getByTestId('section-plan').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByTestId('section-chat'));
    expect(screen.queryByTestId('view-plan')).toBeNull();
    // Anciennes sections : la conversation du fil, panneau Résultat sur l'onglet correspondant.
    act(() => useAppStore.getState().setPrimaryView('threads', 'activity' as never));
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'threads', primarySection: 'chat' });
    expect(useAppStore.getState().resultPanels.s1).toMatchObject({ open: true, tab: 'journal' });
    act(() => useAppStore.getState().setPrimaryView('threads', 'workspace' as never));
    expect(useAppStore.getState().resultPanels.s1).toMatchObject({ open: true, tab: 'files' });
    expect(screen.getByTestId('view-dock').parentElement?.className).not.toContain('hidden');
  });
});

describe('E7 — une ancienne valeur atterrit sur la bonne destination', () => {
  it('couvre exactement les 14 anciennes valeurs', () => {
    expect(new Set(LEGACY_LANDINGS.map((l) => l.old))).toEqual(new Set(LEGACY_PRIMARY_VIEWS));
    expect(LEGACY_PRIMARY_VIEWS).toHaveLength(14);
  });

  describe.each(LEGACY_LANDINGS)('setPrimaryView($old)', ({ old, session, landing }) => {
    const title = `${old}${session ? ' avec session' : ''}`;

    it(`${title} : état du store`, () => {
      resetStore({ ...withSession(Boolean(session)), primaryView: 'studio', primarySection: null });
      useAppStore.getState().setPrimaryView(old);
      const s = useAppStore.getState();
      // `view: null` = on ne quitte pas la destination courante (ici `studio`).
      expect(s.primaryView).toBe(landing.view ?? 'studio');
      if (landing.view) expect(s.primarySection).toBe(landing.section);
      expect(s.developerMode).toBe(Boolean(landing.developer));
      expect(s.showSettings).toBe(Boolean(landing.settingsTab));
      if (landing.settingsTab) expect(s.settingsTab).toBe(landing.settingsTab);
      if (landing.resultTab) expect(s.resultPanels.s1).toMatchObject({ open: true, tab: landing.resultTab });
      else if (session) expect(s.resultPanels.s1?.open ?? false).toBe(false);
    });

    it(`${title} : vue montée par le shell`, async () => {
      resetStore(withSession(Boolean(session)));
      act(() => useAppStore.getState().setPrimaryView(old));
      render(React.createElement(NewShell, { onboardingActive: false }));
      if (landing.marker === null) {
        // `assistant` et `capabilities` ouvrent Réglages et laissent la destination courante (Accueil) en place.
        expect(await screen.findByTestId('view-home')).toBeTruthy();
        expect(screen.getByTestId('rail-home').getAttribute('aria-current')).toBe('page');
        expect(useAppStore.getState().showSettings).toBe(true);
        return;
      }
      expect(await screen.findByTestId(landing.marker)).toBeTruthy();
      if (landing.view) {
        expect(screen.getByTestId(`rail-${landing.view}`).getAttribute('aria-current')).toBe('page');
      }
    });

    it(`${title} : un état brut qui porte encore l’ancienne valeur s’affiche au même endroit`, async () => {
      // `setState` direct, sans passer par le setter : état restauré, test ou extension.
      resetStore({ ...withSession(Boolean(session)), primaryView: old, primarySection: null, developerMode: true });
      render(React.createElement(NewShell, { onboardingActive: false }));
      if (landing.marker === null) {
        // Valeur sans destination propre : le shell ne plante pas et retombe sur Accueil.
        expect(await screen.findByTestId('view-home')).toBeTruthy();
        return;
      }
      expect(await screen.findByTestId(landing.marker)).toBeTruthy();
    });
  });

  it('une valeur inconnue ne change rien', () => {
    resetStore({ primaryView: 'atelier', primarySection: 'library' });
    useAppStore.getState().setPrimaryView('nimporte-quoi' as never);
    expect(useAppStore.getState().primaryView).toBe('atelier');
    expect(useAppStore.getState().primarySection).toBe('library');
  });

  it('une section qui n’appartient pas à la destination retombe sur la section par défaut', () => {
    useAppStore.getState().setPrimaryView('atelier', 'plan');
    expect(useAppStore.getState().primarySection).toBe('creations');
  });
});

describe('E7 — un état persisté avec une ancienne valeur se recharge sur la bonne destination', () => {
  it.each(LEGACY_LANDINGS.filter((l) => !l.session))('readPersistedView : $old', ({ old, landing }) => {
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, old);
    const restored = readPersistedView(true);
    // `assistant` et `capabilities` : Accueil dessous, Réglages ouvert sur leur onglet.
    expect(restored.view).toBe(landing.view ?? 'home');
    expect(restored.section).toBe(landing.view ? landing.section : null);
    expect(restored.settingsTab).toBe(landing.settingsTab);
  });

  it('une section de développeur est repliée tant que le mode est éteint', () => {
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, 'labs');
    expect(readPersistedView(false)).toEqual({ view: 'fleet', section: 'mission' });
    expect(readPersistedView(true)).toEqual({ view: 'fleet', section: 'labs' });
  });

  it('E8 : Fils/Activité ou Fils/Fichiers persistés par une version E7 se relisent sur la conversation de Fils', () => {
    for (const section of ['activity', 'workspace']) {
      localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, JSON.stringify({ view: 'threads', section }));
      expect(readPersistedView(false)).toEqual({ view: 'threads', section: 'chat' });
    }
  });

  it('un JSON illisible ou une valeur inconnue donne l’accueil', () => {
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, '{pas du json');
    expect(readPersistedView(false)).toEqual({ view: 'home', section: null });
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, 'inconnue');
    expect(readPersistedView(false)).toEqual({ view: 'home', section: null });
  });

  it.each([
    ['videostudio', 'atelier', 'videostudio'],
    ['os', 'fleet', 'mission'],
    ['library', 'atelier', 'library'],
    ['activity', 'threads', 'chat'],
  ])('le store rechargé avec « %s » persisté démarre sur %s / %s', async (old, view, section) => {
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, old);
    vi.resetModules();
    const fresh = await import('../src/renderer/store');
    expect(fresh.useAppStore.getState().primaryView).toBe(view);
    expect(fresh.useAppStore.getState().primarySection).toBe(section);
  });

  it.each([['assistant', 'assistant'], ['capabilities', 'capabilities']])('le store rechargé avec « %s » persisté ouvre Réglages sur l’onglet %s', async (old, tab) => {
    localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, old);
    vi.resetModules();
    const fresh = await import('../src/renderer/store');
    expect(fresh.useAppStore.getState()).toMatchObject({ primaryView: 'home', showSettings: true, settingsTab: tab });
  });

  it('ce que le setter écrit se relit à l’identique après rechargement', async () => {
    useAppStore.getState().setPrimaryView('atelier', 'library');
    expect(JSON.parse(localStorage.getItem(PRIMARY_VIEW_STORAGE_KEY)!)).toEqual({ view: 'atelier', section: 'library' });
    vi.resetModules();
    const fresh = await import('../src/renderer/store');
    expect(fresh.useAppStore.getState()).toMatchObject({ primaryView: 'atelier', primarySection: 'library' });
  });

  it('une ancienne valeur de développeur (ou ⌘B) allume le mode pour la session seulement, il n’est PAS persisté', async () => {
    useAppStore.getState().setPrimaryView('advanced');
    expect(useAppStore.getState()).toMatchObject({ developerMode: true, primaryView: 'fleet', primarySection: 'advanced' });
    expect(localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBeNull();
    vi.resetModules();
    const fresh = await import('../src/renderer/store');
    // Rechargé : la destination Flotte revient, le mode développeur non, donc la section Avancé est repliée.
    expect(fresh.useAppStore.getState()).toMatchObject({ developerMode: false, primaryView: 'fleet', primarySection: 'mission' });
  });

  it('seul l’interrupteur explicite (setDeveloperMode, E13) persiste le mode développeur', async () => {
    useAppStore.getState().setDeveloperMode(true);
    expect(localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBe('1');
    useAppStore.getState().setPrimaryView('fleet', 'labs');
    vi.resetModules();
    const fresh = await import('../src/renderer/store');
    expect(fresh.useAppStore.getState()).toMatchObject({ developerMode: true, primaryView: 'fleet', primarySection: 'labs' });
  });

  it('rendu : « videostudio » puis « os » rouverts depuis l’état persisté montent la bonne vue', async () => {
    for (const [old, markerId] of [['videostudio', 'view-videostudio'], ['os', 'view-mission']] as const) {
      localStorage.setItem(PRIMARY_VIEW_STORAGE_KEY, old);
      vi.resetModules();
      const fresh = await import('../src/renderer/store');
      const { NewShell: FreshShell } = await import('../src/renderer/components/NewShell');
      void fresh;
      render(React.createElement(FreshShell, { onboardingActive: false }));
      expect(await screen.findByTestId(markerId)).toBeTruthy();
      cleanup();
    }
  });
});

describe('E7 — Ctrl K ouvre la destination', () => {
  function openPalette(query: string) {
    render(
      React.createElement(CommandPalette, {
        onClose: vi.fn(),
        onNewSession: vi.fn(),
        onResumeSession: vi.fn(),
        onOpenSettings: vi.fn(),
        onToggleTheme: vi.fn(),
        onShowShortcuts: vi.fn(),
        isDark: false,
      }),
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: query } });
  }

  it.each([
    ['Go to Home', 'home'],
    ['Go to Threads', 'threads'],
    ['Go to App Studio', 'studio'],
    ['Go to Atelier', 'atelier'],
    ['Go to Fleet', 'fleet'],
  ])('« %s » ouvre la destination %s sans ouvrir de panneau', (label, view) => {
    const flags = (st: Record<string, unknown>) => Object.keys(st).filter((k) => k.startsWith('show') && st[k] === true);
    const before = flags(useAppStore.getState() as unknown as Record<string, unknown>);
    openPalette(label);
    fireEvent.click(screen.getByText(label));
    const s = useAppStore.getState() as unknown as Record<string, unknown>;
    expect(s.primaryView).toBe(view);
    expect(flags(s), 'aucun panneau ne doit s’empiler').toEqual(before);
  });

  it('« Fleet — Command Center » ouvre la destination Flotte, pas la fenêtre superposée', () => {
    openPalette('Command Center');
    fireEvent.click(screen.getByText('Fleet — Command Center'));
    expect(useAppStore.getState().primaryView).toBe('fleet');
    expect(useAppStore.getState().showFleetCommandCenter).toBe(false);
  });

  it('« Creations » et « Library » ouvrent l’Atelier sur la bonne section, sans libellé français en anglais', () => {
    openPalette('Creations');
    expect(screen.queryByText('Créations')).toBeNull();
    fireEvent.click(screen.getByText('Creations'));
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'atelier', primarySection: 'creations' });
    cleanup();
    openPalette('Library');
    fireEvent.click(screen.getByText('Library'));
    expect(useAppStore.getState()).toMatchObject({ primaryView: 'atelier', primarySection: 'library' });
  });

  it('« Capabilities » ouvre Réglages sur son onglet, sans changer de destination', () => {
    useAppStore.getState().setPrimaryView('atelier');
    openPalette('Capabilities');
    fireEvent.click(screen.getByText('Capabilities'));
    expect(useAppStore.getState()).toMatchObject({ showSettings: true, settingsTab: 'capabilities', primaryView: 'atelier' });
  });

  it('les entrées de destination du catalogue se traduisent : fr « Bibliothèque », zh « 媒体库 »', async () => {
    for (const [lang, label] of [['fr', 'Bibliothèque'], ['zh', '媒体库']] as const) {
      await act(async () => {
        await i18n.changeLanguage(lang);
      });
      openPalette(label);
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.queryByText('Library')).toBeNull();
      cleanup();
    }
  });

  it('les libellés de destination suivent la langue active', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    openPalette('Aller à : Flotte');
    expect(screen.getByText('Aller à : Flotte')).toBeTruthy();
    expect(screen.queryByText('Go to Fleet')).toBeNull();
  });
});

describe('E7 — les nouveaux libellés existent en en, fr et zh', () => {
  const read = (lang: string) =>
    JSON.parse(fs.readFileSync(path.resolve(process.cwd(), `src/renderer/i18n/locales/${lang}.json`), 'utf8')) as {
      shell: { rail: Record<string, { label: string; help: string }>; section: Record<string, string>; settings: Record<string, string> };
      commandPalette: Record<string, string>;
      settings: Record<string, string>;
    };

  it.each(['en', 'fr', 'zh'])('%s', (lang) => {
    const l = read(lang);
    expect(Object.keys(l.shell.rail)).toEqual([...PRIMARY_VIEWS]);
    for (const v of PRIMARY_VIEWS) {
      expect(l.shell.rail[v]!.label.trim()).not.toBe('');
      expect(l.shell.rail[v]!.help.trim()).not.toBe('');
    }
    for (const id of ['chat', 'plan', 'activity', 'workspace', 'creations', 'library', 'videostudio', 'meeting', 'mission', 'labs', 'advanced']) {
      expect(l.shell.section[id]?.trim(), `shell.section.${id}`).toBeTruthy();
    }
    for (const k of ['label', 'title']) expect(l.shell.settings[k]?.trim(), `shell.settings.${k}`).toBeTruthy();
    expect(l.commandPalette.goTo).toContain('{{place}}');
    for (const k of ['assistantTab', 'assistantTabDesc', 'capabilitiesTab', 'capabilitiesTabDesc']) {
      expect(l.settings[k]?.trim(), `settings.${k}`).toBeTruthy();
    }
  });

  it('fr : le rail et les onglets ne contiennent pas de libellé anglais', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    resetStore(withSession(true));
    useAppStore.getState().setPrimaryView('atelier');
    render(React.createElement(NewShell, { onboardingActive: false }));
    const texts = [
      ...Array.from(document.querySelectorAll('[data-testid="shell-rail"] button')).map((b) => b.textContent ?? ''),
      ...Array.from(document.querySelectorAll('[data-testid="section-tabs"] button')).map((b) => b.textContent ?? ''),
    ].join(' | ');
    for (const english of ['Home', 'Threads', 'Fleet', 'Settings', 'Library', 'Creations', 'Meeting', 'Video Studio']) {
      expect(texts, `« ${english} » ne doit pas apparaître en français`).not.toMatch(new RegExp(`\\b${english}\\b`));
    }
    expect(texts).toContain('Accueil');
    expect(texts).toContain('Flotte');
  });
});
