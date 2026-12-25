/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 7) — les consignes FABRIQUÉES par App Studio suivent la langue de l'interface.
 *
 * La revue de reprise 6 a reproduit : interface anglaise, bouton Verify → la consigne française
 * « Vérifie l'application web sur … » s'affiche telle quelle dans le corps du chat. La classe entière
 * est couverte ici, action par action, en ANGLAIS :
 *   Verify · envoi en mode construction · envoi en mode discussion · « Implement this plan » ·
 *   suite automatique du plan · corrections automatiques 1 à 3 puis « Fix » à la demande ·
 *   correction depuis la console du navigateur et du serveur · génération depuis l'écran vide ·
 *   textes enregistrés par les versions précédentes (consignes françaises).
 *
 * Pour chaque action, deux contrôles :
 *   (a) le texte réellement remis au transport (`session.continue` / `session.start`) ne contient
 *       aucune consigne française (marques et mots-outils ; le contenu saisi et les fichiers du test
 *       sont en anglais) et commence par l'en-tête neutre de l'action ;
 *   (b) le corps du chat, hors du bloc replié des consignes envoyées, est entièrement anglais ; le
 *       libellé de l'action est écrit au rendu. Bascule en français : libellé recalculé, consigne
 *       envoyée intacte dans les détails, aucun nouvel envoi.
 *
 * Banc : le vrai StudioView, le VRAI `useIPC` (non simulé) et le vrai store ; seul le pont Electron
 * (`window.electronAPI`) est remplacé et enregistre ce qu'il reçoit. Vrais fichiers, vrai git.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { Suspense } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Le pont Electron est posé AVANT l'import de useIPC : le hook décide au chargement s'il parle à Electron.
const bridge = vi.hoisted(() => {
  const events: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  const api: Record<string, unknown> = {
    platform: 'linux',
    on: () => () => {},
    send: (event: { type: string; payload?: Record<string, unknown> }) => {
      events.push(event);
    },
    invoke: async (event: { type: string; payload?: Record<string, unknown> }) => {
      events.push(event);
      return (api.__invoke as ((e: unknown) => unknown) | undefined)?.(event) ?? null;
    },
    config: { get: async () => ({}), isConfigured: async () => true },
    getSystemTheme: async () => ({ shouldUseDarkColors: false }),
  };
  (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = api;
  return { api, events };
});

vi.mock('../src/renderer/components/studio/CodeEditorPane', () => ({
  CodeEditorPane: ({ path: p }: { path: string }) => <div data-testid="editor">{p}</div>,
}));
vi.mock('../src/renderer/components/studio/TerminalPane', () => ({
  TerminalPane: () => <div data-testid="terminal" />,
}));

import { StudioVersionsService } from '../src/main/studio/studio-versions-service';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { StudioView } from '../src/renderer/components/NewShell';
import { buildAiGenerationPrompt } from '../src/renderer/components/studio/studio-ai-generation';
import { FRENCH_FUNCTION_WORDS, FRENCH_MARKS, expectEnglish, expectFrench, readable } from './helpers/one-language';

/** Débuts des consignes françaises que l'application fabriquait (la revue en a vu une dans le corps). */
const FRENCH_FABRICATED = [
  'Vérifie',
  'Implémente',
  'Continue la construction',
  'Corrige',
  'Génère',
  'réponds',
  'Demande',
  'modification ciblée',
  'mode discussion',
  'aperçu',
  'erreur',
];
const ENGLISH_LABELS = ['Verify the app', 'Keep building', 'Implement the', 'Automatic fix', 'Fix the', 'Generate the app', 'Instructions sent'];
const DETAILS = ['studio-chat-action-details'];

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
      return isDir ? { name, path: p, type: 'directory', children: listTree(root, p) } : { name, path: p, type: 'file' };
    });
}

const switchTo = async (lang: string) => {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
};

/** Textes remis au transport, dans l'ordre. */
const sentTexts = (type = 'session.continue'): string[] =>
  bridge.events
    .filter((e) => e.type === type)
    .map((e) => {
      const content = (e.payload?.content ?? []) as Array<{ type: string; text?: string }>;
      return content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    });

/** (a) Aucune consigne française dans le texte envoyé ; en-tête neutre de l'action. */
const expectEnglishPrompt = (text: string, header: string) => {
  // La langue d'abord (c'est le défaut constaté), l'identité ensuite.
  expect(FRENCH_FABRICATED.filter((needle) => text.includes(needle))).toEqual([]);
  expect(FRENCH_MARKS.test(text) ? text.match(FRENCH_MARKS)?.[0] : null).toBeNull();
  expect(FRENCH_FUNCTION_WORDS.test(text) ? text.match(FRENCH_FUNCTION_WORDS)?.[0] : null).toBeNull();
  expect(text.startsWith(`${header}\n`)).toBe(true);
};

/** (b) Le corps du chat (hors consignes repliées) dans une seule langue. */
const chat = () => screen.getByTestId('studio-chat');
/** Textes saisis par l'utilisateur (ou rendus par le modèle) dans ce banc : du contenu, pas de l'interface. */
const USER_CONTENT = ['Make the title blue', 'What about a dark mode?', '1. ThemeToggle.tsx', 'A notes app', 'Add a list', 'Add a button'];
const expectChatIn = (lang: 'en' | 'fr') => {
  const strings = readable(chat(), DETAILS).filter((s) => !USER_CONTENT.some((content) => s.includes(content)));
  if (lang === 'en') expectEnglish(strings, FRENCH_FABRICATED);
  else expectFrench(strings, ENGLISH_LABELS);
};

/** Libellés d'action affichés, et leur bloc de consigne envoyée (replié, intact). */
const actionLabels = () => screen.queryAllByTestId('studio-chat-action-label').map((n) => n.textContent ?? '');
const expectSentDetails = (sent: string) => {
  const blocks = screen.getAllByTestId('studio-chat-action-details') as HTMLDetailsElement[];
  const match = blocks.find((d) => (d.querySelector('pre')?.textContent ?? '') === sent);
  expect(match, 'la consigne envoyée est consultable telle quelle').toBeTruthy();
  expect(match!.open).toBe(false);
};

const setTurn = (sessionId: string, on: boolean) =>
  act(() => {
    useAppStore.setState(
      (st) =>
        ({
          sessionStates: {
            ...st.sessionStates,
            [sessionId]: {
              ...st.sessionStates[sessionId],
              activeTurn: on ? { stepId: 't', userMessageId: 'u' } : null,
              pendingTurns: [],
            },
          },
        }) as never,
    );
  });

const emptyState = () => ({
  messages: [] as unknown[],
  partialMessage: '',
  partialThinking: '',
  pendingTurns: [],
  queuedIntents: [],
  activeTurn: null,
  executionClock: { startAt: null, endAt: null },
  traceSteps: [],
  contextWindow: 0,
});

const userMessage = (id: string, text: string) => ({ id, sessionId: 's1', role: 'user', content: [{ type: 'text', text }], timestamp: 1 });
const assistantMessage = (id: string, text: string) => ({ id, sessionId: 's1', role: 'assistant', content: [{ type: 'text', text }], timestamp: 2 });

describe.skipIf(!hasGit())('E7 reprise 7 — chaque consigne fabriquée suit la langue de l’interface', () => {
  let base: string;
  let root: string;
  let probe: ReturnType<typeof vi.fn>;
  let consoleListener: ((entry: unknown) => void) | null;
  const versions = new StudioVersionsService();
  const pending = new Set<Promise<unknown>>();
  const tracked =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      const promise = fn(...args);
      pending.add(promise);
      void promise.then(
        () => pending.delete(promise),
        () => pending.delete(promise),
      );
      return promise;
    };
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
    await switchTo('en');
    bridge.events.length = 0;
    base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e7-r7-')));
    root = path.join(base, 'app');
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'index.html'), '<h1>Hello</h1><script src="app.js"></script>\n');
    writeFileSync(path.join(root, 'app.js'), 'console.log(1);\n');
    consoleListener = null;
    probe = vi.fn(async () => ({
      ok: true,
      data: { buildOutput: [], consoleErrors: [], pageErrors: [], overlay: false, placeholder: false, rootChildren: 2, textLength: 40 },
    }));
    bridge.api.__invoke = undefined;
    Object.assign(bridge.api, {
      session: { updateSettings: vi.fn(async () => true) },
      studio: {
        preview: {
          probe,
          watch: vi.fn(async () => ({ ok: true })),
          inspect: vi.fn(async () => ({ ok: true })),
          onConsole: (listener: (entry: unknown) => void) => {
            consoleListener = listener;
            return () => {
              consoleListener = null;
            };
          },
        },
        devServer: {
          start: vi.fn(async (req: { url: string }) => ({ ok: true, data: { pid: 4242, url: req.url, command: 'x' } })),
          stop: vi.fn(async () => ({ ok: true, data: { pid: 4242, output: '' } })),
          status: vi.fn(async () => ({ ok: true, data: { instances: [] } })),
          logs: vi.fn(async () => ({ ok: true, data: { lines: ['VITE v5.4 ready in 300 ms', '[vite] Internal server error: Failed to resolve import "./Nope"'] } })),
          onLog: () => () => {},
        },
        files: {
          list: tracked(async (r: string) => ({ ok: true, data: listTree(r) })),
          read: tracked(async (r: string, p: string) =>
            existsSync(path.join(r, p)) ? { ok: true, data: { path: p, content: readFileSync(path.join(r, p), 'utf8') } } : { ok: false, error: 'ENOENT' },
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
          runToEnd: async () => ({ ok: true, data: { id: 'x', code: 0 } }),
          kill: async () => ({ ok: true, data: undefined }),
          onOutput: () => () => {},
        },
        scaffold: { list: async () => ({ ok: true, data: [] }), generate: async () => ({ ok: false, error: 'n/a' }) },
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
    });
  });

  afterEach(async () => {
    cleanup();
    await drain();
    rmSync(base, { recursive: true, force: true });
  });

  afterAll(async () => {
    await i18n.changeLanguage('en');
  });

  const withSession = (messages: unknown[] = []) => {
    const now = Date.now();
    useAppStore.setState({
      activeSessionId: 's1',
      workingDir: base,
      sessions: [{ id: 's1', title: 'demo', status: 'idle', cwd: root, mountedPaths: [], allowedTools: [], memoryEnabled: true, createdAt: now, updatedAt: now }],
      sessionStates: { s1: { ...emptyState(), messages } },
    } as never);
  };

  const mount = async () => {
    render(
      <Suspense fallback={<div>loading</div>}>
        <StudioView />
      </Suspense>,
    );
    await screen.findByTestId('studio-chat', {}, { timeout: 5000 });
  };

  const send = async (text: string) => {
    const box = screen.getByLabelText(i18n.t('studioChat.composerLabel')) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: text } });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
  };

  /** Mode « Act » du compositeur (il persiste d'une session à l'autre) : envoi en construction, sans consigne de mode. */
  const actMode = async () => {
    fireEvent.click(screen.getByTestId('studio-mode-build'));
    await waitFor(() => expect(screen.getByTestId('studio-mode-build').getAttribute('aria-pressed')).toBe('true'));
  };

  const waitSent = async (count: number) => {
    await waitFor(() => expect(sentTexts().length).toBe(count), { timeout: 10_000 });
    return sentTexts()[count - 1]!;
  };

  /** Libellé d'action recalculé à la bascule, consigne intacte, aucun nouvel envoi. */
  const switchAndCheck = async (labelKey: string, sent: string, params?: Record<string, unknown>) => {
    const before = sentTexts().length;
    await switchTo('fr');
    expect(actionLabels()).toContain(i18n.t(labelKey, params));
    expectChatIn('fr');
    expectSentDetails(sent);
    expect(sentTexts().length).toBe(before);
    await switchTo('en');
    expect(actionLabels()).toContain(i18n.t(labelKey, params));
  };

  it('Verify : libellé anglais dans le corps, consigne anglaise envoyée, repliée', async () => {
    withSession();
    await mount();
    fireEvent.click(await screen.findByText('Preview', {}, { timeout: 5000 }));
    await screen.findByTestId('studio-preview-frame', {}, { timeout: 5000 });
    expectChatIn('en');
    fireEvent.click(screen.getByRole('button', { name: 'Verify the app with web_test' }));
    const sent = await waitSent(1);
    // Le message ajouté au store par le vrai useIPC apparaît dans le chat (quelle qu'en soit la forme).
    await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(1));
    expectChatIn('en');
    expectEnglishPrompt(sent, '[App Studio · verifyWebTest]');
    expect(actionLabels()).toEqual([i18n.t('studioChat.action.verifyWebTest')]);
    expect(sent).toContain('web_test');
    expectSentDetails(sent);
    await switchAndCheck('studioChat.action.verifyWebTest', sent);
  }, 30_000);

  it('envoi en construction, en discussion, puis « Implement this plan »', async () => {
    withSession();
    await mount();
    await actMode();
    await send('Make the title blue');
    const build = await waitSent(1);
    await waitFor(() => expect(chat().textContent).toContain('Make the title blue'));
    expectChatIn('en');
    expectEnglishPrompt(build, '[App Studio · build]');
    expect(build.endsWith('[App Studio · request]\nMake the title blue')).toBe(true);
    expect(chat().textContent).toContain('Make the title blue');
    setTurn('s1', false);

    fireEvent.click(screen.getByTestId('studio-mode-discuss'));
    await waitFor(() => expect(screen.getByTestId('studio-mode-discuss').getAttribute('aria-pressed')).toBe('true'));
    await send('What about a dark mode?');
    const discuss = await waitSent(2);
    await waitFor(() => expect(chat().textContent).toContain('What about a dark mode?'));
    expectChatIn('en');
    expectEnglishPrompt(discuss, '[App Studio · discuss]');
    expect(discuss).toContain('reply in English');
    // La consigne du mode du compositeur est dans l'enveloppe (anglais), jamais dans la bulle.
    expect(discuss).toContain(i18n.t('composer.discussPrompt', { lng: 'en' }));
    expect(chat().textContent).not.toContain(i18n.t('composer.discussPrompt', { lng: 'en' }));
    expect(chat().textContent).toContain('💬 What about a dark mode?');
    setTurn('s1', false);

    // Réponse de l'agent (le plan proposé) : le bouton « Implement this plan » apparaît.
    // Contenu du modèle neutre (ce test ne juge pas la langue des réponses du modèle).
    act(() => useAppStore.getState().addMessage('s1', assistantMessage('a1', '1. ThemeToggle.tsx') as never));
    fireEvent.click(await screen.findByTestId('studio-implement-plan', {}, { timeout: 5000 }));
    const implement = await waitSent(3);
    await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(3));
    expectChatIn('en');
    expect(actionLabels()).toContain(i18n.t('studioChat.action.implementPlan'));
    expectEnglishPrompt(implement, '[App Studio · implementPlan]');
    expect(implement).toContain('Now implement the plan you just proposed');
    expectSentDetails(implement);
    await switchAndCheck('studioChat.action.implementPlan', implement);
  }, 40_000);

  it('suite automatique du plan d’une session générée en anglais', async () => {
    const generation = buildAiGenerationPrompt(
      { template: 'react-ts', prompt: 'A notes app', targetDir: root, vars: {}, stack: 'static' } as never,
      { lang: 'en' },
    );
    const plan =
      '```plan\n{"title":"Notes","stack":"HTML/CSS/JS","steps":[{"id":"scaffold","title":"Create the structure"},' +
      '{"id":"list","title":"Notes list","match":["zzz-not-yet"]}]}\n```\n…';
    withSession([userMessage('u1', generation), assistantMessage('a1', plan)]);
    await mount();
    const sent = await waitSent(1);
    await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(2));
    expectChatIn('en');
    expect(actionLabels()).toEqual([i18n.t('studioChat.action.generation'), i18n.t('studioChat.action.planContinue')]);
    expect(chat().textContent).toContain('A notes app');
    expectEnglishPrompt(sent, '[App Studio · planContinue]');
    expectEnglishPrompt(generation, '[App Studio · generation]');
    expectSentDetails(sent);
    expectSentDetails(generation);
    await switchAndCheck('studioChat.action.planContinue', sent);
  }, 30_000);

  it('corrections automatiques 1 à 3, puis « Fix » à la demande', async () => {
    probe.mockImplementation(async () => ({
      ok: true,
      data: { buildOutput: [], consoleErrors: [], pageErrors: ['ReferenceError: x is not defined'], overlay: false, placeholder: false, rootChildren: 2, textLength: 40 },
    }));
    withSession();
    await mount();
    // Projet statique : l'aperçu démarre seul ; la boucle de correction sonde après le premier tour.
    const devServer = (bridge.api.studio as { devServer: { start: ReturnType<typeof vi.fn> } }).devServer;
    await waitFor(() => expect(devServer.start).toHaveBeenCalled(), { timeout: 5000 });
    await actMode();
    await send('Add a list');
    await waitSent(1);
    setTurn('s1', false);
    for (const attempt of [1, 2, 3]) {
      const fix = await waitSent(attempt + 1);
      await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(attempt + 1));
      expectChatIn('en');
      expectEnglishPrompt(fix, `[App Studio · autoFix ${attempt}]`);
      expect(fix).toContain('ReferenceError: x is not defined');
      setTurn('s1', false);
    }
    fireEvent.click(await screen.findByTestId('build-fix', {}, { timeout: 15_000 }));
    const requested = await waitSent(5);
    expectEnglishPrompt(requested, '[App Studio · fixRequested]');
    await waitFor(() => expect(actionLabels()).toContain(i18n.t('studioChat.action.fixRequested')));
    expect(actionLabels()).toEqual(
      expect.arrayContaining([1, 2, 3].map((attempt) => i18n.t('studioChat.action.autoFix', { attempt }))),
    );
    expectChatIn('en');
    expectSentDetails(requested);
    await switchAndCheck('studioChat.action.autoFix', sentTexts()[1]!, { attempt: 1 });
  }, 60_000);

  it('correction depuis la console du navigateur puis du serveur', async () => {
    withSession();
    await mount();
    fireEvent.click(await screen.findByText('Preview', {}, { timeout: 5000 }));
    await screen.findByTestId('studio-preview-frame', {}, { timeout: 5000 });
    await waitFor(() => expect(consoleListener).not.toBeNull());
    act(() => {
      consoleListener?.({ level: 'error', message: "Uncaught TypeError: Cannot read properties of undefined (reading 'map')", source: '/app.js', line: 4, at: 1 });
    });
    fireEvent.click(screen.getByTestId('studio-bottom-console'));
    expect(await screen.findByText(/reading 'map'/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('studio-console-fix'));
    const browser = await waitSent(1);
    await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(1));
    expectChatIn('en');
    expectEnglishPrompt(browser, '[App Studio · consoleFix browser]');
    expect(browser).toContain('Fix the browser console errors attached above');
    setTurn('s1', false);

    fireEvent.click(screen.getByTestId('studio-console-tab-serveur'));
    expect(await screen.findByText(/Failed to resolve import/, {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(screen.getByTestId('studio-console-fix'));
    const server = await waitSent(2);
    expectEnglishPrompt(server, '[App Studio · consoleFix server]');
    expect(server).toContain('Fix the dev server errors attached above');
    await waitFor(() => expect(actionLabels()).toContain(i18n.t('studioChat.action.consoleFixServer')));
    expect(actionLabels()).toContain(i18n.t('studioChat.action.consoleFixBrowser'));
    expectChatIn('en');
    expectSentDetails(browser);
    expectSentDetails(server);
    await switchAndCheck('studioChat.action.consoleFixServer', server);
  }, 40_000);

  it('génération depuis l’écran vide : invite anglaise, libellé et demande dans la bulle', async () => {
    const now = Date.now();
    bridge.api.__invoke = (event: { type: string }) =>
      event.type === 'session.start'
        ? { id: 's1', title: 'A notes app', status: 'running', cwd: root, mountedPaths: [], allowedTools: [], memoryEnabled: true, createdAt: now, updatedAt: now }
        : null;
    useAppStore.setState({ activeSessionId: null, workingDir: base, sessions: [], sessionStates: {} } as never);
    render(
      <Suspense fallback={<div>loading</div>}>
        <StudioView />
      </Suspense>,
    );
    fireEvent.change(await screen.findByPlaceholderText(i18n.t('studio.composerPlaceholder'), {}, { timeout: 5000 }), {
      target: { value: 'A notes app' },
    });
    fireEvent.change(screen.getByLabelText(i18n.t('studio.composer.destinationFolder')), { target: { value: root } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(i18n.t('studio.composer.generateWithAI')) }));
    });
    await waitFor(() => expect(sentTexts('session.start').length).toBe(1), { timeout: 10_000 });
    const sent = sentTexts('session.start')[0]!;
    await screen.findByTestId('studio-chat', {}, { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(1));
    expectChatIn('en');
    expectEnglishPrompt(sent, '[App Studio · generation]');
    expect(sent.endsWith('[App Studio · request]\nA notes app')).toBe(true);
    await screen.findByTestId('studio-chat', {}, { timeout: 5000 });
    await waitFor(() => expect(actionLabels()).toContain(i18n.t('studioChat.action.generation')));
    expect(chat().textContent).toContain('A notes app');
    expectChatIn('en');
    expectSentDetails(sent);
    await switchAndCheck('studioChat.action.generation', sent);
  }, 30_000);

  it('sessions enregistrées par les versions précédentes : consignes françaises → libellés traduits', async () => {
    // Textes exacts que l'application envoyait avant cette reprise (avec une demande tapée en anglais).
    const legacy = [
      userMessage(
        'g',
        'Génère une application complète et fonctionnelle (Static web) : A notes app\n\nCOMMENCE ta réponse par un plan de développement dans un bloc ```plan (JSON strict) :\n```plan\n{}\n```',
      ),
      userMessage('b', '[App Studio — modification ciblée]\nL\'application existe déjà.\n\nDemande :\nAdd a button'),
      userMessage(
        'v',
        "Vérifie l'application web sur http://127.0.0.1:8726/ avec l'outil `web_test` : lance web_test avec cette URL, confirme qu'il n'y a aucune erreur.",
      ),
      userMessage('c', "Continue la construction : enchaine l'etape suivante du plan et ne t'arrete pas tant que toutes les etapes ne sont pas faites. Ne demande pas de confirmation."),
      userMessage('i', '[App Studio — modification ciblée]\nL\'application existe déjà.\n\nDemande :\nImplémente maintenant le plan que tu viens de proposer, étape par étape.'),
      userMessage(
        'k',
        '[App Studio — modification ciblée]\nJournaux joints.\n\nDemande :\nCorrige les erreurs du serveur de dev jointes ci-dessus (cause racine, modification ciblée).',
      ),
      userMessage('p', "L'application démarre mais son aperçu est cassé. Problèmes détectés automatiquement :\n### Page blanche"),
      userMessage('f', "The app failed to install, build, or start its dev server, so the preview can't render.\nError: boom"),
    ];
    withSession(legacy);
    await mount();
    await waitFor(() => expect(screen.getAllByRole('article', { name: i18n.t('studioChat.userMessage') }).length).toBe(8));
    expectChatIn('en');
    expect(actionLabels().length).toBe(7);
    expect(chat().textContent).toContain('Add a button');
    expect(chat().textContent).toContain('A notes app');
    expect(actionLabels()).toEqual([
      i18n.t('studioChat.action.generation'),
      i18n.t('studioChat.action.verifyWebTest'),
      i18n.t('studioChat.action.planContinue'),
      i18n.t('studioChat.action.implementPlan'),
      i18n.t('studioChat.action.consoleFixServer'),
      i18n.t('studioChat.action.autoFixLegacy'),
      i18n.t('studioChat.action.autoFixLegacy'),
    ]);
    for (const message of legacy.filter((m) => m.id !== 'b')) expectSentDetails(message.content[0]!.text);
    await switchTo('fr');
    expect(actionLabels()[1]).toBe(i18n.t('studioChat.action.verifyWebTest'));
    expect(bridge.events.filter((e) => e.type === 'session.continue')).toHaveLength(0);
  }, 30_000);
});
