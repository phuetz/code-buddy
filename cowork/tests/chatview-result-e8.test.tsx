/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E8 — le panneau Résultat dans la VRAIE conversation (ChatView + en-tête réel).
 *
 * Une écriture réussie du fil ouvre le panneau pendant que l'utilisateur tape : le brouillon du champ
 * reste intact, à l'ouverture, aux changements d'onglet et à la fermeture ; il n'y a qu'un champ ; le
 * rail universel ne reste que dans l'ancien shell (E13).
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({ isElectron: false, continueSession: vi.fn(), steerSession: vi.fn(), stopSession: vi.fn(), startSession: vi.fn(), updateSessionSettings: vi.fn() }));
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipc }));
vi.mock('../src/renderer/components/ChatList', () => ({
  ChatList: ({ messagesEndRef }: { messagesEndRef: React.RefObject<HTMLDivElement> }) =>
    React.createElement('div', { ref: messagesEndRef, 'data-testid': 'test-scroll-end' }),
}));
vi.mock('../src/renderer/components/MicButton', () => ({ MicButton: () => null }));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { ChatView } from '../src/renderer/components/ChatView';
import type { TraceStep } from '../src/renderer/types';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.electronAPI = {
    model: { switch: vi.fn(async () => true), capabilities: vi.fn(async () => ({ supportsVision: false })) },
    config: { listModels: vi.fn(async () => []), get: vi.fn(async () => ({})) },
    session: { updateSettings: vi.fn(async () => true), branches: vi.fn(async () => []) },
    permission: { setMode: vi.fn(async () => true) },
    mcp: { getServerStatus: vi.fn(async () => []) },
    checkpoint: { list: vi.fn(async (sessionId: string) => ({ ok: true, timeline: { sessionId, workspace: '/tmp/A', tracked: true, turns: [], canUndo: false, canRedo: false, undoTarget: null, redoTarget: null } })) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({
    newShellEnabled: true,
    sessions: [],
    activeSessionId: null,
    resultPanels: {},
    sessionStates: {},
    diffPreviews: {},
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

function writeCompleted(id: string, path: string) {
  act(() => {
    useAppStore.getState().addTraceStep('A', { id, type: 'tool_call', status: 'running', title: 'write_file', toolName: 'write_file', toolInput: { path }, timestamp: Date.now() } as TraceStep);
  });
  act(() => {
    useAppStore.getState().updateTraceStep('A', id, { status: 'completed' });
  });
}

describe('E8 — Résultat dans la conversation réelle', () => {
  it('respecte une remontée manuelle après activation tardive du fil', async () => {
    useAppStore.getState().setActiveSession(null);
    await act(async () => { render(React.createElement(ChatView)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    await act(async () => { useAppStore.getState().setActiveSession('A'); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });

    const list = screen.getByTestId('test-scroll-end').closest('.overflow-y-auto') as HTMLElement;
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    fireEvent.scroll(list);
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    await act(async () => {
      useAppStore.getState().setMessages('A', [{ id: 'm1', sessionId: 'A', role: 'assistant', content: [{ type: 'text', text: 'nouvelle réponse' }], timestamp: Date.now() }] as never);
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it('ouverture live pendant la saisie : brouillon intact à l’ouverture, aux onglets et à la fermeture ; un seul champ', async () => {
    await act(async () => {
      render(React.createElement(ChatView));
    });
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    expect(screen.queryByTestId('universal-preview-rail-collapsed')).toBeNull();
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'brouillon en cours' } });

    writeCompleted('w1', 'src/app.ts');
    expect(screen.getByTestId('result-panel')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('brouillon en cours');

    for (const tab of ['changes', 'preview', 'journal', 'files'] as const) {
      fireEvent.click(screen.getByTestId(`result-tab-${tab}`));
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('brouillon en cours');
    }
    fireEvent.click(screen.getByTestId('result-close'));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('brouillon en cours');
    expect(screen.getAllByTestId('message-composer')).toHaveLength(1);
  });

  it('le bouton Résultat de l’en-tête et le bandeau replié pilotent le même panneau', async () => {
    await act(async () => {
      render(React.createElement(ChatView));
    });
    fireEvent.click(screen.getByTestId('thread-header-result'));
    expect(screen.getByTestId('result-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('thread-header-result'));
    expect(screen.getByTestId('result-panel-collapsed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('result-open'));
    expect(screen.getByTestId('thread-header-result').getAttribute('aria-expanded')).toBe('true');
  });

  it('ancien shell : le rail universel reste, pas de panneau Résultat', async () => {
    useAppStore.setState({ newShellEnabled: false } as never);
    await act(async () => {
      render(React.createElement(ChatView));
    });
    expect(screen.getByTestId('universal-preview-rail-collapsed')).toBeTruthy();
    expect(screen.queryByTestId('result-panel-collapsed')).toBeNull();
  });
});
