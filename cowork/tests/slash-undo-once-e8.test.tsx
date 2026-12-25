/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E8 — « /undo » tapé dans le champ n'annule qu'UN tour.
 *
 * Recette Electron du 14/10 : une seule Entrée sur « /undo » a annulé deux tours du fil. La palette
 * slash capte Entrée sur `window` (phase de capture) et exécute la commande choisie ; le champ, qui
 * recevait quand même l'événement, soumettait le formulaire et exécutait « /undo » une seconde fois.
 * Avant E8 l'annulation visait un gestionnaire vide : le doublon était invisible.
 *
 * Vrai ChatView, vraie palette, vrai client d'annulation ; le pont du processus principal
 * (`command.autocomplete`, `command.execute`) et l'IPC checkpoint sont doublés.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({ isElectron: false, continueSession: vi.fn(), steerSession: vi.fn(), stopSession: vi.fn(), startSession: vi.fn(), updateSessionSettings: vi.fn() }));
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipc }));
vi.mock('../src/renderer/components/ChatList', () => ({ ChatList: () => null }));
vi.mock('../src/renderer/components/MicButton', () => ({ MicButton: () => null }));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { ChatView } from '../src/renderer/components/ChatView';

const undo = vi.fn(async (sessionId: string) => ({
  ok: true,
  op: 'undo',
  turn: { id: 't', sessionId, description: 'Turn: x', turn: 3, startedAt: 1, state: 'undone', files: ['a.ts'], beforeCommit: 'b' },
  files: ['a.ts'],
}));
const execute = vi.fn(async (name: string) =>
  name === 'undo'
    ? { success: true, handled: true, action: { type: 'ui_effect', uiEffect: 'engine_action', args: ['undo'] } }
    : { success: false, handled: false },
);

beforeEach(async () => {
  await i18n.changeLanguage('en');
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  undo.mockClear();
  execute.mockClear();
  window.electronAPI = {
    model: { switch: vi.fn(async () => true), capabilities: vi.fn(async () => ({ supportsVision: false })) },
    config: { listModels: vi.fn(async () => []), get: vi.fn(async () => ({})) },
    session: { updateSettings: vi.fn(async () => true), branches: vi.fn(async () => []) },
    permission: { setMode: vi.fn(async () => true) },
    mcp: { getServerStatus: vi.fn(async () => []) },
    command: {
      autocomplete: vi.fn(async () => [{ name: 'undo', description: 'Undo the last turn', prompt: '', isBuiltin: true, category: 'checkpoint' }]),
      execute,
    },
    checkpoint: {
      undo,
      list: vi.fn(async (sessionId: string) => ({ ok: true, timeline: { sessionId, workspace: '/tmp/A', tracked: true, turns: [], canUndo: false, canRedo: false, undoTarget: null, redoTarget: null } })),
    },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [],
    activeSessionId: null,
    resultPanels: {},
    sessionStates: {},
    diffPreviews: {},
    globalNotice: null,
    appConfig: {
      provider: 'openai',
      model: 'o3-mini',
      activeConfigSetId: 'default',
      configSets: [{ id: 'default', name: 'Default', activeProfileKey: 'openai', profiles: { openai: { provider: 'openai', model: 'o3-mini' } } }],
    } as never,
    permissionMode: 'default',
  } as never);
  useAppStore.getState().addSession({ id: 'A', title: 'Fil A', status: 'idle', cwd: '/tmp/A', createdAt: Date.now(), updatedAt: Date.now() } as never);
  useAppStore.getState().setActiveSession('A');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('E8 — /undo dans le champ', () => {
  it('une seule Entrée sur « /undo » choisi dans la palette : UNE annulation, du fil actif', async () => {
    await act(async () => {
      render(React.createElement(ChatView));
    });
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '/undo', selectionStart: 5, selectionEnd: 5 } });
    // La palette est chargée : son entrée « /undo » est un bouton (le champ contient aussi « /undo »).
    await screen.findByRole('button', { name: /\/undo/ }, { timeout: 2000 });
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(useAppStore.getState().globalNotice?.message).toBe('Turn 3 undone: 1 file(s) restored.'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(undo).toHaveBeenCalledWith('A');
  });
});
