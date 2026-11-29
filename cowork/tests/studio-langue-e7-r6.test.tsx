/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 6) — la barre d'état et les bandeaux d'App Studio suivent la langue active, et
 * aucun diagnostic d'origine n'est affiché brut dans le corps ni perdu.
 *
 * Constats de la revue de reprise 5, rejoués dans le vrai `StudioView` :
 *  A1. démarrage d'un aperçu statique, module cœur indisponible (vrai `StudioDevServer`,
 *      `loadCoreModule() → null`) : « Core app_server tool is unavailable » brut dans l'écran français ;
 *  A2. `npm install` terminé avec le code 1 : la phrase gardait la langue de sa création ;
 *  A3. génération refusée depuis l'écran vide (vrai `ProjectSecretsService` sans dossier de confiance) :
 *      le diagnostic conservé n'était consultable nulle part.
 * Même forme, non nommés par la revue mais vus au balayage de cette reprise :
 *  A4. aperçu cassé après les corrections automatiques : identifiants anglais (`runtime`) dans le corps ;
 *  B.  bandeaux du menu Publier (archive, dossier du site, GitHub) : phrase figée à sa création, message
 *      du processus principal brut dans le corps, commentaire anglais au milieu des commandes GitHub ;
 *  C.  aperçu de la discussion (`StudioPreviewPane`) : message du moteur brut dans le corps.
 *
 * Chaque cas : rendu dans une langue, puis bascule dans l'autre, dans les deux sens. Hors des blocs
 * « Détails techniques » (et des blocs de commandes, non traduits par choix), une seule langue ; le
 * diagnostic d'origine reste intact dans un `<details>` replié, avant et après la bascule.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { execFile, execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { Suspense } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Module cœur indisponible (le constat A1 de la revue) : le vrai service d'aperçu produit lui-même son erreur.
vi.mock('../src/main/utils/core-loader', () => ({ loadCoreModule: vi.fn(async () => null) }));

import { StudioDevServer } from '../src/main/studio/dev-server-service';
import { GithubService } from '../src/main/studio/github-service';
import { guardSiteExport, ProjectSecretsService } from '../src/main/studio/project-secrets-service';
import { StudioVersionsService } from '../src/main/studio/studio-versions-service';

const ipc = {
  startSession: vi.fn(),
  continueSession: vi.fn(),
  stopSession: vi.fn(),
  getSessionMessages: vi.fn(async () => []),
  getSessionTraceSteps: vi.fn(async () => []),
};
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipc }));
vi.mock('../src/renderer/components/studio/CodeEditorPane', () => ({
  CodeEditorPane: ({ path: p }: { path: string }) => <div data-testid="editor">{p}</div>,
}));
vi.mock('../src/renderer/components/studio/TerminalPane', () => ({
  TerminalPane: () => <div data-testid="terminal" />,
}));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { StudioView } from '../src/renderer/components/NewShell';
import { AppStudioView, type AppStudioViewProps } from '../src/renderer/components/studio/AppStudioView';
import { StudioPreviewPane } from '../src/renderer/components/studio-iterate/StudioPreviewPane';
import type { AppStudioApis } from '../src/renderer/components/studio/studio-api';
import { expectEnglish, expectFrench, readable } from './helpers/one-language';

/** Ce que la revue a vu, ou ce que l'écran affichait avant la correction, dans l'autre langue. */
const ENGLISH_IN_FR = [
  'unavailable',
  'could not',
  'exited with code',
  'Broken preview',
  'runtime',
  'Generation cancelled',
  'Finish the push',
  'without the gh CLI',
  'not authenticated',
  'did not',
  'failed',
];
const FRENCH_IN_EN = [
  'n’a pas pu',
  'a échoué',
  's’est terminé',
  'Aperçu cassé',
  'erreur',
  'Génération annulée',
  'Terminez',
  'secret du projet',
  'serveur',
];

const DETAILS = [
  'build-error-details',
  'build-note-details',
  'build-problem-details',
  'studio-export-details',
  'studio-github-details',
  'studio-preview-error-details',
];
/** Blocs de commandes GitHub : des commandes, non traduites par choix (comme dans « Détails techniques »). */
const COMMANDS = ['studio-github-commands'];

const checkOneLanguage = (root: Element, lang: 'fr' | 'en') => {
  const strings = readable(root, [...DETAILS, ...COMMANDS]);
  if (lang === 'fr') expectFrench(strings, ENGLISH_IN_FR);
  else expectEnglish(strings, FRENCH_IN_EN);
  return strings;
};

/** Le diagnostic est dans un `<details>` replié, intact. */
const expectFoldedDetails = (testId: string, raw: string) => {
  const details = screen.getByTestId(testId) as HTMLDetailsElement;
  expect(details.tagName).toBe('DETAILS');
  expect(details.open).toBe(false);
  expect(details.textContent).toContain(raw);
};

const switchTo = async (lang: string) => {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
};

const inBothDirections = [
  ['fr', 'en'],
  ['en', 'fr'],
] as const;

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function listTree(root: string, rel = ''): unknown[] {
  return readdirSync(path.join(root, rel))
    .filter((name) => name !== '.codebuddy' && name !== '.git')
    .map((name) => {
      const p = rel ? `${rel}/${name}` : name;
      const isDir = statSync(path.join(root, p)).isDirectory();
      return isDir
        ? { name, path: p, type: 'directory', children: listTree(root, p) }
        : { name, path: p, type: 'file' };
    });
}

afterAll(async () => {
  await i18n.changeLanguage('en');
});

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

// --- A. Barre d'état du vrai StudioView ---------------------------------------------------------

describe.skipIf(!hasGit())('A — barre d’état du vrai StudioView', () => {
  let base: string;
  let root: string;
  let devServer: StudioDevServer;
  let startSpy: ReturnType<typeof vi.fn>;
  let runToEnd: ReturnType<typeof vi.fn>;
  let probe: ReturnType<typeof vi.fn>;
  const versions = new StudioVersionsService();

  // Tout appel qui touche le dossier du test est suivi : il est attendu avant la suppression du dossier.
  const pending = new Set<Promise<unknown>>();
  const track = <R,>(promise: Promise<R>): Promise<R> => {
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise)
    );
    return promise;
  };
  const tracked =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      track(fn(...args));
  const drain = async () => {
    for (let quiet = 0; quiet < 2; ) {
      if (pending.size > 0) {
        quiet = 0;
        await Promise.allSettled([...pending]);
      } else quiet += 1;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };

  const setTurn = (on: boolean) =>
    useAppStore.setState(
      (st: { sessionStates: Record<string, object> }) =>
        ({
          sessionStates: {
            ...st.sessionStates,
            s1: { ...st.sessionStates.s1, activeTurn: on ? { stepId: 't', userMessageId: 'u' } : null },
          },
        }) as never
    );

  const install = (opts: { secrets?: ProjectSecretsService; useRealDevServer?: boolean } = {}) => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'linux',
      session: { updateSettings: vi.fn(async () => true) },
      studio: {
        preview: { probe },
        ...(opts.secrets
          ? {
              secrets: {
                list: tracked((r: string) => opts.secrets!.list(r)),
                set: tracked((r: string, k: string, v: string) => opts.secrets!.set(r, k, v)),
                remove: tracked((r: string, k: string) => opts.secrets!.remove(r, k)),
                redact: tracked((r: string, t: string) => opts.secrets!.redact(r, t)),
              },
            }
          : {}),
        devServer: {
          start: startSpy,
          stop: vi.fn(async () => ({ ok: true, data: { pid: 4242, output: '' } })),
          status: vi.fn(async () => ({ ok: true, data: { instances: [] } })),
          logs: vi.fn(async () => ({ ok: true, data: { lines: [] } })),
          onLog: () => () => {},
        },
        files: {
          list: tracked(async (r: string) => ({ ok: true, data: listTree(r) })),
          read: tracked(async (r: string, p: string) =>
            existsSync(path.join(r, p))
              ? { ok: true, data: { path: p, content: readFileSync(path.join(r, p), 'utf8') } }
              : { ok: false, error: 'ENOENT' }
          ),
          write: tracked(async (r: string, p: string, c: string) => {
            mkdirSync(path.dirname(path.join(r, p)), { recursive: true });
            writeFileSync(path.join(r, p), c);
            return { ok: true, data: { path: p } };
          }),
          create: async () => ({ ok: true, data: { path: '' } }),
          rename: async () => ({ ok: true, data: { from: '', to: '' } }),
          delete: async () => ({ ok: true, data: { path: '' } }),
        },
        commands: {
          run: async () => ({ ok: true, data: { id: 'x', pid: 1 } }),
          runToEnd,
          kill: async () => ({ ok: true, data: undefined }),
          onOutput: () => () => {},
        },
        scaffold: {
          list: async () => ({ ok: true, data: [] }),
          generate: async () => ({ ok: false, error: 'n/a' }),
        },
        versions: {
          snapshot: tracked((r: string, l: string) => versions.snapshot(r, l)),
          list: tracked((r: string) => versions.list(r)),
          restore: tracked((r: string, id: string) => versions.restore(r, id)),
          revertPaths: tracked((r: string, id: string, p: string[]) => versions.revertPaths(r, id, p)),
          changedSince: tracked((r: string, id: string) => versions.changedSince(r, id)),
        },
        locks: {
          get: tracked((r: string) => versions.getLocks(r)),
          set: tracked((r: string, p: string[]) => versions.setLocks(r, p)),
        },
      },
    };
  };

  const withSession = () => {
    const now = Date.now();
    useAppStore.setState({
      activeSessionId: 's1',
      workingDir: base,
      sessions: [
        {
          id: 's1',
          title: 'demo',
          status: 'idle',
          cwd: root,
          mountedPaths: [],
          allowedTools: [],
          memoryEnabled: true,
          createdAt: now,
          updatedAt: now,
        },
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
  };

  beforeEach(async () => {
    await switchTo('en');
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e7-r6-')));
    root = path.join(base, 'app');
    mkdirSync(root, { recursive: true });
    devServer = new StudioDevServer();
    // Le vrai service d'aperçu : avec `loadCoreModule() → null`, il répond lui-même son erreur.
    startSpy = vi.fn((req: { cwd: string; command: string; url: string }) => track(devServer.start(req)));
    runToEnd = vi.fn(async () => ({ ok: true, data: { id: 'x', code: 0 } }));
    probe = vi.fn(async () => ({
      ok: true,
      data: { buildOutput: [], consoleErrors: [], pageErrors: [], overlay: false, placeholder: false, rootChildren: 2, textLength: 40 },
    }));
    ipc.startSession.mockReset();
    ipc.continueSession.mockReset();
    ipc.continueSession.mockImplementation(() =>
      track(
        (async () => {
          act(() => setTurn(true));
          await new Promise((r) => setTimeout(r, 30));
          act(() => setTurn(false));
        })()
      )
    );
  });

  afterEach(async () => {
    cleanup();
    await drain();
    rmSync(base, { recursive: true, force: true });
  });

  const mount = async () => {
    render(
      <Suspense fallback={<div>chargement</div>}>
        <StudioView />
      </Suspense>
    );
    await screen.findByTestId('build-status-strip', {}, { timeout: 5000 });
  };
  const strip = () => screen.getByTestId('build-status-strip');
  /** Attend la phase « Erreur » (repère présent avant comme après la correction). */
  const waitForErrorPhase = () =>
    waitFor(() => expect(strip().textContent).toContain(i18n.t('studio.build.phase.error')), { timeout: 5000 });

  it.each(inBothDirections)(
    'A1. démarrage refusé par le vrai service d’aperçu (module cœur absent) : vu en %s, relu en %s',
    async (from, to) => {
      writeFileSync(path.join(root, 'index.html'), '<h1>Bonjour</h1>\n');
      install();
      withSession();
      await switchTo(from);
      await mount();
      // Projet statique : l'aperçu démarre seul, et le vrai service refuse.
      await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1), { timeout: 5000 });
      await waitForErrorPhase();
      const before = strip().textContent;
      checkOneLanguage(strip(), from);
      expectFoldedDetails('build-error-details', 'Core app_server tool is unavailable');
      expect(screen.getByTestId('build-message').textContent).toBe(i18n.t('studio.build.failure.startFailed'));

      await switchTo(to);
      checkOneLanguage(strip(), to);
      expect(strip().textContent).not.toBe(before);
      expect(screen.getByTestId('build-message').textContent).toBe(i18n.t('studio.build.failure.startFailed'));
      expectFoldedDetails('build-error-details', 'Core app_server tool is unavailable');
      expect(startSpy).toHaveBeenCalledTimes(1); // la bascule ne relance rien
    },
    30_000
  );

  it.each(inBothDirections)(
    'A2. npm install terminé avec le code 1 : vu en %s, relu en %s, le code reste',
    async (from, to) => {
      writeFileSync(path.join(root, 'package.json'), '{"dependencies":{"react":"18.3.1"},"scripts":{"dev":"vite"}}\n');
      runToEnd.mockImplementation(async () => ({ ok: true, data: { id: 'x', code: 1 } }));
      install();
      withSession();
      await switchTo(from);
      await mount();
      fireEvent.click(await screen.findByRole('button', { name: i18n.t('studio.run') }, { timeout: 5000 }));
      await waitFor(() => expect(runToEnd).toHaveBeenCalledTimes(1));
      await waitForErrorPhase();
      expect(strip().textContent).toContain(i18n.t('studio.iterate.log.installExit', { code: 1 }));
      const before = strip().textContent;
      checkOneLanguage(strip(), from);

      await switchTo(to);
      checkOneLanguage(strip(), to);
      expect(strip().textContent).not.toBe(before);
      const after = screen.getByTestId('build-message').textContent;
      expect(after).toBe(i18n.t('studio.iterate.log.installExit', { code: 1 }));
      expect(after).toMatch(/\b1\b/);
      expect(runToEnd).toHaveBeenCalledTimes(1);
      expect(startSpy).not.toHaveBeenCalled(); // aucun serveur condamné lancé après l'échec
    },
    30_000
  );

  it.each(inBothDirections)(
    'A3. génération refusée depuis l’écran vide : diagnostic replié sous la note, vu en %s, relu en %s',
    async (from, to) => {
      const secrets = new ProjectSecretsService({ storeDir: path.join(base, 'cowork-data'), trustedRoots: () => [] });
      install({ secrets });
      useAppStore.setState({ activeSessionId: null, workingDir: base, sessions: [], sessionStates: {} } as never);
      await switchTo(from);
      await mount();
      fireEvent.change(screen.getByPlaceholderText(i18n.t('studio.composerPlaceholder')), {
        target: { value: 'Une application de notes' },
      });
      fireEvent.change(screen.getByLabelText(i18n.t('studio.composer.destinationFolder')), { target: { value: root } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: new RegExp(i18n.t('studio.composer.generateWithAI')) }));
      });
      await waitFor(() => expect(screen.getByTestId('build-note').textContent).toBe(i18n.t('studio.generationCancelledSecrets')));
      const before = screen.getByTestId('build-note').textContent;
      checkOneLanguage(strip(), from);
      expect(readable(strip(), DETAILS).join(' ')).not.toContain('trusted workspaces');
      expectFoldedDetails('build-note-details', 'project is outside trusted workspaces (failed)');

      await switchTo(to);
      checkOneLanguage(strip(), to);
      expect(screen.getByTestId('build-note').textContent).not.toBe(before);
      expectFoldedDetails('build-note-details', 'project is outside trusted workspaces (failed)');
      // Rien n'est parti vers le modèle.
      expect(ipc.startSession).not.toHaveBeenCalled();
      expect(ipc.continueSession).not.toHaveBeenCalled();
    },
    30_000
  );

  it.each(inBothDirections)(
    'A4. aperçu cassé après les corrections automatiques : genres traduits, diagnostic replié, vu en %s, relu en %s',
    async (from, to) => {
      writeFileSync(path.join(root, 'index.html'), '<h1>Bonjour</h1>\n');
      probe.mockImplementation(async () => ({
        ok: true,
        data: {
          buildOutput: [],
          consoleErrors: [],
          pageErrors: ['ReferenceError: x is not defined'],
          overlay: false,
          placeholder: false,
          rootChildren: 2,
          textLength: 40,
        },
      }));
      startSpy.mockImplementation(async (req: { url: string }) => ({ ok: true, data: { pid: 4242, url: req.url, command: 'x' } }));
      install();
      withSession();
      await switchTo(from);
      await mount();
      await waitFor(() => expect(startSpy).toHaveBeenCalled(), { timeout: 5000 });
      const composer = screen.getByLabelText(i18n.t('studioChat.composerLabel')) as HTMLTextAreaElement;
      fireEvent.change(composer, { target: { value: 'Ajoute une liste' } });
      await act(async () => {
        fireEvent.keyDown(composer, { key: 'Enter' });
      });
      // 1 tour utilisateur + 3 corrections automatiques, puis le problème reste affiché.
      const problem = await screen.findByTestId('build-problem', {}, { timeout: 20_000 });
      expect(ipc.continueSession).toHaveBeenCalledTimes(4);
      const before = problem.textContent;
      checkOneLanguage(strip(), from);
      expect(within(problem).getByText(new RegExp(i18n.t('studio.build.problemKind.runtime')))).toBeTruthy();
      expectFoldedDetails('build-problem-details', 'runtime: ReferenceError: x is not defined');

      await switchTo(to);
      checkOneLanguage(strip(), to);
      expect(screen.getByTestId('build-problem').textContent).not.toBe(before);
      expectFoldedDetails('build-problem-details', 'runtime: ReferenceError: x is not defined');
      expect(ipc.continueSession).toHaveBeenCalledTimes(4);
    },
    40_000
  );
});

// --- B. Bandeaux du menu Publier ----------------------------------------------------------------

describe('B — bandeaux du menu Publier', () => {
  const setApi = (studio: Record<string, unknown>) => {
    (window as unknown as { electronAPI: unknown }).electronAPI = { studio, showItemInFolder: vi.fn() };
  };
  const props = (): AppStudioViewProps =>
    ({
      tree: [{ name: 'index.html', path: 'index.html', type: 'file' }],
      activeFile: null,
      fileContent: '',
      previewUrl: null,
      previewStatus: 'idle',
      terminalOutput: [],
      buildPhase: 'idle',
      buildElapsedMs: 0,
      templates: [],
      workingDir: '/tmp/projet',
      onScaffold: vi.fn(),
      onPrompt: vi.fn(),
      onOpenFile: vi.fn(),
      onChangeFileContent: vi.fn(),
      onSaveFile: vi.fn(),
      onStartPreview: vi.fn(),
      onReloadPreview: vi.fn(),
      onTerminalInput: vi.fn(),
      onClearTerminal: vi.fn(),
      onStopBuild: vi.fn(),
    }) as unknown as AppStudioViewProps;

  beforeEach(async () => {
    await switchTo('en');
  });
  afterEach(() => cleanup());

  const publish = (item: string) => {
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${i18n.t('studio.publish')}`) }));
    fireEvent.click(screen.getByTestId(item));
  };

  // Le processus principal répond en français : c'est un diagnostic, il ne doit pas entrer dans le corps anglais.
  const ZIP_RAW = 'Export annulé : un secret du projet figure en clair dans config.js.';
  const SITE_RAW = 'npm run build exited with code 2';

  it.each(inBothDirections)('B1. archive zip refusée : vu en %s, relu en %s', async (from, to) => {
    setApi({ exportZip: vi.fn(async () => ({ ok: false, error: ZIP_RAW })) });
    await switchTo(from);
    render(<AppStudioView {...props()} />);
    publish('studio-export-zip');
    const banner = await screen.findByTestId('studio-export-result');
    const before = banner.textContent;
    checkOneLanguage(banner, from);
    expectFoldedDetails('studio-export-details', ZIP_RAW);
    expect(screen.getByTestId('studio-export-message').textContent).toBe(i18n.t('studio.export.zipFailed'));
    await switchTo(to);
    checkOneLanguage(screen.getByTestId('studio-export-result'), to);
    expect(screen.getByTestId('studio-export-result').textContent).not.toBe(before);
    expectFoldedDetails('studio-export-details', ZIP_RAW);
  });

  it.each(inBothDirections)('B2. dossier du site en échec, avec journal de construction : vu en %s, relu en %s', async (from, to) => {
    setApi({ exportSite: vi.fn(async () => ({ ok: false, error: SITE_RAW, buildLog: ['vite v5 building for production…', 'error: Failed to resolve import'] })) });
    await switchTo(from);
    render(<AppStudioView {...props()} />);
    publish('studio-export-site');
    const banner = await screen.findByTestId('studio-export-result');
    const before = banner.textContent;
    checkOneLanguage(banner, from);
    expectFoldedDetails('studio-export-details', SITE_RAW);
    expectFoldedDetails('studio-export-details', 'error: Failed to resolve import');
    await switchTo(to);
    checkOneLanguage(screen.getByTestId('studio-export-result'), to);
    expect(screen.getByTestId('studio-export-result').textContent).not.toBe(before);
  });

  it.each(inBothDirections)('B3. succès : la phrase suit aussi la langue (%s → %s)', async (from, to) => {
    setApi({ exportSite: vi.fn(async () => ({ ok: true, data: { kind: 'build', files: 12, savedTo: '/tmp/site' } })) });
    await switchTo(from);
    render(<AppStudioView {...props()} />);
    publish('studio-export-site');
    const banner = await screen.findByTestId('studio-export-result');
    expect(banner.textContent).toContain(i18n.t('studio.siteExportedBuild', { files: 12 }));
    await switchTo(to);
    checkOneLanguage(screen.getByTestId('studio-export-result'), to);
    expect(screen.getByTestId('studio-export-result').textContent).toContain(i18n.t('studio.siteExportedBuild', { files: 12 }));
  });

  // Cas connu (revue avant clôture de la reprise 6) : un secret du projet dans les fichiers exportés. La raison
  // doit rester DANS le corps, traduite — pas seulement repliée, en français, dans un écran anglais.
  it.each(inBothDirections)('B5. archive zip refusée pour secret en clair : raison traduite dans le corps (%s → %s)', async (from, to) => {
    // Forme exacte de la réponse du gestionnaire IPC `studio.exportZip` (src/main/index.ts).
    const leaks = ['src/config.ts'];
    setApi({
      exportZip: vi.fn(async () => ({
        ok: false,
        error: `Export annulé : un secret du projet figure en clair dans ${leaks.join(', ')}.`,
        code: 'secretLeak',
        files: leaks,
      })),
    });
    await switchTo(from);
    render(<AppStudioView {...props()} />);
    publish('studio-export-zip');
    const banner = await screen.findByTestId('studio-export-result');
    checkOneLanguage(banner, from);
    expect(screen.getByTestId('studio-export-message').textContent).toBe(i18n.t('studio.export.zipSecretLeak', { files: 'src/config.ts' }));
    expect(screen.getByTestId('studio-export-message').textContent).toContain('src/config.ts');
    expectFoldedDetails('studio-export-details', 'Export annulé : un secret du projet figure en clair dans src/config.ts.');
    await switchTo(to);
    checkOneLanguage(screen.getByTestId('studio-export-result'), to);
    expect(screen.getByTestId('studio-export-message').textContent).toBe(i18n.t('studio.export.zipSecretLeak', { files: 'src/config.ts' }));
  });

  it.each(inBothDirections)('B6. dossier du site refusé par le vrai garde des secrets : raison traduite dans le corps (%s → %s)', async (from, to) => {
    const dist = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e7-r6-dist-')));
    try {
      // Le vrai `guardSiteExport` (branché sur l'IPC studio.exportSite) façonne la réponse ; seule la détection est fournie.
      const refused = await guardSiteExport({ findLeaks: async () => ['assets/index.js'] }, '/tmp/projet', {
        ok: true,
        data: { kind: 'build', files: 2, savedTo: dist },
      });
      expect(refused.ok).toBe(false);
      setApi({ exportSite: vi.fn(async () => refused) });
      await switchTo(from);
      render(<AppStudioView {...props()} />);
      publish('studio-export-site');
      const banner = await screen.findByTestId('studio-export-result');
      checkOneLanguage(banner, from);
      expect(screen.getByTestId('studio-export-message').textContent).toBe(i18n.t('studio.export.siteSecretLeak', { files: 'assets/index.js' }));
      expectFoldedDetails('studio-export-details', 'Export annulé : un secret du projet se retrouve dans le site construit (assets/index.js).');
      await switchTo(to);
      checkOneLanguage(screen.getByTestId('studio-export-result'), to);
      expect(screen.getByTestId('studio-export-message').textContent).toBe(i18n.t('studio.export.siteSecretLeak', { files: 'assets/index.js' }));
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  describe.skipIf(!hasGit())('GitHub, vrai GithubService sans outil gh', () => {
    let dir: string;
    beforeEach(() => {
      dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e7-r6-gh-')));
      writeFileSync(path.join(dir, 'index.html'), '<h1>Bonjour</h1>\n');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it.each(inBothDirections)('B4. envoi manuel : vu en %s, relu en %s', async (from, to) => {
      const real = promisify(execFile);
      // `which gh` échoue (outil absent) ; git s'exécute réellement, identité fournie par l'environnement.
      const exec = ((cmd: string, args: string[], opts: Record<string, unknown> = {}) =>
        cmd === 'which' || cmd === 'where'
          ? Promise.reject(new Error('gh: not found'))
          : real(cmd, args, {
              ...opts,
              env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
            })) as unknown as ConstructorParameters<typeof GithubService>[0];
      const service = new GithubService(exec);
      const push = vi.fn((req: { root: string }) => service.push(req));
      setApi({ github: { push } });
      await switchTo(from);
      render(<AppStudioView {...props()} workingDir={dir} />);
      publish('studio-github-push');
      const banner = await screen.findByTestId('studio-github-result', {}, { timeout: 10_000 });
      expect(push).toHaveBeenCalledWith({ root: dir });
      const before = banner.textContent;
      checkOneLanguage(banner, from);
      expectFoldedDetails('studio-github-details', 'gh CLI not available or not authenticated');
      // Les commandes restent lisibles telles quelles ; le commentaire anglais n'y est plus.
      const commands = screen.getAllByTestId('studio-github-commands').map((n) => n.textContent ?? '');
      expect(commands.join('\n')).toContain('git push -u origin HEAD');
      expect(commands.join('\n')).not.toContain('without the gh CLI');
      await switchTo(to);
      checkOneLanguage(screen.getByTestId('studio-github-result'), to);
      expect(screen.getByTestId('studio-github-result').textContent).not.toBe(before);
      expectFoldedDetails('studio-github-details', 'gh CLI not available or not authenticated');
    }, 20_000);
  });
});

// --- C. Aperçu de la discussion -----------------------------------------------------------------

describe('C — StudioPreviewPane : message du moteur', () => {
  beforeEach(async () => {
    await switchTo('en');
  });
  afterEach(() => cleanup());

  const RAW = 'Port 5173 is already in use by another service';
  const apis = () =>
    ({
      devServer: {
        start: vi.fn(async () => ({ ok: false as const, error: RAW })),
        stop: vi.fn(),
        status: vi.fn(async () => ({ ok: true as const, data: { instances: [], raw: '' } })),
        logs: vi.fn(),
      },
      files: { read: vi.fn(async () => ({ ok: false as const, error: 'absent' })) },
    }) as unknown as AppStudioApis;

  it.each(inBothDirections)('C1. échec de démarrage : vu en %s, relu en %s', async (from, to) => {
    await switchTo(from);
    const view = render(<StudioPreviewPane apis={apis()} cwd="/proj" />);
    await act(async () => {
      fireEvent.click(screen.getByLabelText(i18n.t('studio.iterate.startLabel')));
    });
    await waitFor(() => expect(view.container.textContent).toContain(i18n.t('studio.iterate.devServerFailed')));
    checkOneLanguage(view.container, from);
    expectFoldedDetails('studio-preview-error-details', RAW);
    await switchTo(to);
    expect(view.container.textContent).toContain(i18n.t('studio.iterate.devServerFailed'));
    checkOneLanguage(view.container, to);
    expectFoldedDetails('studio-preview-error-details', RAW);
  });
});
