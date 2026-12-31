/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4.1, étape E7, reprise 2 — une seule langue par écran pour les titres des destinations
 * Fils et Flotte, et pour le catalogue de Ctrl K.
 *
 * Relevé par la contre-revue : titres `Chat`, `Context`, `Files`, `Memory`, `Knowledge`, `Agents` (Fils)
 * et `Exchange`, `Shadow` (Flotte) restés en anglais dans une interface française, et catalogue de la
 * palette mêlant français et anglais en dur. Le test regarde ce qui est affiché, pas les fichiers de langue.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

function marker(id: string) {
  return () => React.createElement('div', { 'data-testid': id });
}
vi.mock('../src/renderer/components/ChatView', () => ({ ChatView: marker('view-chat') }));
vi.mock('../src/renderer/components/AutonomyPanel', () => ({ AutonomyPanel: marker('view-autonomy') }));
vi.mock('../src/renderer/components/ReasoningTraceViewer', () => ({ ReasoningTraceViewer: marker('view-reasoning') }));
vi.mock('../src/renderer/components/FilePreviewPane', () => ({ FilePreviewPane: marker('view-preview') }));
vi.mock('../src/renderer/components/WelcomeView', () => ({ WelcomeView: marker('view-welcome') }));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { CAPABILITY_COMMANDS, capabilityI18nKey } from '../src/renderer/components/command-palette-capabilities';
import { CommandPalette } from '../src/renderer/components/CommandPalette';
import { DockWorkspace } from '../src/renderer/components/DockWorkspace';
import { IntentProofPanel } from '../src/renderer/components/os/IntentProofPanel';

const localesDir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
type Json = Record<string, unknown>;
const readLocale = (lang: string): Json => JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8')) as Json;
const get = (obj: unknown, dotted: string): unknown => dotted.split('.').reduce<unknown>((o, k) => (o as Json | undefined)?.[k], obj);

async function lang(l: 'en' | 'fr' | 'zh') {
  await act(async () => {
    await i18n.changeLanguage(l);
  });
}

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(async () => { await import('../src/renderer/components/ContextPanel'); }, 30_000);

beforeEach(async () => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
  localStorage.clear();
  localStorage.setItem('cowork.tourSeen', '1');
  await lang('en');
  useAppStore.setState({
    sessions: [{ id: 's1', title: 'S', status: 'idle', mountedPaths: [], allowedTools: [], memoryEnabled: true, createdAt: 1, updatedAt: 2 } as never],
    activeSessionId: 's1',
    contextPanelCollapsed: false,
  } as never);
});
afterEach(() => cleanup());
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const texts = (root: ParentNode = document.body) => (root.textContent ?? '').replace(/\s+/g, ' ');

describe('E7 reprise 2 — le catalogue de Ctrl K suit la langue', () => {
  it.each(['en', 'fr', 'zh'])('%s : chaque entrée a un libellé et une description traduits', (l) => {
    const locale = readLocale(l);
    for (const c of CAPABILITY_COMMANDS) {
      const k = capabilityI18nKey(c);
      expect(get(locale, `commandPalette.capability.${k}.label`), `${l} ${k}.label`).toBeTruthy();
      expect(get(locale, `commandPalette.capability.${k}.description`), `${l} ${k}.description`).toBeTruthy();
    }
  });

  it('les libellés par défaut du catalogue sont tous en anglais (aucun accent français en dur)', () => {
    for (const c of CAPABILITY_COMMANDS) {
      expect(`${c.label} ${c.description}`, c.id).not.toMatch(/[éèêàçùôâî]/i);
    }
  });

  const palette = () =>
    render(
      React.createElement(CommandPalette, {
        onClose: vi.fn(), onNewSession: vi.fn(), onResumeSession: vi.fn(), onOpenSettings: vi.fn(),
        onToggleTheme: vi.fn(), onShowShortcuts: vi.fn(), isDark: false,
      }),
    );

  it('en anglais : « Deploy », « Conversation history » ; aucun « Déployer »', () => {
    palette();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'deploy' } });
    expect(screen.getByText('Deploy')).toBeTruthy();
    expect(screen.queryByText('Déployer')).toBeNull();
  });

  it.each(CAPABILITY_COMMANDS)('en français : $id affiche son libellé traduit', async (command) => {
    await lang('fr');
    palette();
    const label = get(readLocale('fr'), `commandPalette.capability.${capabilityI18nKey(command)}.label`) as string;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: label } });
    expect(screen.getAllByText(label).length, `fr « ${label} »`).toBeGreaterThan(0);
  });

  it('en français : une recherche anglaise ne rend pas le libellé anglais', async () => {
    await lang('fr');
    palette();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Déployer' } });
    expect(screen.getByText('Déployer')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Deploy' } });
    expect(screen.queryByText('Deploy')).toBeNull();
  });
});

it('le panneau de contexte ouvert peut rétrécir et défiler verticalement', async () => {
  const { ContextPanel } = await import('../src/renderer/components/ContextPanel');
  const { container } = render(<ContextPanel />);
  const panel = container.firstElementChild;
  expect(panel?.classList.contains('min-h-0')).toBe(true);
  expect(panel?.classList.contains('overflow-y-auto')).toBe(true);
});

describe('E7 reprise 2 — titres de la destination Fils', () => {
  it('en français : onglets du dock « Discussion » et « Contexte », pas « Chat » ni « Context »', async () => {
    await lang('fr');
    render(React.createElement(DockWorkspace));
    const dock = document.body;
    expect(await screen.findByText('Discussion')).toBeTruthy();
    expect(screen.getAllByRole('tab', { name: 'Contexte' }).length).toBeGreaterThan(0);
    const tabs = Array.from(dock.querySelectorAll('.dock-tab')).map((t) => t.textContent);
    expect(tabs).not.toContain('Chat');
    expect(tabs).not.toContain('Context');
  });

  it('le titre suit un changement de langue sans reconstruire le dock', async () => {
    render(React.createElement(DockWorkspace));
    expect(await screen.findByText('Chat')).toBeTruthy();
    await lang('fr');
    expect(await screen.findByText('Discussion')).toBeTruthy();
    await lang('zh');
    expect(await screen.findByText('对话')).toBeTruthy();
  });

  it('onglets du panneau de contexte : Fichiers, Mémoire, Connaissances, Agents en français', async () => {
    await lang('fr');
    render(React.createElement(DockWorkspace));
    const contextTabs = await screen.findAllByRole('tab', { name: 'Contexte' });
    fireEvent.click(contextTabs[0]);
    expect(await screen.findByText('Connaissances')).toBeTruthy();
    for (const label of ['Fichiers', 'Mémoire', 'Agents']) expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    for (const english of ['Files', 'Memory', 'Knowledge']) {
      expect(screen.queryByRole('button', { name: english }), `« ${english} » ne doit pas rester en français`).toBeNull();
    }
  });
});

describe('E7 reprise 2 — titres de la destination Flotte', () => {
  const panel = () =>
    render(
      React.createElement(IntentProofPanel, {
        payload: null, loading: false, pendingAction: null, actionError: null,
        onRefresh: vi.fn(), onForgeCreate: vi.fn(), onForgeEvaluate: vi.fn(), onForgeSelect: vi.fn(),
        onConstitutionUpdate: vi.fn(), onExchangeBid: vi.fn(), onExchangeRehearse: vi.fn(), onExchangeAward: vi.fn(),
        onExchangeReject: vi.fn(), onCapsuleCreate: vi.fn(), onCapsuleActivate: vi.fn(), onCapsuleRevoke: vi.fn(),
      } as never),
    );
  const tabLabels = () => screen.getAllByRole('tab').map((t) => (t.textContent ?? '').trim());

  it('en français : « Marché » et « Répétition », jamais « Exchange » ni « Shadow »', async () => {
    await lang('fr');
    panel();
    const labels = tabLabels();
    expect(labels).toEqual(['Mission', 'Marché', 'Répétition', 'Constitution', 'Capsules']);
    expect(texts()).not.toMatch(/\b(Exchange|Shadow)\b/);
    expect(screen.getByTestId('agent-os-tabs').getAttribute('aria-label')).toBe('Espaces du pilotage');
    expect(texts()).toContain('Aucune intention durable pour cette session');
  });

  it('en anglais : « Exchange » et « Shadow », aucune phrase française', async () => {
    panel();
    expect(tabLabels()).toEqual(['Mission', 'Exchange', 'Shadow', 'Constitution', 'Capsules']);
    expect(texts()).toContain('No durable intent for this session');
    expect(texts()).not.toMatch(/Aucune|Lance |Espaces/);
    expect(screen.getByTestId('intent-proof-panel').getAttribute('aria-label')).toBe('Agent OS · Verifiable mission');
  });

  it('en chinois : onglets traduits', async () => {
    await lang('zh');
    panel();
    expect(tabLabels()).toEqual(['任务', '市场', '预演', '宪章', '胶囊']);
  });
});
