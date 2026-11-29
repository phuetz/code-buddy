/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E8 — le panneau Résultat de Fils, un état par fil.
 *
 * Vrai store, vrai i18n, vrai ResultPanel (et ses quatre contenus). Les événements arrivent par les
 * mêmes actions du store que celles qu'appelle `useIPC` (addTraceStep, updateTraceStep,
 * addDiffPreview), avec l'identifiant de session qu'elles portent. Seules les réponses IPC (aperçu de
 * fichier, chronologie des tours) sont doublées.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { ResultPanel } from '../src/renderer/components/result/ResultPanel';
import type { DiffPreview, Message, TraceStep } from '../src/renderer/types';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const previewReads = new Map<string, Deferred<unknown>>();

function session(id: string, cwd = `/tmp/${id}`) {
  return { id, title: `Fil ${id}`, status: 'idle', cwd, mountedPaths: [], allowedTools: [], memoryEnabled: false, createdAt: 1, updatedAt: 2 };
}
function userMessage(sessionId: string, n: number): Message {
  return { id: `${sessionId}-u${n}`, sessionId, role: 'user', content: [{ type: 'text', text: `demande ${n}` }], timestamp: n } as Message;
}
function step(id: string, over: Partial<TraceStep>): TraceStep {
  return { id, type: 'tool_call', status: 'running', title: 't', timestamp: Date.now(), ...over } as TraceStep;
}
function diff(sessionId: string, turnId: number, path: string): DiffPreview {
  return { turnId, sessionId, timestamp: Date.now() + turnId, status: 'pending', diffs: [{ path, action: 'modify', linesAdded: 2, linesRemoved: 1, excerpt: '+a\n-b' }] };
}
/** Écriture réussie telle que le runner l'émet : trace.step running puis trace.update completed. */
function completedWrite(sessionId: string, id: string, path: string) {
  act(() => {
    useAppStore.getState().addTraceStep(sessionId, step(id, { toolName: 'write_file', toolInput: { path } }));
  });
  act(() => {
    useAppStore.getState().updateTraceStep(sessionId, id, { status: 'completed' });
  });
}

/** Hôte : le fil actif de la conversation porte le panneau, comme ChatView. */
function Host() {
  const sid = useAppStore((s) => s.activeSessionId);
  return sid ? React.createElement(ResultPanel, { sessionId: sid, cwd: `/tmp/${sid}`, appPreview: null, appAvailable: false }) : null;
}

function panelOf(sid: string) {
  return useAppStore.getState().resultPanels[sid];
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  previewReads.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.electronAPI = {
    preview: {
      get: vi.fn((path: string) => {
        const d = deferred<unknown>();
        previewReads.set(path, d);
        return d.promise;
      }),
    },
    checkpoint: { list: vi.fn(async (sessionId: string) => ({ ok: true, timeline: { sessionId, workspace: `/tmp/${sessionId}`, tracked: true, turns: [], canUndo: false, canRedo: false, undoTarget: null, redoTarget: null } })) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [session('A'), session('B')] as never,
    activeSessionId: 'A',
    sessionStates: {},
    diffPreviews: {},
    resultPanels: {},
    checkpointTimelines: {},
    previewFilePath: null,
    activeArtifact: null,
  } as never);
  act(() => {
    useAppStore.getState().setMessages('A', [userMessage('A', 1)]);
    useAppStore.getState().setMessages('B', [userMessage('B', 1)]);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('E8 — repli et ouverture live', () => {
  it('un fil sans production : panneau replié, sans pastille', () => {
    render(React.createElement(Host));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    expect(screen.queryByTestId('result-panel')).toBeNull();
    expect(screen.queryByTestId('result-produced-badge')).toBeNull();
  });

  it('réflexion, réponse, lecture, écriture en échec ou en cours : le panneau reste replié', () => {
    render(React.createElement(Host));
    act(() => {
      const s = useAppStore.getState();
      s.addTraceStep('A', step('th', { type: 'thinking', status: 'completed' }));
      s.addTraceStep('A', step('tx', { type: 'text', status: 'completed' }));
      s.addTraceStep('A', step('rd', { toolName: 'read_file', toolInput: { path: 'a.ts' }, status: 'completed' }));
      s.addTraceStep('A', step('ko', { toolName: 'write_file', toolInput: { path: 'b.ts' }, status: 'error', isError: true }));
      s.addTraceStep('A', step('run', { toolName: 'write_file', toolInput: { path: 'c.ts' }, status: 'running' }));
    });
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
  });

  it('une écriture réussie du fil actif ouvre le panneau, sans navigation, sur Fichiers', () => {
    render(React.createElement(Host));
    const view = useAppStore.getState().primaryView;
    completedWrite('A', 'w1', 'src/app.ts');
    expect(screen.getByTestId('result-panel').getAttribute('data-session-id')).toBe('A');
    expect(screen.getByTestId('result-tab-files').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('result-file-src/app.ts')).toBeTruthy();
    expect(useAppStore.getState().primaryView).toBe(view);
  });

  it('un diff du fil actif ouvre le panneau sur Changements', () => {
    render(React.createElement(Host));
    act(() => useAppStore.getState().addDiffPreview('A', diff('A', 1, 'src/a.ts')));
    expect(screen.getByTestId('result-tab-changes').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('result-change-src/a.ts')).toBeTruthy();
  });

  it('les événements d’un AUTRE fil n’ouvrent pas le panneau du fil actif', () => {
    render(React.createElement(Host));
    completedWrite('B', 'wb', 'b.ts');
    act(() => useAppStore.getState().addDiffPreview('B', diff('B', 1, 'b.ts')));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    expect(panelOf('A')?.open).toBe(false);
    expect(panelOf('B'), 'aucun état créé pour un fil jamais affiché').toBeUndefined();
  });

  it('fermeture manuelle : stable pendant le tour, un nouveau tour productif peut rouvrir', () => {
    render(React.createElement(Host));
    completedWrite('A', 'w1', 'a.ts');
    fireEvent.click(screen.getByTestId('result-close'));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    completedWrite('A', 'w2', 'b.ts');
    act(() => useAppStore.getState().addDiffPreview('A', diff('A', 1, 'b.ts')));
    expect(screen.getByTestId('result-panel-collapsed'), 'même tour : reste fermé').toBeTruthy();
    act(() => useAppStore.getState().addMessage('A', userMessage('A', 2)));
    expect(screen.getByTestId('result-panel-collapsed'), 'un nouveau tour sans production ne rouvre pas').toBeTruthy();
    completedWrite('A', 'w3', 'c.ts');
    expect(screen.getByTestId('result-panel')).toBeTruthy();
  });
});

describe('E8 — quatre onglets', () => {
  it('Changements, Fichiers, Aperçu, Journal : rôle tablist, flèches, Début/Fin, panneau lié', () => {
    act(() => useAppStore.getState().openResultPanel('A', 'changes'));
    render(React.createElement(Host));
    const tablist = screen.getByRole('tablist', { name: 'Result sections' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Changes', 'Files', 'Preview', 'Journal']);
    expect(tabs.filter((t) => t.getAttribute('tabindex') === '0')).toHaveLength(1);
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(screen.getByTestId('result-tab-files').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(screen.getByTestId('result-tab-files'));
    fireEvent.keyDown(tablist, { key: 'End' });
    expect(screen.getByTestId('result-tab-journal').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(screen.getByTestId('result-tab-journal').id);
    expect(screen.getByTestId('result-journal')).toBeTruthy();
    fireEvent.keyDown(tablist, { key: 'ArrowRight' });
    expect(screen.getByTestId('result-tab-changes').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tablist, { key: 'Home' });
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' });
    expect(screen.getByTestId('result-tab-journal').getAttribute('aria-selected')).toBe('true');
  });

  it('en français, les onglets et le titre suivent la langue', async () => {
    await i18n.changeLanguage('fr');
    act(() => useAppStore.getState().openResultPanel('A'));
    render(React.createElement(Host));
    expect(within(screen.getByRole('tablist')).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Changements', 'Fichiers', 'Aperçu', 'Journal']);
    expect(screen.getByTestId('result-panel').getAttribute('aria-label')).toBe('Résultat');
  });
});

describe('E8 — état et aperçus isolés par fil', () => {
  it('A → B → A : chaque fil retrouve son onglet, son ouverture et son aperçu', () => {
    render(React.createElement(Host));
    act(() => useAppStore.getState().setPreviewFilePath('/tmp/A/notes.md'));
    expect(panelOf('A')).toMatchObject({ open: true, tab: 'preview', preview: { kind: 'file', path: '/tmp/A/notes.md' } });
    expect(useAppStore.getState().previewFilePath, 'aucun aperçu global qu’un autre fil afficherait').toBeNull();
    expect(screen.getByTestId('result-preview-file').getAttribute('data-path')).toBe('/tmp/A/notes.md');

    act(() => useAppStore.getState().setActiveSession('B'));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    act(() => useAppStore.getState().openResultPanel('B', 'preview'));
    expect(screen.getByTestId('result-preview-empty')).toBeTruthy();
    expect(screen.queryByTestId('result-preview-file')).toBeNull();

    act(() => useAppStore.getState().setActiveSession('A'));
    expect(screen.getByTestId('result-preview-file').getAttribute('data-path')).toBe('/tmp/A/notes.md');
  });

  it('lecture d’aperçu retardée : la réponse de A n’apparaît jamais dans B', async () => {
    render(React.createElement(Host));
    act(() => useAppStore.getState().setPreviewFilePath('/tmp/A/lent.md'));
    act(() => useAppStore.getState().setActiveSession('B'));
    act(() => useAppStore.getState().setPreviewFilePath('/tmp/B/rapide.md'));
    await act(async () => {
      previewReads.get('/tmp/B/rapide.md')!.resolve({ kind: 'text', path: '/tmp/B/rapide.md', name: 'rapide.md', size: 3, mime: 'text/plain', text: 'contenu de B' });
    });
    await waitFor(() => expect(screen.getByTestId('file-preview-pane').textContent).toContain('contenu de B'));
    await act(async () => {
      previewReads.get('/tmp/A/lent.md')!.resolve({ kind: 'text', path: '/tmp/A/lent.md', name: 'lent.md', size: 3, mime: 'text/plain', text: 'contenu de A' });
    });
    expect(screen.getByTestId('file-preview-pane').textContent).toContain('contenu de B');
    expect(screen.getByTestId('file-preview-pane').textContent).not.toContain('contenu de A');
  });

  it('même fil, cible changée pendant la lecture : l’ancienne réponse est jetée', async () => {
    render(React.createElement(Host));
    act(() => useAppStore.getState().setPreviewFilePath('/tmp/A/un.md'));
    act(() => useAppStore.getState().setPreviewFilePath('/tmp/A/deux.md'));
    await act(async () => {
      previewReads.get('/tmp/A/deux.md')!.resolve({ kind: 'text', path: '/tmp/A/deux.md', name: 'deux.md', size: 1, mime: 'text/plain', text: 'DEUX' });
      previewReads.get('/tmp/A/un.md')!.resolve({ kind: 'text', path: '/tmp/A/un.md', name: 'un.md', size: 1, mime: 'text/plain', text: 'UN' });
    });
    await waitFor(() => expect(screen.getByTestId('file-preview-pane').textContent).toContain('DEUX'));
    expect(screen.getByTestId('file-preview-pane').textContent).not.toContain('UN');
  });

  it('un artefact ouvert dans A reste dans A', () => {
    render(React.createElement(Host));
    const artifact = { id: 'art', kind: 'json', language: 'json', source: '{"a":1}', title: 'Données' } as const;
    act(() => useAppStore.getState().setActiveArtifact(artifact));
    expect(panelOf('A').preview).toEqual({ kind: 'artifact', artifact });
    expect(useAppStore.getState().activeArtifact).toBeNull();
    act(() => useAppStore.getState().setActiveSession('B'));
    expect(panelOf('B')?.preview ?? null).toBeNull();
  });
});

describe('E8 — reprise à froid d’un fil', () => {
  it('traces persistées rechargées : pas d’ouverture d’office, la pastille compte la production, Fichiers la montre', () => {
    act(() => {
      useAppStore.getState().setTraceSteps('A', [
        step('p1', { toolName: 'write_file', toolInput: { path: 'docs/plan.md' }, status: 'completed' }),
        step('p2', { toolName: 'str_replace', toolInput: { path: 'src/x.ts' }, status: 'completed' }),
        step('p3', { toolName: 'read_file', toolInput: { path: 'README.md' }, status: 'completed' }),
      ]);
    });
    render(React.createElement(Host));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    expect(screen.getByTestId('result-produced-badge').textContent).toBe('2');
    fireEvent.click(screen.getByTestId('result-open'));
    fireEvent.click(screen.getByTestId('result-tab-files'));
    expect(screen.getByTestId('result-file-docs/plan.md')).toBeTruthy();
    expect(screen.getByTestId('result-file-README.md')).toBeTruthy();
  });
});

describe('E8 — largeur étroite', () => {
  it('panneau ouvert dans un volet étroit : superposé SOUS l’en-tête et au-dessus du champ ; large : en ligne', () => {
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
          observers.push(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
    let paneWidth = 700;
    function Pane() {
      return React.createElement(
        'div',
        { 'data-testid': 'pane' },
        React.createElement('div', { 'data-testid': 'thread-header' }),
        React.createElement('div', { 'data-testid': 'message-composer' }),
        React.createElement(Host),
      );
    }
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return this.getAttribute?.('data-testid') === 'pane' ? paneWidth : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get() {
        const id = this.getAttribute?.('data-testid');
        return id === 'message-composer' ? 120 : id === 'thread-header' ? 48 : 0;
      },
    });
    try {
      act(() => useAppStore.getState().openResultPanel('A'));
      render(React.createElement(Pane));
      const panel = screen.getByTestId('result-panel');
      expect(panel.getAttribute('data-layout')).toBe('overlay');
      // Recette Electron 1440×900 : superposé depuis le haut, il recouvrait « Plus » et « Résultat ».
      expect(panel.style.top).toBe('48px');
      expect(panel.style.bottom).toBe('120px');
      paneWidth = 1200;
      act(() => observers.forEach((cb) => cb()));
      expect(screen.getByTestId('result-panel').getAttribute('data-layout')).toBe('inline');
    } finally {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
    }
  });
});

describe('E8 — Changements : tours du fil et « Annuler ce tour »', () => {
  const turn = (n: number, state: 'applied' | 'undone', files: string[], description: string) => ({
    id: `t${n}`, sessionId: 'A', description: `Turn: ${description}`, turn: n, startedAt: n, endedAt: n + 1, state, files, beforeCommit: `b${n}`, afterCommit: `a${n}`,
  });
  function timeline(sessionId: string, turns: ReturnType<typeof turn>[], over: Record<string, unknown> = {}) {
    const live = turns.filter((t) => t.state === 'applied');
    return { sessionId, workspace: `/tmp/${sessionId}`, tracked: true, turns, canUndo: live.length > 0, canRedo: turns.some((t) => t.state === 'undone'), undoTarget: live[live.length - 1] ?? null, redoTarget: turns.find((t) => t.state === 'undone') ?? null, ...over };
  }

  it('les tours enregistrés par le moteur sont listés, fichiers et état annulé compris ; pas de « rien n’a changé »', async () => {
    (window.electronAPI.checkpoint as unknown as { list: unknown }).list = vi.fn(async () => ({
      ok: true,
      timeline: timeline('A', [turn(1, 'applied', [], 'vide'), turn(2, 'applied', ['app.txt'], 'modifie app'), turn(3, 'undone', ['src/neuf.txt'], 'crée neuf')]),
    }));
    act(() => useAppStore.getState().openResultPanel('A', 'changes'));
    render(React.createElement(Host));
    await waitFor(() => expect(screen.getByTestId('result-turns')).toBeTruthy());
    expect(screen.queryByTestId('result-turn-1'), 'un tour sans fichier n’encombre pas la liste').toBeNull();
    expect(screen.getByTestId('result-turn-2').textContent).toContain('app.txt');
    expect(screen.getByTestId('result-turn-3').getAttribute('data-state')).toBe('undone');
    expect(screen.getByTestId('result-turn-3').textContent).toContain('undone');
    expect(screen.queryByText('Nothing has changed in this thread yet.')).toBeNull();
    expect(screen.getByTestId('result-undo').getAttribute('title')).toBe('Undo turn 2 of this thread (1 file(s)): modifie app');
  });

  it('« Annuler ce tour » appelle l’IPC avec l’identifiant EXACT du fil et affiche le résultat reçu', async () => {
    const undo = vi.fn(async (sessionId: string) => ({ ok: true, op: 'undo', turn: { ...turn(2, 'undone', ['app.txt'], 'modifie app'), sessionId }, files: ['app.txt'] }));
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).list = vi.fn(async () => ({ ok: true, timeline: timeline('A', [turn(2, 'applied', ['app.txt'], 'modifie app')]) }));
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).undo = undo;
    act(() => useAppStore.getState().openResultPanel('A', 'changes'));
    render(React.createElement(Host));
    await waitFor(() => expect((screen.getByTestId('result-undo') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('result-undo'));
    await waitFor(() => expect(screen.getByTestId('result-notice').textContent).toBe('Turn 2 undone: 1 file(s) restored.'));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(undo).toHaveBeenCalledWith('A');
  });

  it('refus du moteur (conflit) : message d’erreur, jamais de succès', async () => {
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).list = vi.fn(async () => ({ ok: true, timeline: timeline('A', [turn(2, 'applied', ['app.txt'], 'modifie app')]) }));
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).undo = vi.fn(async () => ({ ok: false, op: 'undo', reason: 'conflict', files: ['app.txt'] }));
    act(() => useAppStore.getState().openResultPanel('A', 'changes'));
    render(React.createElement(Host));
    await waitFor(() => expect((screen.getByTestId('result-undo') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('result-undo'));
    await waitFor(() => expect(screen.getByTestId('result-notice').textContent).toBe('Nothing changed: app.txt was modified after this turn.'));
    expect(screen.getByTestId('result-notice').className).toContain('text-danger');
  });

  it('rien d’annulable : bouton inactif et raison dite (dossier hors git compris)', async () => {
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).list = vi.fn(async (sessionId: string) => ({ ok: true, timeline: timeline(sessionId, [], { tracked: false }) }));
    act(() => useAppStore.getState().openResultPanel('A', 'changes'));
    render(React.createElement(Host));
    await waitFor(() => expect(screen.getByTestId('result-undo-hint').textContent).toBe('Undo needs a folder tracked by git; nothing was changed.'));
    expect((screen.getByTestId('result-undo') as HTMLButtonElement).disabled).toBe(true);
  });

  it('annulation lancée dans A puis passage à B : le résultat tardif n’apparaît pas dans B', async () => {
    const pending = deferred<unknown>();
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).list = vi.fn(async (sessionId: string) => ({ ok: true, timeline: timeline(sessionId, [turn(2, 'applied', ['app.txt'], 'modifie app')]) }));
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).undo = vi.fn(() => pending.promise);
    act(() => {
      useAppStore.getState().openResultPanel('A', 'changes');
      useAppStore.getState().openResultPanel('B', 'changes');
    });
    render(React.createElement(Host));
    await waitFor(() => expect((screen.getByTestId('result-undo') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('result-undo'));
    act(() => useAppStore.getState().setActiveSession('B'));
    await act(async () => {
      pending.resolve({ ok: true, op: 'undo', turn: turn(2, 'undone', ['app.txt'], 'modifie app'), files: ['app.txt'] });
    });
    expect(screen.getByTestId('result-panel').getAttribute('data-session-id')).toBe('B');
    expect(screen.getByTestId('result-notice').textContent).toBe('');
  });
});

describe('E8 reprise 1 — un tour bloqué dit pourquoi', () => {
  it('tour identifié mais annulation impossible (autre fil simultané) : bouton inactif ET raison affichée', async () => {
    const target = { id: 't2', sessionId: 'A', description: 'Turn: modifie app', turn: 2, startedAt: 2, endedAt: 3, state: 'applied', files: ['app.txt'], beforeCommit: 'b', afterCommit: 'a' };
    (window.electronAPI.checkpoint as unknown as Record<string, unknown>).list = vi.fn(async (sessionId: string) => ({
      ok: true,
      timeline: { sessionId, workspace: '/tmp/A', tracked: true, turns: [target], canUndo: false, canRedo: false, undoTarget: target, redoTarget: null, undoBlockedBy: 'concurrent-turn', redoBlockedBy: null },
    }));
    act(() => useAppStore.getState().openResultPanel('A', 'changes'));
    render(React.createElement(Host));
    await waitFor(() =>
      expect(screen.getByTestId('result-undo-hint').textContent).toBe(
        'Another thread worked in this folder or in the same project at the same time; this turn cannot be separated safely.',
      ),
    );
    expect((screen.getByTestId('result-undo') as HTMLButtonElement).disabled).toBe(true);
  });
});
