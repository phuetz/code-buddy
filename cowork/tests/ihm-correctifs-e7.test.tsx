/**
 * @vitest-environment jsdom
 *
 * Cowork E7 — correctifs des défauts d'interface relevés par la recette du 11/10/2026
 * (`Partage/20261011-cowork-e7-recette-ihm/auteur/RAPPORT.md`). Un bloc par défaut.
 */
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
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
vi.mock('../src/renderer/components/FileActivityPanel', () => ({ FileActivityPanel: marker('view-workspace') }));
vi.mock('../src/renderer/components/HomeView', () => ({ HomeView: marker('view-home') }));
vi.mock('../src/renderer/components/ConversationHistoryDrawer', () => ({ ConversationHistoryDrawer: marker('view-drawer') }));
vi.mock('../src/renderer/components/shell/StatusBar', () => ({ StatusBar: marker('view-statusbar') }));
vi.mock('../src/renderer/components/onboarding/OnboardingTour', () => ({
  OnboardingTour: ({ open }: { open: boolean }) =>
    open ? React.createElement('div', { 'data-testid': 'view-tour' }) : null,
}));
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
    showOnboardingTour: false,
    ...over,
  } as never);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  resetStore();
});
afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('DEF-01 — un seul accueil au premier lancement', () => {
  it("l'assistant fermé (passé ou terminé), la visite guidée ne s'ouvre pas derrière lui", () => {
    // App monte le shell avant d'avoir lu la configuration, puis découvre que l'assistant est requis.
    const view = render(React.createElement(NewShell, { onboardingActive: false }));
    act(() => view.rerender(React.createElement(NewShell, { onboardingActive: true })));
    expect(screen.queryByTestId('view-tour')).toBeNull();
    act(() => view.rerender(React.createElement(NewShell, { onboardingActive: false })));
    expect(screen.queryByTestId('view-tour')).toBeNull();
    expect(localStorage.getItem('cowork.tourSeen')).toBe('1');
  });

  it("au lancement suivant, la visite ne revient pas d'elle-même", () => {
    const first = render(React.createElement(NewShell, { onboardingActive: true }));
    act(() => first.rerender(React.createElement(NewShell, { onboardingActive: false })));
    first.unmount();
    useAppStore.setState({ showOnboardingTour: false } as never);
    render(React.createElement(NewShell, { onboardingActive: false }));
    expect(screen.queryByTestId('view-tour')).toBeNull();
  });

  it("sans assistant (déjà configuré), la visite s'ouvre une fois, puis reste accessible à la demande", () => {
    render(React.createElement(NewShell, { onboardingActive: false }));
    expect(screen.getByTestId('view-tour')).toBeTruthy();
  });

  it('la visite demandée par Ctrl K reste possible après l’assistant', () => {
    const view = render(React.createElement(NewShell, { onboardingActive: true }));
    act(() => view.rerender(React.createElement(NewShell, { onboardingActive: false })));
    act(() => useAppStore.getState().setShowOnboardingTour(true));
    expect(screen.getByTestId('view-tour')).toBeTruthy();
  });
});

describe('DEF-07 — rail : pastille sur l’icône, libellé dessous, contraste AA', () => {
  it('la pastille active n’entoure que l’icône ; le libellé, hors pastille, suit text-foreground', () => {
    localStorage.setItem('cowork.tourSeen', '1');
    render(React.createElement(NewShell, { onboardingActive: false }));
    const nav = screen.getByTestId('shell-rail');
    expect(nav.className).toMatch(/\bw-rail\b/);
    const home = screen.getByTestId('rail-home');
    expect(home.getAttribute('aria-current')).toBe('page');
    const [pill, label] = Array.from(home.children) as HTMLElement[];
    expect(pill.className).toMatch(/\bbg-accent\b/);
    expect(pill.className).toMatch(/\btext-accent-foreground\b/);
    expect(pill.querySelector('svg')).toBeTruthy();
    expect(pill.textContent).toBe('');
    expect(label.textContent).toBe(i18n.t('shell.rail.home.label'));
    expect(label.className).toMatch(/\btext-foreground\b/);
    expect(home.className).not.toMatch(/\bbg-accent\b/);
  });

  it('aucun emoji dans les entrées du rail (icônes au trait de la même famille que l’interface)', () => {
    localStorage.setItem('cowork.tourSeen', '1');
    render(React.createElement(NewShell, { onboardingActive: false }));
    for (const id of ['home', 'threads', 'studio', 'atelier', 'fleet', 'history', 'settings']) {
      const entry = screen.getByTestId(`rail-${id}`);
      expect(entry.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(entry.querySelector('svg')).toBeTruthy();
    }
  });

  it('les couleurs de l’état actif passent AA dans chaque thème (jetons de globals.css)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/styles/globals.css'), 'utf8');
    const lum = (hex: string) => {
      const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const blocks = css.split('}').filter((block) => /--color-accent:\s*#/.test(block) && /--color-on-accent:\s*#/.test(block));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const block of blocks) {
      const accent = /--color-accent:\s*(#[0-9a-fA-F]{6})/.exec(block)![1];
      const onAccent = /--color-on-accent:\s*(#[0-9a-fA-F]{6})/.exec(block)![1];
      expect(ratio(accent, onAccent), `${accent} / ${onAccent}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('Contraste de l’état actif — même cause que DEF-07 partout dans le rendu', () => {
  it('aucun composant ne pose text-foreground sur bg-accent (2,09:1 en sombre, 3,04:1 en clair)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(process.cwd(), 'src/renderer');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name)) {
          fs.readFileSync(full, 'utf8').split('\n').forEach((line, index) => {
            if (/(^|[\s'"`])bg-accent\s+text-foreground\b/.test(line)) offenders.push(`${path.relative(root, full)}:${index + 1}`);
          });
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
