/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E8 — Résultat › Journal reprend ce que portait le rail universel, sans rien perdre.
 *
 * Même chaîne réelle que `comparatif-gui-actions.test.tsx` pour le rail (renderer + main + core) :
 * ressources déclarées en lecture seule, sans origine ni empreinte affichée ; « Continuer dans le
 * terminal » écrit un fichier de reprise 0600 et copie la commande. Plus : le journal du fil, et
 * l'observatoire qui rouvre une session au clic.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setImmediate as nodeSetImmediate } from 'node:timers';

vi.mock('../src/main/utils/core-loader', () => ({
  loadCoreModule: vi.fn(async (modPath: string) => {
    switch (modPath) {
      case 'fleet/resource-catalog.js': return await import('../../src/fleet/resource-catalog');
      case 'persistence/session-handoff.js': return await import('../../src/persistence/session-handoff');
      default: return null;
    }
  }),
}));

import i18n from '../src/renderer/i18n/config';
import { listCoworkResources, type ResourceCatalogCoreModule } from '../src/main/fleet/resource-catalog-view';
import { exportCoworkSessionToCli, type SessionHandoffCoreModule } from '../src/main/session/cli-session-continuity';
import { loadCoreModule } from '../src/main/utils/core-loader';
import { useAppStore } from '../src/renderer/store';
import { ResultJournal } from '../src/renderer/components/result/ResultJournal';
import type { TraceStep } from '../src/renderer/types';

const ORIGIN = 'http://127.0.0.1:43977/';
let tmp: string;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-e8-journal-'));
  for (const key of ['HOME', 'USERPROFILE', 'CODEBUDDY_SESSIONS_DIR', 'RAGCHAT_BASE_URL']) saved[key] = process.env[key];
  process.env.HOME = path.join(tmp, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.CODEBUDDY_SESSIONS_DIR = path.join(tmp, 'sessions');
  process.env.RAGCHAT_BASE_URL = ORIGIN;
  const catalog = path.join(tmp, 'home', '.codebuddy', 'resources', 'catalog.json');
  fs.mkdirSync(path.dirname(catalog), { recursive: true, mode: 0o700 });
  const old = Date.now() - 3_600_000;
  fs.writeFileSync(catalog, JSON.stringify({ version: 1, entries: [{
    resource: { id: 'ragchat-local', kind: 'rag', hostId: 'host-alpha', declaredCapabilities: ['pdf-search'], endpointRef: 'RAGCHAT_BASE_URL',
      healthPath: '/api/health', permissions: { probe: true, use: true }, ttlMs: 60000, timeoutMs: 1000 },
    observation: { state: 'online', checkedAt: old, lastSeen: old, latencyMs: 9, reason: 'HTTP_HEALTH_OK_NOT_USAGE_PROOF',
      endpointFingerprint: createHash('sha256').update(`${ORIGIN}api/health`).digest('hex') },
  }] }), { mode: 0o600 });
  for (const mod of ['fleet/resource-catalog.js', 'persistence/session-handoff.js']) await loadCoreModule(mod);
}, 60_000);

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const session = { id: 'gui-42', title: 'Remise GUI', status: 'idle', cwd: '', model: 'fixture', createdAt: Date.now() - 1000, updatedAt: Date.now() };
const other = { id: 'gui-43', title: 'Autre fil', status: 'idle', cwd: '', model: 'fixture', createdAt: Date.now() - 2000, updatedAt: Date.now() - 500 };
const messages = [
  { id: 'm1', sessionId: 'gui-42', role: 'user', content: [{ type: 'text', text: 'Corrige la remise' }], timestamp: Date.now() - 900 },
  { id: 'm2', sessionId: 'gui-42', role: 'assistant', content: [{ type: 'text', text: 'Remise corrigée.' }], timestamp: Date.now() - 800 },
];

beforeEach(async () => {
  await i18n.changeLanguage('en');
  session.cwd = tmp;
  other.cwd = tmp;
  const clipboard = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboard }, configurable: true });
  Object.assign(window, {
    electronAPI: {
      session: {
        exportToCli: (id: string) => exportCoworkSessionToCli({
          session: id === session.id ? session : null,
          messages,
          loadCore: () => loadCoreModule<SessionHandoffCoreModule>('persistence/session-handoff.js'),
        }),
      },
      tools: { resourceCatalog: { list: () => listCoworkResources(() => loadCoreModule<ResourceCatalogCoreModule>('fleet/resource-catalog.js')) } },
    },
  });
  useAppStore.setState({ newShellEnabled: true, sessions: [session as never, other as never], activeSessionId: session.id, sessionStates: {}, diffPreviews: {}, primaryView: 'threads', primarySection: 'chat' } as never);
});
afterEach(() => cleanup());

describe('E8 — Résultat › Journal', () => {
  it('ressources en lecture seule et « Continue in the terminal » : fichier 0600, commande copiée', async () => {
    render(React.createElement(ResultJournal, { sessionId: session.id }));
    fireEvent.click(within(screen.getByTestId('result-journal-continuity')).getByText(i18n.t('result.journal.continuity')));
    const view = await screen.findByTestId('resource-catalog-view');
    await waitFor(() => expect(view.textContent).toContain('ragchat-local'));
    expect(view.textContent).not.toContain('127.0.0.1');
    expect(document.body.innerHTML).not.toMatch(/[0-9a-f]{64}/);

    fireEvent.click(screen.getByRole('button', { name: 'Continue in the terminal' }));
    await waitFor(() => expect(screen.getByTestId('continue-in-terminal').textContent).toContain('buddy --resume cowork-gui-42'));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('buddy --resume cowork-gui-42');
    const file = path.join(tmp, 'sessions', 'cowork-gui-42.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).toContain('Remise corrigée.');
  });

  it('journal du fil traduit, et l’observatoire rouvre une session dans Fils au clic', async () => {
    await i18n.changeLanguage('fr');
    act(() => {
      useAppStore.getState().setTraceSteps(session.id, [
        { id: 't1', type: 'thinking', status: 'completed', title: 'x', timestamp: 1 } as TraceStep,
        { id: 't2', type: 'tool_call', status: 'completed', title: 'x', toolName: 'write_file', toolInput: { path: 'a.ts' }, timestamp: 2 } as TraceStep,
      ]);
    });
    render(React.createElement(ResultJournal, { sessionId: session.id }));
    const lines = screen.getByTestId('result-journal-lines');
    expect(lines.textContent).toContain('Réflexion');
    expect(lines.textContent).toContain('Outil : write_file');
    expect(screen.getByTestId('result-journal-status').textContent).toBe('Terminé');
    fireEvent.click(within(screen.getByTestId('runtime-observatory')).getByText('Autre fil'));
    expect(useAppStore.getState()).toMatchObject({ activeSessionId: 'gui-43', primaryView: 'threads', primarySection: 'chat' });
  });
});

describe('E8 reprise 3 — Journal : réponse du catalogue après le démontage', () => {
  it('aucune mise à jour du composant démonté, aucun rejet non géré (même sans fenêtre)', async () => {
    let resolveList!: (value: unknown) => void;
    const api = (window as unknown as { electronAPI: { tools: { resourceCatalog: { list: () => Promise<unknown> } } } }).electronAPI;
    api.tools.resourceCatalog.list = () => new Promise((resolve) => { resolveList = resolve; });
    const { unmount } = render(React.createElement(ResultJournal, { sessionId: session.id }));
    unmount();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on('unhandledRejection', onRejection);
    // Fin d'un fichier de test sous charge : jsdom est détruit avant que la promesse ne se résolve.
    vi.stubGlobal('window', undefined);
    try {
      resolveList({ resources: [] });
      for (let i = 0; i < 5; i++) await new Promise((resolve) => nodeSetImmediate(resolve));
    } finally {
      vi.unstubAllGlobals();
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections.map(String)).toEqual([]);
  });
});

