/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 4) — l'annulation d'envoi quand le masquage des secrets échoue.
 *
 * `NewShell` gardait dans un état la PHRASE déjà traduite (`sendNote`) : après un changement de langue,
 * le message restait dans la langue de sa création. L'état retient maintenant une CLÉ de cas
 * (`send` / `generation`) ; la phrase est calculée au rendu. Banc : le vrai `StudioView`, le vrai
 * `ProjectSecretsService` (aucun dossier de confiance : `redact` refuse réellement le projet, comme dans
 * la reproduction de la contre-revue), un projet et un stockage jetables.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { execFileSync } from 'child_process';
import fs, {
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
import { Suspense } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectSecretsService } from '../src/main/studio/project-secrets-service';
import { StudioContextService } from '../src/main/studio/studio-context-service';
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
import {
  expectEnglish as expectEnglishWith,
  expectFrench as expectFrenchWith,
  readable,
} from './helpers/one-language';

const FRENCH_IN_EN = [
  'Envoi annulé',
  'impossible de masquer',
  'secrets du projet',
  'Génération annulée',
];
const ENGLISH_IN_FR = [
  'Send cancelled',
  'could not be masked',
  'project secrets',
  'Generation cancelled',
];

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function listTree(root: string, rel = ''): unknown[] {
  if (!existsSync(path.join(root, rel))) return []; // dossier supprimé à la fin d'un test
  return readdirSync(path.join(root, rel))
    .filter((name) => name !== '.codebuddy')
    .map((name) => {
      const p = rel ? `${rel}/${name}` : name;
      const isDir = statSync(path.join(root, p)).isDirectory();
      return isDir
        ? { name, path: p, type: 'directory', children: listTree(root, p) }
        : { name, path: p, type: 'file' };
    });
}

describe.skipIf(!hasGit())('E7 reprise 4 — l’annulation d’envoi suit la langue active', () => {
  let base: string;
  let root: string;
  let redactSpy: ReturnType<typeof vi.fn>;
  let secrets: ProjectSecretsService;

  beforeAll(() => {
    Element.prototype.scrollIntoView = () => {};
  });

  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e7-sendnote-')));
    root = path.join(base, 'app');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(
      path.join(root, 'index.html'),
      '<div id="root"></div><script type="module" src="/src/main.js"></script>\n'
    );
    writeFileSync(path.join(root, 'src', 'main.js'), 'console.log(1);\n');
    const versions = new StudioVersionsService();
    const context = new StudioContextService({ trustedRoots: () => [base] });
    // Aucun dossier de confiance : `redact` refuse réellement le projet affiché (panne contrôlée).
    secrets = new ProjectSecretsService({
      storeDir: path.join(base, 'cowork-data'),
      trustedRoots: () => [],
    });
    const inspect = vi.fn(async () => ({ ok: true }));
    const capabilities = vi.fn(async () => ({ supportsVision: false }));
    redactSpy = vi.fn((r: string, t: string) => secrets.redact(r, t));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'linux',
      model: { capabilities },
      studio: {
        preview: {
          probe: vi.fn(async () => ({
            ok: true,
            data: {
              buildOutput: [],
              consoleErrors: [],
              pageErrors: [],
              overlay: false,
              placeholder: false,
              rootChildren: 2,
              textLength: 40,
            },
          })),
          watch: vi.fn(async () => ({ ok: true })),
          inspect,
          locate: (r: string, el: unknown) => context.locate(r, el),
          onConsole: () => () => {},
        },
        context: {
          candidates: (r: string) => context.candidates(r),
          read: (r: string, p: string[]) => context.read(r, p),
        },
        secrets: {
          list: (r: string) => secrets.list(r),
          set: (r: string, k: string, v: string) => secrets.set(r, k, v),
          remove: (r: string, k: string) => secrets.remove(r, k),
          redact: redactSpy,
        },
        devServer: {
          start: vi.fn(async (req: { url: string }) => ({
            ok: true,
            data: { pid: 4242, url: req.url, command: 'x' },
          })),
          stop: vi.fn(async () => ({ ok: true, data: { pid: 4242, output: '' } })),
          status: vi.fn(async () => ({ ok: true, data: { instances: [] } })),
          logs: vi.fn(async () => ({
            ok: true,
            data: {
              lines: [
                'VITE v5.4 ready in 300 ms',
                '[vite] Internal server error: Failed to resolve import "./Nope"',
              ],
            },
          })),
          onLog: () => () => {},
        },
        files: {
          list: async (r: string) => ({ ok: true, data: listTree(r) }),
          read: async (r: string, p: string) =>
            existsSync(path.join(r, p))
              ? { ok: true, data: readFileSync(path.join(r, p), 'utf8') }
              : { ok: false, error: 'ENOENT' },
          write: async (r: string, p: string, c: string) => {
            writeFileSync(path.join(r, p), c);
            return { ok: true, data: { path: p } };
          },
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
        scaffold: {
          list: async () => ({ ok: true, data: [] }),
          generate: async () => ({ ok: false, error: 'n/a' }),
        },
        versions: {
          snapshot: (r: string, l: string) => versions.snapshot(r, l),
          list: (r: string) => versions.list(r),
          restore: (r: string, id: string) => versions.restore(r, id),
          revertPaths: (r: string, id: string, p: string[]) => versions.revertPaths(r, id, p),
          changedSince: (r: string, id: string) => versions.changedSince(r, id),
        },
        locks: {
          get: (r: string) => versions.getLocks(r),
          set: (r: string, p: string[]) => versions.setLocks(r, p),
        },
      },
    };
    const now = Date.now();
    useAppStore.setState({
      activeSessionId: 's1',
      appConfig: { model: 'modele-texte' },
      sessions: [
        {
          id: 's1',
          title: 'demo',
          status: 'idle',
          cwd: root,
          model: 'modele-texte',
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
    ipc.continueSession.mockReset();
    ipc.continueSession.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    rmSync(base, { recursive: true, force: true });
  });

  afterAll(async () => {
    await i18n.changeLanguage('en');
  });

  const switchTo = async (lang: string) => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  };

  async function refuseASend(): Promise<void> {
    render(
      <Suspense fallback={<div>chargement</div>}>
        <StudioView />
      </Suspense>
    );
    const composer = (await screen.findByLabelText(
      i18n.t('studioChat.composerLabel'),
      {},
      { timeout: 5000 }
    )) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'Change le titre' } });
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' });
    });
    await screen.findByTestId('studio-chat-notice', {}, { timeout: 5000 });
  }

  it.each([
    ['fr', 'en', ENGLISH_IN_FR, FRENCH_IN_EN],
    ['en', 'fr', FRENCH_IN_EN, ENGLISH_IN_FR],
  ] as const)(
    'l’envoi refusé en %s passe en %s sans nouvel appel du masquage ni envoi au modèle',
    async (from, to, _generatedBefore, _generatedAfter) => {
      await switchTo(from);
      await refuseASend();
      const before = screen.getByTestId('studio-chat-notice').textContent;
      expect(before).toBeTruthy();
      expect(redactSpy).toHaveBeenCalledTimes(1);
      (from === 'fr' ? expectFrenchWith : expectEnglishWith)(
        readable(screen.getByTestId('studio-chat-notice'), ['studio-chat-notice-technical']),
        from === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN
      );

      await switchTo(to);
      const after = screen.getByTestId('studio-chat-notice').textContent;
      expect(after).not.toBe(before);
      (to === 'fr' ? expectFrenchWith : expectEnglishWith)(
        readable(screen.getByTestId('studio-chat'), ['studio-chat-notice-technical']),
        to === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN
      );
      expect(redactSpy).toHaveBeenCalledTimes(1); // aucun nouvel appel à la bascule
      expect(ipc.continueSession).not.toHaveBeenCalled(); // rien n'est parti vers le modèle
    }
  );

  const TECHNICAL = 'studio-chat-notice-technical';
  const SERVICE_DIAGNOSTIC = 'project is outside trusted workspaces (failed)';

  it.each([
    ['fr', 'en'],
    ['en', 'fr'],
  ] as const)(
    'reprise 5 — le diagnostic du refus de masquage reste consultable (vu en %s, relu en %s) et ne part jamais au modèle',
    async (from, to) => {
      await switchTo(from);
      await refuseASend();
      const details = screen.getByTestId(TECHNICAL) as HTMLDetailsElement;
      expect(details.tagName).toBe('DETAILS');
      expect(details.open).toBe(false);
      // Le message du service, tel quel (non traduit), avec son code.
      expect(details.textContent).toContain(SERVICE_DIAGNOSTIC);
      // Hors du bloc technique, une seule langue.
      const body = (_lang: string) =>
        readable(screen.getByTestId('studio-chat-notice'), [TECHNICAL]);
      (from === 'fr' ? expectFrenchWith : expectEnglishWith)(
        body(from),
        from === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN
      );
      expect(body(from).join(' ')).not.toContain('trusted workspaces');

      await switchTo(to);
      expect((screen.getByTestId(TECHNICAL) as HTMLDetailsElement).textContent).toContain(
        SERVICE_DIAGNOSTIC
      );
      (to === 'fr' ? expectFrenchWith : expectEnglishWith)(
        body(to),
        to === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN
      );
      // Jamais envoyé au modèle : l'envoi est annulé avant tout appel, et aucun appel ne contient le diagnostic.
      expect(ipc.continueSession).not.toHaveBeenCalled();
      expect(ipc.startSession).not.toHaveBeenCalled();
      expect(
        JSON.stringify([ipc.continueSession.mock.calls, ipc.startSession.mock.calls])
      ).not.toContain('trusted workspaces');
    }
  );

  it('reprise 5 — le diagnostic est effacé avec l’annulation quand l’envoi suivant réussit', async () => {
    await switchTo('en');
    await refuseASend();
    expect(screen.getByTestId(TECHNICAL)).toBeTruthy();
    redactSpy.mockImplementation(async (_r: string, text: string) => ({ ok: true, data: text }));
    const composer = screen.getByLabelText(
      i18n.t('studioChat.composerLabel')
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'Change le titre' } });
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' });
    });
    await waitFor(() => expect(screen.queryByTestId(TECHNICAL)).toBeNull(), { timeout: 5000 });
    // L'envoi part bel et bien (version de départ prise d'abord) : on l'attend, pour qu'il ne déborde pas sur le test suivant.
    await waitFor(() => expect(ipc.continueSession).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  }, 20_000);

  it('le message disparaît quand l’envoi suivant réussit (le cas est effacé, pas seulement la phrase)', async () => {
    await switchTo('en');
    await refuseASend();
    // Le masquage devient possible : un nouvel envoi réussit et efface l'annulation.
    redactSpy.mockImplementation(async (_r: string, text: string) => ({ ok: true, data: text }));
    const composer = screen.getByLabelText(
      i18n.t('studioChat.composerLabel')
    ) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'Change le titre' } });
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' });
    });
    await waitFor(() => expect(screen.queryByTestId('studio-chat-notice')).toBeNull(), {
      timeout: 5000,
    });
    // La version de départ est prise (vrai git) avant l'envoi : on attend l'appel, sans délai fixe.
    await waitFor(() => expect(ipc.continueSession).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  }, 20_000);

  it('NewShell ne stocke plus aucune phrase traduite dans l’état de l’annulation (envoi et génération)', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/components/NewShell.tsx'),
      'utf8'
    );
    expect(source).not.toMatch(/setSendNote\(\s*t\(/);
    expect(source).toMatch(/setSendNote\(\{ kind: 'send'/);
    expect(source).toMatch(/setSendNote\(\{ kind: 'generation'/);
  });
});
