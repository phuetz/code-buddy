/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ({ getSessionMessages: vi.fn(async () => []), getSessionTraceSteps: vi.fn(async () => []) }) }));
vi.mock('../src/renderer/components/DockWorkspace', () => ({ DockWorkspace: () => <div>Conversation</div> }));
vi.mock('../src/renderer/components/HomeView', () => ({ HomeView: () => <div>Accueil</div> }));
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { NewShell } from '../src/renderer/components/NewShell';

afterEach(cleanup);
it('E5 : une barre role=status permanente suit les tâches, le dossier, le budget et les pairs réels', async () => {
  await i18n.changeLanguage('fr');
  window.electronAPI = { cost: { summary: vi.fn(async () => ({ sessionCost: 1.25, totalCost: 3, dailyCost: 2, budgetLimit: 20 })) } } as unknown as Window['electronAPI'];
  useAppStore.setState({ activeSessionId: null, sessions: [], primaryView: 'threads', workingDir: '/projets/atelier', showOnboardingTour: false, fleetPeers: {
    a: { id: 'a', status: 'authenticated', capability: { activeRequests: 3 } },
    b: { id: 'b', status: 'disconnected', capability: { activeRequests: 9 } },
  } as never });
  const view = await act(async () => render(<NewShell onboardingActive />));
  const status = screen.queryByTestId('shell-statusbar');
  expect(status, 'La barre d’état doit exister dès l’accueil, en role=status').not.toBeNull();
  expect(status?.getAttribute('role')).toBe('status');
  expect(status?.textContent).toContain('3 tâches en cours');
  expect(status?.textContent).toContain('/projets/atelier');
  expect(status?.textContent).toContain('2 pairs');
  expect(status?.textContent).toContain('$1.25');
  await act(async () => {
    useAppStore.getState().addSession({ id: 's', title: 'Projet', cwd: '/projets/session', status: 'idle', createdAt: 0, updatedAt: 0 } as never);
    useAppStore.getState().setActiveSession('s');
    useAppStore.getState().upsertFleetPeer({ id: 'a', status: 'authenticated', capability: { activeRequests: 4 } } as never);
    useAppStore.getState().setPrimaryView('activity');
  });
  expect(screen.getByTestId('shell-statusbar')).toBe(status);
  expect(status?.textContent).toContain('4 tâches en cours');
  expect(status?.textContent).toContain('/projets/session');
  view.rerender(<NewShell onboardingActive settingsOpen />);
  expect(screen.getByTestId('shell-statusbar')).toBe(status);
  expect(status?.closest('[aria-hidden="true"]')).toBeNull();
});
