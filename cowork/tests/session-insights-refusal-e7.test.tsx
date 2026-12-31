/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, défaut restant d'E7 (contre-revue Codex du 11/10, tête bf75ba925d) :
 * Analyse de session → « Ouvrir la session » ou « Ouvrir ce message », puis Annuler la confirmation.
 *
 * Avant correction, les deux callbacks chargeaient messages et traces de l'autre session (et posaient la
 * cible de message) AVANT `openStoreSession`, seule action gardée, puis fermaient le panneau APRÈS sans
 * regarder le refus. Un refus doit n'avoir AUCUN effet : panneau ouvert, données non chargées, cible
 * inchangée, session et destination inchangées. L'acceptation fait tout le geste, avec une seule question.
 *
 * Vrai SessionInsightsPanel, vrai store ; l'hôte ferme le panneau comme App (`setShowSessionInsights(false)`).
 * Seules les réponses IPC d'analyse sont doublées.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => {
  const summary = {
    sessionId: 'other',
    title: 'Autre session',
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
  const message = {
    id: 'm1',
    sessionId: 'other',
    role: 'user',
    content: [{ type: 'text', text: 'bonjour depuis l’autre session' }],
    timestamp: 1_700_000_000_000,
  };
  const trace = { id: 't1', type: 'thinking', status: 'completed', title: 'réflexion', timestamp: 1 };
  return { summary, message, trace };
});

vi.hoisted(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    invoke: vi.fn(async () => null),
    send: vi.fn(),
    on: vi.fn(() => () => undefined),
    sessionInsights: {
      list: vi.fn(async () => [fx.summary]),
      search: vi.fn(async () => [fx.summary]),
      detail: vi.fn(async () => ({ summary: fx.summary, messages: [fx.message], traceSteps: [fx.trace] })),
    },
  };
});

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { clearNavigationBlockers, setNavigationBlocker } from '../src/renderer/store/navigation-guards';
import { SessionInsightsPanel } from '../src/renderer/components/SessionInsightsPanel';

function session(id: string, title: string) {
  return {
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
  };
}

/** Hôte identique à App : le panneau se ferme par le store. */
function Host() {
  const open = useAppStore((s) => s.showSessionInsights);
  const setShow = useAppStore((s) => s.setShowSessionInsights);
  return React.createElement(SessionInsightsPanel, { open, onClose: () => setShow(false) });
}

function reset() {
  localStorage.clear();
  clearNavigationBlockers();
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [session('known', 'Une session connue'), session('other', 'Autre session')],
    activeSessionId: 'known',
    primaryView: 'threads',
    primarySection: 'chat',
    showSessionInsights: true,
    focusedMessageTarget: null,
    sessionStates: {},
  } as never);
}

function snapshot() {
  const s = useAppStore.getState();
  const other = s.sessionStates.other;
  return {
    insights: s.showSessionInsights,
    session: s.activeSessionId,
    view: s.primaryView,
    section: s.primarySection,
    focus: s.focusedMessageTarget,
    otherMessages: other?.messages?.length ?? 0,
    otherTraces: other?.traceSteps?.length ?? 0,
  };
}

const GESTURES = [
  {
    name: 'Ouvrir la session',
    act: async () => {
      const btn = (await screen.findByRole('button', { name: i18n.t('sessionInsights.openSession') })) as HTMLButtonElement;
      await waitFor(() => expect(btn.disabled).toBe(false));
      fireEvent.click(btn);
    },
    accepted: { insights: false, session: 'other', view: 'threads', section: 'chat', otherMessages: 1, otherTraces: 1, focus: null },
  },
  {
    name: 'Ouvrir ce message',
    act: async () => {
      const btn = await screen.findByTitle(i18n.t('sessionInsights.jumpToMessage'));
      fireEvent.click(btn);
    },
    accepted: {
      insights: false,
      session: 'other',
      view: 'threads',
      section: 'chat',
      otherMessages: 1,
      otherTraces: 1,
      focus: { sessionId: 'other', messageId: 'm1' },
    },
  },
] as const;

const CASES = (['en', 'fr'] as const).flatMap((lang) => GESTURES.map((g) => [lang, g.name, g] as const));

beforeEach(() => reset());
afterEach(() => {
  cleanup();
  clearNavigationBlockers();
  vi.restoreAllMocks();
});

describe('E7 — Analyse de session : un refus de navigation n’a aucun effet', () => {
  it.each(CASES)('%s — %s : refus → panneau ouvert, rien de chargé, une seule question', async (lang, _name, g) => {
    await i18n.changeLanguage(lang);
    render(React.createElement(Host));
    // Le détail chargé (IPC) rend les boutons actifs avant la photographie de départ.
    await screen.findByTitle(i18n.t('sessionInsights.jumpToMessage'));
    setNavigationBlocker('autre-surcouche', i18n.t('navigation.discardDraft'));
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const before = snapshot();
    await act(async () => {
      await g.act();
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(snapshot()).toEqual(before);
    expect(before.insights).toBe(true);
  });

  it.each(CASES)('%s — %s : acceptation → geste entier, une seule question', async (lang, _name, g) => {
    await i18n.changeLanguage(lang);
    render(React.createElement(Host));
    await screen.findByTitle(i18n.t('sessionInsights.jumpToMessage'));
    setNavigationBlocker('autre-surcouche', i18n.t('navigation.discardDraft'));
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => {
      await g.act();
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(snapshot()).toMatchObject(g.accepted);
  });
});
