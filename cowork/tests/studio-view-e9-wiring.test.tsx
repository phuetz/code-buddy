/**
 * E9 — la nouvelle mise en page reste raccordée de bout en bout dans StudioView (NewShell) :
 * aperçu affiché sans clic, aller-retour Aperçu ↔ Code avec édition non enregistrée, frame
 * conservée, sélection puis demande, console jointe depuis le tiroir, cible qui ouvre Code,
 * fichiers techniques listés par le VRAI service de fichiers et seulement regroupés à l'affichage.
 *
 * Réels : dossier du projet, service de fichiers du processus principal (listProjectTree,
 * readProjectFile, writeProjectFile), StudioContextService (localisation), ProjectSecretsService
 * (masquage), StudioVersionsService (vrai git). Simulés : l'agent, le serveur d'aperçu, la frame
 * (postMessage), le relais console, l'éditeur CodeMirror et xterm (doublures qui comptent leurs montages).
 */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { Suspense } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { listProjectTree, readProjectFile, writeProjectFile } from '../src/main/studio/studio-files';
import { ProjectSecretsService } from '../src/main/studio/project-secrets-service';
import { StudioContextService } from '../src/main/studio/studio-context-service';
import { StudioVersionsService } from '../src/main/studio/studio-versions-service';

const h = vi.hoisted(() => ({ mounts: { editor: 0, terminal: 0 } }));

const ipc = {
  startSession: vi.fn(),
  continueSession: vi.fn(),
  stopSession: vi.fn(),
  getSessionMessages: vi.fn(async () => []),
  getSessionTraceSteps: vi.fn(async () => []),
};
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipc }));
vi.mock('../src/renderer/components/studio/CodeEditorPane', async () => {
  const React = await import('react');
  return {
    CodeEditorPane: ({ path: p, value, onChange }: { path: string; value: string; onChange: (v: string) => void }) => {
      const [dirty, setDirty] = React.useState(false);
      React.useEffect(() => {
        h.mounts.editor += 1;
      }, []);
      return (
        <div data-testid="editor">
          <span data-testid="editor-path">{p}</span>
          <textarea
            aria-label="code"
            value={value}
            onChange={(e) => {
              setDirty(true);
              onChange(e.target.value);
            }}
          />
          {dirty ? <span data-testid="editor-dirty" /> : null}
        </div>
      );
    },
  };
});
vi.mock('../src/renderer/components/studio/TerminalPane', async () => {
  const React = await import('react');
  return {
    TerminalPane: ({ visible }: { visible?: boolean }) => {
      React.useEffect(() => {
        h.mounts.terminal += 1;
      }, []);
      return <div data-testid="terminal" data-visible={String(visible)} />;
    },
  };
});

import { useAppStore } from '../src/renderer/store';
import { StudioView } from '../src/renderer/components/NewShell';

const BUTTON_TSX = `export function AddButton() {
  return (
    <button className="btn btn-primary">
      Ajouter
    </button>
  );
}
`;

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function sentText(call: number): string {
  const arg = ipc.continueSession.mock.calls[call]?.[1] as unknown;
  if (typeof arg === 'string') return arg;
  return (arg as { type: string; text?: string }[]).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
}

describe.skipIf(!hasGit())('StudioView E9 — mise en page raccordée de bout en bout', () => {
  let base: string;
  let root: string;
  let consoleListener: ((entry: unknown) => void) | null;
  let inspect: ReturnType<typeof vi.fn>;
  let filesList: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    Element.prototype.scrollIntoView = () => {};
  });

  beforeEach(async () => {
    h.mounts.editor = 0;
    h.mounts.terminal = 0;
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'studio-e9-')));
    root = path.join(base, 'app');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'index.html'), '<div id="root"></div><script type="module" src="/src/main.js"></script>\n');
    writeFileSync(path.join(root, 'src', 'main.js'), 'console.log(1);\n');
    writeFileSync(path.join(root, 'src', 'AddButton.tsx'), BUTTON_TSX);
    writeFileSync(path.join(root, 'package-lock.json'), '{ "lockfileVersion": 3 }\n');
    const versions = new StudioVersionsService();
    const context = new StudioContextService({ trustedRoots: () => [base] });
    const secrets = new ProjectSecretsService({ storeDir: path.join(base, 'cowork-data'), trustedRoots: () => [base] });
    // Écrit .codebuddy/ dans le projet (versions locales), comme en vrai.
    await versions.snapshot(root, 'auto/manual');
    consoleListener = null;
    inspect = vi.fn(async () => ({ ok: true }));
    filesList = vi.fn((r: string) => listProjectTree(r, { isTrustedWorkspace: () => true }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'linux',
      session: { updateSettings: vi.fn(async () => true) },
      model: { capabilities: vi.fn(async () => ({ supportsVision: false })) },
      studio: {
        preview: {
          probe: vi.fn(async () => ({ ok: true, data: { buildOutput: [], consoleErrors: [], pageErrors: [], overlay: false, placeholder: false, rootChildren: 2, textLength: 40 } })),
          watch: vi.fn(async () => ({ ok: true })),
          inspect,
          locate: (r: string, el: unknown) => context.locate(r, el as never),
          onConsole: (l: (entry: unknown) => void) => {
            consoleListener = l;
            return () => {
              consoleListener = null;
            };
          },
        },
        context: {
          candidates: (r: string) => context.candidates(r),
          read: (r: string, p: string[]) => context.read(r, p),
        },
        secrets: {
          list: (r: string) => secrets.list(r),
          set: (r: string, k: string, v: string) => secrets.set(r, k, v),
          remove: (r: string, k: string) => secrets.remove(r, k),
          redact: (r: string, t: string) => secrets.redact(r, t),
        },
        devServer: {
          start: vi.fn(async (req: { url: string }) => ({ ok: true, data: { pid: 4242, url: req.url, command: 'x' } })),
          stop: vi.fn(async () => ({ ok: true, data: { pid: 4242, output: '' } })),
          status: vi.fn(async () => ({ ok: true, data: { instances: [] } })),
          logs: vi.fn(async () => ({ ok: true, data: { lines: [] } })),
          onLog: () => () => {},
        },
        files: {
          list: filesList,
          read: (r: string, p: string) => readProjectFile(r, p, { isTrustedWorkspace: () => true }),
          write: (r: string, p: string, c: string) => writeProjectFile(r, p, c, { isTrustedWorkspace: () => true }),
          create: async () => ({ ok: true, data: { path: '' } }),
          rename: async () => ({ ok: true, data: { from: '', to: '' } }),
          delete: async () => ({ ok: true, data: { path: '' } }),
        },
        commands: {
          run: async () => ({ ok: true, data: { id: 'x', pid: 1 } }),
          runToEnd: async () => ({ ok: true, data: { id: 'x', code: 0 } }),
          kill: async () => ({ ok: true, data: undefined }),
          onOutput: () => () => {},
        },
        scaffold: { list: async () => ({ ok: true, data: [] }), generate: async () => ({ ok: false, error: 'n/a' }) },
        versions: {
          snapshot: (r: string, l: string) => versions.snapshot(r, l),
          list: (r: string) => versions.list(r),
          restore: (r: string, id: string) => versions.restore(r, id),
          revertPaths: (r: string, id: string, p: string[]) => versions.revertPaths(r, id, p),
          changedSince: (r: string, id: string) => versions.changedSince(r, id),
        },
        locks: { get: (r: string) => versions.getLocks(r), set: (r: string, p: string[]) => versions.setLocks(r, p) },
      },
    };
    const now = Date.now();
    useAppStore.setState({
      activeSessionId: 's1',
      appConfig: { model: 'modele-texte' },
      sessions: [
        { id: 's1', title: 'demo', status: 'idle', cwd: root, model: 'modele-texte', mountedPaths: [], allowedTools: [], memoryEnabled: true, createdAt: now, updatedAt: now },
      ],
      sessionStates: {
        s1: {
          messages: [],
          partialMessage: '',
          partialThinking: '',
          pendingTurns: [],
          queuedIntents: [],
          activeTurn: null,
          executionClock: { startAt: null, endAt: null },
          traceSteps: [],
          contextWindow: 0,
        },
      },
    } as never);
    ipc.continueSession.mockReset();
    ipc.continueSession.mockImplementation(async () => {
      const setTurn = (on: boolean) =>
        useAppStore.setState((st: { sessionStates: Record<string, object> }) => ({
          sessionStates: { ...st.sessionStates, s1: { ...st.sessionStates.s1, activeTurn: on ? { stepId: 't', userMessageId: 'u' } : null } },
        }) as never);
      act(() => setTurn(true));
      await new Promise((r) => setTimeout(r, 20));
      act(() => setTurn(false));
    });
  });

  afterEach(() => {
    cleanup();
    rmSync(base, { recursive: true, force: true });
  });

  async function renderStudio(): Promise<HTMLIFrameElement> {
    render(
      <Suspense fallback={<div>chargement</div>}>
        <StudioView />
      </Suspense>,
    );
    await screen.findByLabelText('Iteration message', {}, { timeout: 5000 });
    // Aperçu par défaut : la frame s'affiche sans aucun clic.
    return (await screen.findByTestId('studio-preview-frame', {}, { timeout: 5000 })) as HTMLIFrameElement;
  }

  it('aller-retour Aperçu ↔ Code : édition non enregistrée, frame, console jointe et tiroir conservés ; sélection puis demande', async () => {
    const frame = await renderStudio();
    const origin = new URL(frame.src).origin;
    expect(screen.queryByRole('navigation', { name: 'Project files' })).toBeNull();

    // Console : une erreur arrive, un clic sur Console ouvre le tiroir, on la joint.
    await waitFor(() => expect(consoleListener).not.toBeNull());
    act(() => {
      consoleListener?.({ level: 'error', message: "Uncaught TypeError: Cannot read properties of undefined (reading 'map')", source: '/src/main.js', line: 4, at: 1 });
    });
    fireEvent.click(screen.getByTestId('studio-bottom-console'));
    expect(await screen.findByText(/reading 'map'/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('studio-console-attach'));
    expect((await screen.findByTestId('studio-attachment-journaux')).textContent).toContain('1 line(s) — browser console');

    // Code : arbre + éditeur ; on modifie src/main.js sans enregistrer.
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    const tree = screen.getByRole('navigation', { name: 'Project files' });
    fireEvent.click(within(tree).getByText('src'));
    fireEvent.click(within(tree).getByText('main.js'));
    await waitFor(() => expect(screen.getByTestId('editor-path').textContent).toBe('src/main.js'));
    fireEvent.change(screen.getByLabelText('code'), { target: { value: 'console.log("non enregistré");\n' } });
    expect(screen.getByTestId('editor-dirty')).toBeTruthy();
    const editorMounts = h.mounts.editor;

    // Retour à l'aperçu puis à Code : rien n'est perdu, rien n'est remonté.
    fireEvent.click(screen.getByTestId('studio-tab-preview'));
    expect(screen.getByTestId('studio-preview-frame')).toBe(frame);
    expect(screen.getByTestId('studio-drawer-body').hasAttribute('hidden')).toBe(false);
    expect(screen.getByText(/reading 'map'/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    expect((screen.getByLabelText('code') as HTMLTextAreaElement).value).toBe('console.log("non enregistré");\n');
    expect(screen.getByTestId('editor-dirty')).toBeTruthy();
    expect(h.mounts.editor).toBe(editorMounts);
    expect(readFileSync(path.join(root, 'src', 'main.js'), 'utf8')).toBe('console.log(1);\n');

    // Sélection dans l'aperçu (même frame) : la pastille désigne le fichier, un clic l'ouvre dans Code.
    fireEvent.click(screen.getByTestId('studio-tab-preview'));
    fireEvent.click(screen.getByTestId('preview-select'));
    await waitFor(() => expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ enable: true })));
    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin,
          data: { source: 'codebuddy-studio-inspector', kind: 'select', element: { tag: 'button', text: 'Ajouter', classes: ['btn', 'btn-primary'], component: 'AddButton', source: { fileName: path.join(root, 'src', 'AddButton.tsx'), lineNumber: 3 } } },
        }),
      );
    });
    const open = await screen.findByTestId('studio-attachment-cible-open', {}, { timeout: 5000 });
    expect(screen.getByTestId('studio-attachment-cible').textContent).toContain('src/AddButton.tsx:3-5');
    fireEvent.click(open);
    expect(screen.getByTestId('studio-tab-code').getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(screen.getByTestId('editor-path').textContent).toBe('src/AddButton.tsx'));
    expect(screen.getByTestId('studio-attachment-cible')).toBeTruthy();

    // La demande part avec la cible et la console jointe, puis les pastilles se vident.
    fireEvent.change(screen.getByLabelText('Iteration message'), { target: { value: 'Rends ce bouton rouge' } });
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(ipc.continueSession).toHaveBeenCalledTimes(1));
    const sent = sentText(0);
    expect(sent).toContain('- source: src/AddButton.tsx, lines 3 to 5 (located by: exact React source)');
    expect(sent).toContain("[error] Uncaught TypeError: Cannot read properties of undefined (reading 'map') (/src/main.js:4)");
    expect(sent.endsWith('Rends ce bouton rouge')).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('studio-attachment-cible')).toBeNull());
    expect(screen.queryByTestId('studio-attachment-journaux')).toBeNull();
  }, 30_000);

  it('fichiers techniques : listés par le vrai service, regroupés à l’affichage, ouverts avec leur chemin exact', async () => {
    await renderStudio();
    await waitFor(() => expect(filesList).toHaveBeenCalled());
    const listed = (await listProjectTree(root, { isTrustedWorkspace: () => true })) as { ok: true; data: { path: string }[] };
    // Le service ne filtre rien de nouveau : .codebuddy et package-lock.json sont bien listés (sans
    // package.json, le projet reste statique et l'aperçu démarre seul).
    expect(listed.data.map((n) => n.path)).toEqual(expect.arrayContaining(['.codebuddy', 'package-lock.json', 'index.html']));

    fireEvent.click(screen.getByTestId('studio-tab-code'));
    const toggle = await screen.findByTestId('studio-tree-technical-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const tree = screen.getByRole('navigation', { name: 'Project files' });
    expect(within(tree).getByText('index.html')).toBeTruthy();
    expect(within(tree).queryByText('package-lock.json')).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(within(screen.getByTestId('studio-tree-technical')).getByText('package-lock.json'));
    await waitFor(() => expect(screen.getByTestId('editor-path').textContent).toBe('package-lock.json'));
    expect((screen.getByLabelText('code') as HTMLTextAreaElement).value).toBe('{ "lockfileVersion": 3 }\n');

    // Verrouiller un fichier technique : chemin exact écrit dans .codebuddy/studio-locks.json, et il
    // quitte le groupe pour rester visible avec son cadenas.
    fireEvent.click(within(screen.getByTestId('studio-tree-technical')).getByTestId('studio-lock-toggle-package-lock.json'));
    await waitFor(() =>
      expect(JSON.parse(readFileSync(path.join(root, '.codebuddy', 'studio-locks.json'), 'utf8'))).toEqual({ locked: ['package-lock.json'] }),
    );
    await waitFor(() => expect(screen.getByTestId('studio-tree-technical').contains(screen.getByTestId('studio-locked-package-lock.json'))).toBe(false));
  }, 30_000);
});
