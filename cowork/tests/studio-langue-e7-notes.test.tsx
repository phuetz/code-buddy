/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 5) — les notes de la barre d'état des tours d'App Studio, dans le vrai `StudioView`
 * (vrais fichiers, vrai git, vrai `StudioVersionsService` ; l'agent et la sonde d'aperçu sont simulés) :
 *
 *  1. correction automatique (`Fixing… (attempt n/3)`) ;
 *  2. fichier verrouillé remis en l'état ;
 *  3. mode discussion : écritures annulées.
 *
 * Les modèles purs produisent un CAS et ses paramètres ; la phrase est écrite au rendu. Chaque cas est
 * testé dans les deux sens de bascule (fr → en, en → fr) : la note change de langue sans nouveau tour.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { execFileSync } from 'child_process';
import {
  existsSync,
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

const ENGLISH_IN_FR = [
  'Fixing',
  'attempt',
  'Locked file',
  'restored',
  'Discussion mode',
  'reverted',
];
const FRENCH_IN_EN = [
  'Correction en cours',
  'tentative',
  'verrouillé',
  'remis en l’état',
  'Mode discussion',
  'annulée',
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

describe.skipIf(!hasGit())(
  'E7 reprise 5 — les notes de la barre d’état suivent la langue active',
  () => {
    let root: string;
    let probe: ReturnType<typeof vi.fn>;
    let releaseFix: () => void;
    const versions = new StudioVersionsService();
    // Tout ce qui touche le dossier du test (pont de fichiers, versions, verrous, tours simulés) est suivi :
    // la fin de tour de `NewShell` continue après le démontage (remise en état, version, relecture de
    // l'arbre). Le dossier n'est supprimé qu'une fois ces appels terminés — sinon une lecture tardive lève
    // ENOENT en rejet non traité (constaté par la revue de reprise 5).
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
    /** Attend qu'aucun appel suivi ne soit en vol, deux macrotâches de suite (pas de délai fixe). */
    const drain = async () => {
      for (let quiet = 0; quiet < 2; ) {
        if (pending.size > 0) {
          quiet = 0;
          await Promise.allSettled([...pending]);
        } else quiet += 1;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };

    beforeAll(() => {
      Element.prototype.scrollIntoView = () => {};
    });

    beforeEach(async () => {
      await act(async () => {
        await i18n.changeLanguage('en');
      });
      root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e7-notes-')));
      writeFileSync(
        path.join(root, 'index.html'),
        '<h1>Bonjour</h1><script src="app.js"></script>\n'
      );
      writeFileSync(path.join(root, 'app.js'), 'console.log(1);\n');
      probe = vi.fn(async () => ({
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
      }));
      (window as unknown as { electronAPI: unknown }).electronAPI = {
        platform: 'linux',
        // Depuis E4, le mode Construire/Discuter d'une session est persisté par ce pont.
        session: { updateSettings: vi.fn(async () => true) },
        studio: {
          preview: { probe },
          devServer: {
            start: vi.fn(async (req: { url: string }) => ({
              ok: true,
              data: { pid: 4242, url: req.url, command: 'x' },
            })),
            stop: vi.fn(async () => ({ ok: true, data: { pid: 4242, output: '' } })),
            status: vi.fn(async () => ({ ok: true, data: { instances: [] } })),
            logs: vi.fn(async () => ({ ok: true, data: { lines: [] } })),
            onLog: () => () => {},
          },
          files: {
            list: tracked(async (r: string) => ({ ok: true, data: listTree(r) })),
            read: tracked(async (r: string, p: string) =>
              existsSync(path.join(r, p))
                ? { ok: true, data: readFileSync(path.join(r, p), 'utf8') }
                : { ok: false, error: 'ENOENT' }),
            write: tracked(async (r: string, p: string, c: string) => {
              writeFileSync(path.join(r, p), c);
              return { ok: true, data: { path: p } };
            }),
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
      const now = Date.now();
      useAppStore.setState({
        activeSessionId: 's1',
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
      // Tour d'agent simulé : actif, écritures réelles sur disque, puis fin du tour. Le 2e tour (la correction
      // automatique) reste actif jusqu'à `releaseFix()` : la note « Correction en cours » est alors lisible.
      ipc.continueSession.mockReset();
      let turnCount = 0;
      const holdFix = new Promise<void>((resolve) => {
        releaseFix = resolve;
      });
      ipc.continueSession.mockImplementation(() => {
        const turn = (async () => {
          turnCount += 1;
          const setTurn = (on: boolean) =>
            useAppStore.setState(
              (st: { sessionStates: Record<string, object> }) =>
                ({
                  sessionStates: {
                    ...st.sessionStates,
                    s1: {
                      ...st.sessionStates.s1,
                      activeTurn: on ? { stepId: 't', userMessageId: 'u' } : null,
                    },
                  },
                }) as never
            );
          act(() => setTurn(true));
          await new Promise((r) => setTimeout(r, 30));
          writeFileSync(path.join(root, 'index.html'), '<h1>MODIFIÉ PAR L’AGENT</h1>\n');
          writeFileSync(path.join(root, 'app.js'), `console.log(${turnCount + 1});\n`);
          if (turnCount >= 2) await holdFix;
          await new Promise((r) => setTimeout(r, 30));
          act(() => setTurn(false));
        })();
        return track(turn);
      });
    });

    afterEach(async () => {
      cleanup();
      // Aucun tour simulé ni appel au pont ne survit au test : un tour en retard écrirait dans le dossier
      // du test suivant, une lecture tardive lirait un dossier supprimé.
      releaseFix?.();
      await drain();
      rmSync(root, { recursive: true, force: true });
    });

    afterAll(async () => {
      await i18n.changeLanguage('en');
    });

    const switchTo = async (lang: string) => {
      await act(async () => {
        await i18n.changeLanguage(lang);
      });
    };
    const note = () => screen.getByTestId('build-note');
    const composer = () =>
      screen.getByLabelText(i18n.t('studioChat.composerLabel')) as HTMLTextAreaElement;
    const send = async (text: string) => {
      fireEvent.change(composer(), { target: { value: text } });
      await act(async () => {
        fireEvent.keyDown(composer(), { key: 'Enter' });
      });
    };
    const mount = async () => {
      render(
        <Suspense fallback={<div>chargement</div>}>
          <StudioView />
        </Suspense>
      );
      await screen.findByLabelText(i18n.t('studioChat.composerLabel'), {}, { timeout: 5000 });
    };
    const inBothDirections = [
      ['fr', 'en'],
      ['en', 'fr'],
    ] as const;
    const check = (lang: string) =>
      (lang === 'fr' ? expectFrenchWith : expectEnglishWith)(
        readable(note()),
        lang === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN
      );

    it.each(inBothDirections)(
      '1. correction automatique : « tentative 1/3 » vue en %s, relue en %s',
      async (from, to) => {
        // La sonde d'aperçu signale une erreur de page : la boucle de correction automatique démarre.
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
        await switchTo(from);
        await mount();
        await send('Change le titre');
        await waitFor(() => expect(ipc.continueSession).toHaveBeenCalledTimes(2), {
          timeout: 10_000,
        });
        await waitFor(() => expect(note().textContent).toMatch(/1\/3/), { timeout: 5000 });
        const before = note().textContent;
        check(from);
        await switchTo(to);
        expect(note().textContent).not.toBe(before);
        expect(note().textContent).toMatch(/1\/3/);
        check(to);
        expect(ipc.continueSession).toHaveBeenCalledTimes(2); // la bascule ne relance aucune correction
      },
      30_000
    );

    it.each(inBothDirections)(
      '2. fichier verrouillé remis en l’état : vu en %s, relu en %s',
      async (from, to) => {
        await switchTo(from);
        await mount();
        fireEvent.click(
          await screen.findByTestId('studio-lock-toggle-index.html', {}, { timeout: 5000 })
        );
        await waitFor(() =>
          expect(existsSync(path.join(root, '.codebuddy', 'studio-locks.json'))).toBe(true)
        );
        ipc.continueSession.mockImplementationOnce(() => track((async () => {
          const setTurn = (on: boolean) =>
            useAppStore.setState(
              (st: { sessionStates: Record<string, object> }) =>
                ({
                  sessionStates: {
                    ...st.sessionStates,
                    s1: {
                      ...st.sessionStates.s1,
                      activeTurn: on ? { stepId: 't', userMessageId: 'u' } : null,
                    },
                  },
                }) as never
            );
          act(() => setTurn(true));
          await new Promise((r) => setTimeout(r, 30));
          writeFileSync(path.join(root, 'index.html'), '<h1>MODIFIÉ PAR L’AGENT</h1>\n');
          await new Promise((r) => setTimeout(r, 30));
          act(() => setTurn(false));
        })()));
        await send('Change le titre');
        await waitFor(() => expect(note().textContent).toContain('index.html'), {
          timeout: 10_000,
        });
        const before = note().textContent;
        check(from);
        await switchTo(to);
        expect(note().textContent).not.toBe(before);
        expect(note().textContent).toContain('index.html');
        check(to);
        expect(readFileSync(path.join(root, 'index.html'), 'utf8')).toBe(
          '<h1>Bonjour</h1><script src="app.js"></script>\n'
        );
        expect(ipc.continueSession).toHaveBeenCalledTimes(1);
      },
      30_000
    );

    it.each(inBothDirections)(
      '3. mode discussion, écritures annulées : vu en %s, relu en %s',
      async (from, to) => {
        await switchTo(from);
        await mount();
        fireEvent.click(screen.getByTestId('studio-mode-discuss'));
        await waitFor(() =>
          expect(screen.getByTestId('studio-mode-discuss').getAttribute('aria-pressed')).toBe(
            'true'
          )
        );
        await send('Et un mode sombre ?');
        await waitFor(() => expect(note().textContent).toMatch(/2/), { timeout: 10_000 });
        const before = note().textContent;
        check(from);
        await switchTo(to);
        expect(note().textContent).not.toBe(before);
        expect(note().textContent).toMatch(/2/);
        expect(note().textContent).toContain('app.js');
        check(to);
        expect(ipc.continueSession).toHaveBeenCalledTimes(1);
      },
      30_000
    );
  }
);
