/**
 * @vitest-environment happy-dom
 *
 * Chasse aux bugs 2026-11-09 — zone cowork-renderer.
 *
 * « Apply & restart » (SettingsServer) doit s'arrêter si l'enregistrement de la
 * configuration échoue : le serveur ne doit être ni arrêté ni relancé (il
 * repartirait avec l'ANCIENNE config persistée, `ServerBridge.start({})` relisant
 * `configStore.getAll().server`), et aucune notice de succès ne doit s'afficher.
 *
 * `cowork/node_modules` n'est pas installé dans ce worktree (react-i18next et
 * lucide-react absents) : l'analyse d'imports de Vite échoue avant tout vi.mock.
 * Le composant RÉEL est donc lu sur disque, compilé par esbuild (TSX → CJS) et
 * évalué avec un `require` qui sert le React de la racine et deux bouchons
 * (traduction = texte par défaut, icônes = rien).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const requireFromRepo = createRequire(import.meta.url);
const React = requireFromRepo('react') as typeof import('react');
const { createRoot } = requireFromRepo('react-dom/client') as typeof import('react-dom/client');
const { transformSync } = requireFromRepo('esbuild') as typeof import('esbuild');

const componentPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'cowork',
  'src',
  'renderer',
  'components',
  'settings',
  'SettingsServer.tsx'
);

function loadSettingsServer(): React.ComponentType {
  const source = fs.readFileSync(componentPath, 'utf8');
  const { code } = transformSync(source, {
    loader: 'tsx',
    format: 'cjs',
    jsx: 'automatic',
    target: 'es2022',
    sourcefile: componentPath,
  });
  const stubs: Record<string, unknown> = {
    'react-i18next': {
      useTranslation: () => ({
        t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
      }),
    },
    'lucide-react': new Proxy({}, { get: () => () => null }),
  };
  const localRequire = (id: string): unknown => (id in stubs ? stubs[id] : requireFromRepo(id));
  const mod: { exports: Record<string, unknown> } = { exports: {} };
  new Function('require', 'module', 'exports', code)(localRequire, mod, mod.exports);
  const component = mod.exports.SettingsServer;
  if (typeof component !== 'function') throw new Error('export SettingsServer introuvable');
  return component as React.ComponentType;
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;
let observer: MutationObserver | null = null;

afterEach(() => {
  observer?.disconnect();
  React.act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  observer = null;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('SettingsServer — Apply & restart après un échec d’enregistrement', () => {
  it('ne redémarre pas le serveur et n’annonce aucun succès quand config.save rejette', async () => {
    const SettingsServer = loadSettingsServer();
    const runningStatus = {
      running: true,
      port: 3000,
      host: '127.0.0.1',
      websocket: true,
      startedAt: null,
      error: null,
    };
    const save = vi.fn().mockRejectedValue(new Error('disk full'));
    const stop = vi.fn().mockResolvedValue({ ...runningStatus, running: false });
    const start = vi.fn().mockResolvedValue(runningStatus);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      config: {
        get: vi.fn().mockResolvedValue({
          server: { port: 3000, host: '127.0.0.1', websocketEnabled: true, jwtSecret: '' },
        }),
        save,
      },
      server: {
        status: vi.fn().mockResolvedValue(runningStatus),
        stop,
        start,
      },
    };

    const host = document.createElement('div');
    container = host;
    document.body.appendChild(host);
    // Mémorise tout texte affiché, même une notice retirée ensuite par son minuteur de 2,5 s.
    const seenTexts: string[] = [];
    observer = new MutationObserver(() => seenTexts.push(host.textContent ?? ''));
    observer.observe(host, { childList: true, subtree: true, characterData: true });

    await React.act(async () => {
      root = createRoot(host);
      root.render(React.createElement(SettingsServer));
    });

    const findApplyButton = (): HTMLButtonElement => {
      const button = Array.from(host.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('Apply & restart')
      );
      if (!button) throw new Error('bouton « Apply & restart » introuvable');
      return button;
    };
    const applyButton = await vi.waitFor(findApplyButton);

    await React.act(async () => {
      applyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Cycle retombé : enregistrement tenté, erreur affichée, bouton réactivé (plus « Restarting… »).
    await vi.waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
      expect(host.textContent ?? '').toContain('disk full');
      expect(findApplyButton().disabled).toBe(false);
    });
    await React.act(async () => {});
    seenTexts.push(host.textContent ?? '');

    expect({
      stopCalls: stop.mock.calls.length,
      startCalls: start.mock.calls.length,
      saveErrorShown: (host.textContent ?? '').includes('disk full'),
      successNoticeShown: seenTexts.some((text) => text.includes('Settings applied')),
    }).toEqual({
      stopCalls: 0,
      startCalls: 0,
      saveErrorShown: true,
      successNoticeShown: false,
    });
  });
});
