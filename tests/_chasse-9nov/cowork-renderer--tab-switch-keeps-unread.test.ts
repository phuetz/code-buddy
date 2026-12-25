/**
 * Chasse aux bogues du 2026-11-09 — zone cowork-renderer.
 *
 * Défaut affirmé : `switchTab` (cowork/src/renderer/store/index.ts) ne pose que
 * `activeSessionId`. Il ne passe pas par `activateSessionPatch`, seul endroit qui
 * remet `unread` à 0. La barre d'onglets (TabBar.tsx : clic et Cmd+1..9) passe
 * par `switchTab` ; l'onglet actif masque son badge, donc l'ancien compteur
 * réapparaît dès qu'on quitte l'onglet. `closeTab` aurait le même défaut sur
 * l'onglet de repli.
 *
 * Ce test affirme le comportement CORRECT : visiter un onglet le marque comme lu.
 *
 * `zustand` n'est pas installé dans ce worktree (pas de cowork/node_modules) :
 * on le remplace par une copie fidèle de `create` (sémantique vanilla de
 * zustand 5 : `set` accepte un objet ou une fonction et fusionne à plat).
 * Le premier cas (contrôle) vérifie que ce remplacement fait tourner le store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('zustand', () => {
  type Listener<T> = (state: T, prev: T) => void;
  const createImpl = <T extends object>(
    initializer: (
      set: (partial: Partial<T> | ((s: T) => Partial<T>), replace?: boolean) => void,
      get: () => T,
      api: unknown
    ) => T
  ) => {
    let state: T;
    const listeners = new Set<Listener<T>>();
    const setState = (partial: Partial<T> | ((s: T) => Partial<T>), replace?: boolean) => {
      const next = typeof partial === 'function' ? partial(state) : partial;
      if (!Object.is(next, state)) {
        const prev = state;
        state =
          replace ?? (typeof next !== 'object' || next === null)
            ? (next as T)
            : Object.assign({}, state, next);
        listeners.forEach((l) => l(state, prev));
      }
    };
    const getState = () => state;
    const subscribe = (l: Listener<T>) => {
      listeners.add(l);
      return () => listeners.delete(l);
    };
    const api = { setState, getState, getInitialState: () => initial, subscribe };
    const initial = (state = initializer(setState, getState, api));
    const hook = (selector?: (s: T) => unknown) => (selector ? selector(state) : state);
    return Object.assign(hook, api);
  };
  const create = (initializer?: Parameters<typeof createImpl>[0]) =>
    initializer ? createImpl(initializer) : createImpl;
  return { create, default: create };
});

import { useAppStore } from '../../cowork/src/renderer/store/index.js';

type Tab = { id: string; sessionId: string; title: string; pinned?: boolean; unread?: number };

const unreadOf = (tabId: string): number =>
  useAppStore.getState().openTabs.find((t: Tab) => t.id === tabId)?.unread ?? 0;

const assistantMessage = (sessionId: string, i: number) => ({
  id: `m-${sessionId}-${i}`,
  sessionId,
  role: 'assistant' as const,
  timestamp: i,
  content: [{ type: 'text' as const, text: `réponse ${i}` }],
});

describe('cowork-renderer — changer d’onglet par la barre d’onglets', () => {
  beforeEach(() => {
    useAppStore.setState({
      openTabs: [
        { id: 'tab-A', sessionId: 'A', title: 'A' },
        { id: 'tab-B', sessionId: 'B', title: 'B' },
      ],
      activeSessionId: 'A',
      sessionStates: {},
    });
    const { addMessage } = useAppStore.getState();
    for (let i = 0; i < 3; i++) addMessage('B', assistantMessage('B', i));
  });

  it('contrôle : trois réponses sur B inactif donnent unread(B) = 3, et setActiveSession le remet à 0', () => {
    expect(unreadOf('tab-B')).toBe(3);
    useAppStore.getState().setActiveSession('B');
    expect(unreadOf('tab-B')).toBe(0);
  });

  it('switchTab vers B puis retour sur A : les messages de B ont été vus, le badge ne revient pas', () => {
    expect(unreadOf('tab-B')).toBe(3);
    useAppStore.getState().switchTab('tab-B');
    expect(useAppStore.getState().activeSessionId).toBe('B');
    useAppStore.getState().switchTab('tab-A');
    expect(useAppStore.getState().activeSessionId).toBe('A');
    expect(unreadOf('tab-B')).toBe(0);
  });

  it('closeTab de l’onglet actif A : l’onglet de repli B devient actif et lu', () => {
    expect(unreadOf('tab-B')).toBe(3);
    useAppStore.getState().closeTab('tab-A');
    expect(useAppStore.getState().activeSessionId).toBe('B');
    expect(unreadOf('tab-B')).toBe(0);
  });
});


describe('workflow approval requests in the renderer', () => {
  it('keeps concurrent requests for the same step and deduplicates only request ids', () => {
    useAppStore.setState({ pendingApprovals: [] });
    const first = { approvalId: 'request-1', stepId: 'shared-step', workflowInstanceId: 'run-1', message: 'First' };
    const second = { ...first, approvalId: 'request-2', message: 'Second' };
    useAppStore.getState().pushPendingApproval(first);
    useAppStore.getState().pushPendingApproval(second);
    expect(useAppStore.getState().pendingApprovals).toEqual([first, second]);
    useAppStore.getState().pushPendingApproval({ ...second, message: 'Updated' });
    expect(useAppStore.getState().pendingApprovals).toHaveLength(2);
    useAppStore.getState().removePendingApproval(first.approvalId);
    expect(useAppStore.getState().pendingApprovals.map((a) => a.approvalId)).toEqual(['request-2']);
  });
});
