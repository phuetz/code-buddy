/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7, groupe « c » — « une seule langue par écran » pour la console, le
 * contexte, les secrets, les versions et la barre d'itération d'App Studio, le journal de
 * `useAppStudio`, la barre de titre, le sélecteur de modèle, le segment de mode et la barre
 * d'état. Chaque composant est rendu en FRANÇAIS puis en ANGLAIS, dans les états atteignables
 * par ses props, et on exige :
 *  - en `fr` : aucune phrase de la liste « ce qui s'affichait en anglais avant E7 » ni mot-outil
 *    anglais ;
 *  - en `en` : aucune phrase de la liste « ce qui s'affichait en français avant E7 », aucune
 *    marque ni mot-outil français.
 * Sont lus le texte ET les attributs `title`, `aria-label`, `placeholder`, `alt`.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { StudioConsolePane } from '../src/renderer/components/studio/StudioConsolePane';
import { StudioContextPanel } from '../src/renderer/components/studio/StudioContextPanel';
import { StudioSecretsPane } from '../src/renderer/components/studio/StudioSecretsPane';
import { StudioVersionsPane } from '../src/renderer/components/studio/StudioVersionsPane';
import { ChangedFilesStrip } from '../src/renderer/components/studio-iterate/ChangedFilesStrip';
import { PreviewToolbar } from '../src/renderer/components/studio-iterate/PreviewToolbar';
import { StudioPreviewPane } from '../src/renderer/components/studio-iterate/StudioPreviewPane';
import { StudioChatPanel } from '../src/renderer/components/studio-iterate/StudioChatPanel';
import { useAppStudio } from '../src/renderer/components/studio/use-app-studio';
import { Titlebar } from '../src/renderer/components/Titlebar';
import { ModelChip } from '../src/renderer/components/composer/ModelChip';
import { ModeSegment } from '../src/renderer/components/composer/ModeSegment';
import { StatusBar } from '../src/renderer/components/shell/StatusBar';
import type { AppStudioApis } from '../src/renderer/components/studio/studio-api';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

// La barre de titre historique monte des badges qui parlent au processus principal : ils ne sont
// pas l'objet de ce test (autres groupes), on ne lit que les boutons du groupe « c ».
vi.mock('../src/renderer/components/TabBar', () => ({ TabBar: () => null }));
vi.mock('../src/renderer/components/PresenceIndicator', () => ({ PresenceIndicator: () => null }));
vi.mock('../src/renderer/components/HealthBadge', () => ({ HealthBadge: () => null }));
vi.mock('../src/renderer/components/RunnerBadge', () => ({ RunnerBadge: () => null }));
vi.mock('../src/renderer/components/settings/ClipboardSummaryLauncher', () => ({ ClipboardSummaryLauncher: () => null }));
vi.mock('../src/renderer/components/VoiceChatOverlay', () => ({ VoiceChatOverlay: () => null }));
vi.mock('../src/renderer/components/ServerDashboard', () => ({ ServerDashboard: () => null }));

const localesDir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
type Json = Record<string, unknown>;
const readLocale = (lang: string): Json => JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8')) as Json;
const lookup = (locale: Json, key: string): unknown =>
  key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Json)[part] : undefined), locale);

/** Ce qui s'affichait en ANGLAIS avant E7 (barre d'itération, aperçu, barre de titre) : interdit en `fr`. */
const ENGLISH_FORBIDDEN_IN_FR = [
  // studio-iterate
  'No files changed', 'Latest changes', 'Files changed in the last turn', 'Stopped', 'Starting', 'Active', 'Error',
  'Preview test bar', 'Stop', 'Start', 'Stop the preview', 'Start the preview', 'Open', 'Open the preview in the browser',
  'Non-local URL hidden', 'Invalid URL', 'No preview', 'Live preview', 'Starting the dev server…',
  'The dev server failed.', 'The dev server did not start.', 'Reload', 'Reload preview', 'Preview size', 'Desktop', 'Tablet',
  'Added', 'Modified', 'Deleted', 'added', 'modified', 'deleted',
  // barre de titre
  'Show documentation', 'Show keyboard shortcuts', 'Voice chat overlay', 'Start Code Buddy server', 'Stop Code Buddy server',
  // journal du hook
  'Project created', 'Saved', 'Server ready', 'Server stopped', 'Creative assets', 'No target directory for the scaffold.',
  'No project directory to start the server.',
  // et ce que les nouvelles valeurs par défaut anglaises ne doivent pas laisser fuir
  'Browser', 'Dev server', 'Attach to chat', 'Fix', 'Clear', 'included', 'excluded', 'tokens', 'Refresh', 'Secret name', 'Secret value',
  'Save', 'Versions unavailable', 'Loading…', 'Could not restore', 'restored',
];

/** Ce qui s'affichait en FRANÇAIS dans l'écran anglais avant E7 (console, contexte, secrets, versions) : interdit en `en`. */
const FRENCH_FORBIDDEN_IN_EN = [
  // console
  'Navigateur', 'Serveur de dev', 'Joindre au chat', 'Corriger', 'Effacer', 'Effacer les journaux', 'Aucun message de la console',
  'Aucun journal du serveur de dev.', 'Joindre ces journaux à la prochaine demande du chat',
  'Demander tout de suite une correction avec ces journaux',
  // contexte
  'inclus', 'jetons', 'exclu(s)', 'demande estimée', 'Actualiser', 'Actualiser la liste', 'Aucun fichier texte dans le projet.',
  'Inclus (clic : exclure)', 'Exclu (clic : neutre)', 'Neutre (clic : inclure)',
  // secrets
  'Nom du secret', 'Valeur du secret', 'valeur', 'Enregistrer', 'Aucun secret pour ce projet.', 'Secrets indisponibles.', 'enregistré',
  'redémarrez', 'Supprimer', 'journalisés',
  // versions
  'Versions indisponibles', 'restaurée', 'Restauration impossible', 'Chargement…', 'Chargement',
  // journal du hook
  'Projet créé', 'Enregistré', 'Serveur prêt', 'Serveur arrêté', 'Assets créatifs', 'Aucun dossier',
];

const expectFrench = (strings: string[]): void => expectFrenchWith(strings, ENGLISH_FORBIDDEN_IN_FR);
const expectEnglish = (strings: string[]): void => expectEnglishWith(strings, FRENCH_FORBIDDEN_IN_EN);

const LANGS: Array<['fr' | 'en', (strings: string[]) => void]> = [
  ['fr', expectFrench],
  ['en', expectEnglish],
];

type ElectronStub = Record<string, unknown>;
const setElectron = (stub: ElectronStub): void => {
  (window as unknown as { electronAPI: ElectronStub }).electronAPI = stub;
};

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  localStorage.setItem('cowork.tourSeen', '1');
  setElectron({});
  useAppStore.setState({
    activeSessionId: null,
    sessions: [],
    newShellEnabled: false,
    fleetPeers: {},
    appConfig: { provider: 'openai', model: 'o3-mini' },
    workingDir: '/tmp/projet',
  } as never);
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

// --- fixtures ---------------------------------------------------------------

const consoleEntries = [
  { level: 'error' as const, message: 'TypeError: x.map', source: 'main.tsx', line: 12, at: 1 },
  { level: 'warning' as const, message: 'deprecated: foo', source: '', line: 0, at: 2 },
  { level: 'info' as const, message: 'hot update', source: 'App.tsx', line: 0, at: 3 },
];
const serverLines = ['vite ready on :5173', 'error: boom'];

const noop = () => {};
const consoleProps = { onAttach: noop, onFix: noop, onClear: noop };

const candidates = [
  { path: 'src/App.tsx', bytes: 1200, tokens: 12_345 },
  { path: 'src/main.tsx', bytes: 800, tokens: 400 },
  { path: 'index.html', bytes: 300, tokens: 90 },
];

const okList = (data: unknown) => vi.fn(async () => ({ ok: true as const, data }));

function secretsStub(overrides: Partial<Record<'list' | 'set' | 'remove', unknown>> = {}) {
  const entries = [{ key: 'VITE_API_KEY', length: 12 }];
  return {
    studio: {
      secrets: {
        list: okList(entries),
        set: vi.fn(async () => ({ ok: true as const, data: entries })),
        remove: vi.fn(async () => ({ ok: true as const, data: [] })),
        ...overrides,
      },
    },
  };
}

const version = { id: 'abcdef1234567', label: 'v1', createdAt: Date.now(), files: ['src/App.tsx'] };

// --- console ----------------------------------------------------------------

describe.each(LANGS)('E7c — une seule langue : %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  });

  describe('console d’App Studio', () => {
    it('plein : onglet navigateur puis serveur, boutons d’action', () => {
      const onAttach = vi.fn();
      const onFix = vi.fn();
      const onClear = vi.fn();
      const view = render(<StudioConsolePane browser={consoleEntries} server={serverLines} onAttach={onAttach} onFix={onFix} onClear={onClear} />);
      const browserTab = readable(view.container);
      expectOneLanguage(browserTab);
      expect(browserTab.join(' ')).toContain('(2 ⚠)');
      fireEvent.click(screen.getByTestId('studio-console-attach'));
      expect(onAttach).toHaveBeenCalledWith('navigateur', true);
      fireEvent.click(screen.getByTestId('studio-console-fix'));
      expect(onFix).toHaveBeenCalledWith('navigateur');
      fireEvent.click(screen.getByLabelText(i18n.t('studio.consolePane.clearLabel')));
      expect(onClear).toHaveBeenCalledWith('navigateur');

      fireEvent.click(screen.getByTestId('studio-console-tab-serveur'));
      const serverTab = readable(view.container);
      expectOneLanguage(serverTab);
      expect(serverTab.join(' ')).toContain('(1 ⚠)');
    });

    it('vide : les deux onglets disent qu’il n’y a rien', () => {
      const view = render(<StudioConsolePane browser={[]} server={[]} {...consoleProps} />);
      const browserStrings = readable(view.container);
      expectOneLanguage(browserStrings);
      expect(browserStrings).toContain(i18n.t('studio.consolePane.emptyBrowser'));
      fireEvent.click(screen.getByTestId('studio-console-tab-serveur'));
      const serverStrings = readable(view.container);
      expectOneLanguage(serverStrings);
      expect(serverStrings).toContain(i18n.t('studio.consolePane.emptyServer'));
    });
  });

  describe('panneau de contexte', () => {
    it('plein : trois états, total estimé, nombres formatés dans la langue', () => {
      const onCycle = vi.fn();
      const view = render(
        <StudioContextPanel
          candidates={candidates}
          states={{ 'src/App.tsx': 'inclus', 'src/main.tsx': 'exclu' }}
          onCycle={onCycle}
          onRefresh={noop}
          totalTokens={15_000}
        />,
      );
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(screen.getByTestId('studio-context-total').textContent).toBe(i18n.t('studio.contextPanel.total', { tokens: (15_000).toLocaleString(lang) }));
      expect(strings.join(' ')).toContain((12_345).toLocaleString(lang));
      expect(screen.getAllByTestId('studio-context-file').map((b) => b.getAttribute('title'))).toEqual([
        i18n.t('studio.contextPanel.stateIncluded'),
        i18n.t('studio.contextPanel.stateExcluded'),
        i18n.t('studio.contextPanel.stateNeutral'),
      ]);
      fireEvent.click(screen.getAllByTestId('studio-context-file')[2]!);
      expect(onCycle).toHaveBeenCalledWith('index.html');
    });

    it('vide', () => {
      const view = render(<StudioContextPanel candidates={[]} states={{}} onCycle={noop} onRefresh={noop} totalTokens={0} />);
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toContain(i18n.t('studio.contextPanel.empty'));
    });
  });

  describe('secrets du projet', () => {
    it('avec une entrée, puis après un enregistrement', async () => {
      const stub = secretsStub();
      setElectron(stub);
      const view = render(<StudioSecretsPane cwd="/proj" />);
      await screen.findByTestId('studio-secret-list');
      expectOneLanguage(readable(view.container));
      fireEvent.change(screen.getByTestId('studio-secret-key'), { target: { value: 'VITE_TOKEN' } });
      fireEvent.change(screen.getByTestId('studio-secret-value'), { target: { value: 'abc' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('studio-secret-save'));
      });
      await waitFor(() => expect(stub.studio.secrets.set).toHaveBeenCalledWith('/proj', 'VITE_TOKEN', 'abc'));
      await waitFor(() => expect(view.container.textContent).toContain('VITE_TOKEN'));
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toContain(i18n.t('studio.secrets.saved', { name: 'VITE_TOKEN' }));
    });

    it('liste vide', async () => {
      setElectron(secretsStub({ list: okList([]) }));
      const view = render(<StudioSecretsPane cwd="/proj" />);
      await waitFor(() => expect(view.container.textContent).toContain(i18n.t('studio.secrets.empty')));
      expectOneLanguage(readable(view.container));
    });

    it('pont absent', () => {
      const view = render(<StudioSecretsPane cwd="/proj" />);
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toEqual([i18n.t('studio.secrets.unavailable')]);
    });

    it('l’introduction garde son `VITE_` dans un élément <code>', async () => {
      setElectron(secretsStub());
      const view = render(<StudioSecretsPane cwd="/proj" />);
      await screen.findByTestId('studio-secret-list');
      expect(view.container.querySelector('p code')?.textContent).toBe('VITE_');
    });
  });

  describe('versions du projet', () => {
    it('pont absent', () => {
      setElectron({ studio: {} });
      const view = render(<StudioVersionsPane cwd="/proj" />);
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toEqual([i18n.t('studio.versions.unavailable')]);
    });

    it('chargement', () => {
      setElectron({ studio: { versions: { list: vi.fn(() => new Promise<never>(() => {})), restore: vi.fn() } } });
      const view = render(<StudioVersionsPane cwd="/proj" />);
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toEqual([i18n.t('studio.versions.loading')]);
    });

    it('liste en erreur : la note est dans la langue active (le détail du moteur reste tel quel)', async () => {
      setElectron({ studio: { versions: { list: vi.fn(async () => ({ ok: false as const, error: 'boom' })), restore: vi.fn() } } });
      const view = render(<StudioVersionsPane cwd="/proj" />);
      const note = await screen.findByTestId('studio-versions-note');
      // Reprise 1 : la phrase est traduite, le message brut du moteur est dans « Détails techniques ».
      expect(readable(note, ['studio-versions-technical']).join(' ')).toBe(i18n.t('studio.versions.listUnavailable'));
      expect(screen.getByTestId('studio-versions-technical').textContent).toContain('boom');
      expectOneLanguage(readable(view.container, ['studio-versions-technical']));
      expect(note.textContent).toMatch(lang === 'fr' ? /indisponibles/ : /unavailable/);
    });

    it('restauration réussie puis impossible', async () => {
      const restore = vi
        .fn()
        .mockResolvedValueOnce({ ok: true as const, data: {} })
        .mockResolvedValueOnce({ ok: false as const, error: 'boom' });
      setElectron({ studio: { versions: { list: okList([version]), restore } } });
      const onRestored = vi.fn();
      const view = render(<StudioVersionsPane cwd="/proj" onRestored={onRestored} />);
      await screen.findByTestId('checkpoint-timeline');
      expectOneLanguage(readable(view.container));
      const restoreButton = () => screen.getByText(i18n.t('studio.checkpointTimeline.restore'));

      fireEvent.click(restoreButton());
      const note = await screen.findByTestId('studio-versions-note');
      await waitFor(() => expect(note.textContent).toBe(i18n.t('studio.versions.restored', { id: 'abcdef1' })));
      expect(onRestored).toHaveBeenCalledTimes(1);
      expectOneLanguage(readable(view.container));

      fireEvent.click(restoreButton());
      await waitFor(() => expect(readable(screen.getByTestId('studio-versions-note'), ['studio-versions-technical']).join(' ')).toBe(i18n.t('studio.versions.restoreFailed')));
      expect(screen.getByTestId('studio-versions-technical').textContent).toContain('boom');
      expect(onRestored).toHaveBeenCalledTimes(1);
      expectOneLanguage(readable(view.container, ['studio-versions-technical']));
    });
  });

  // --- studio-iterate -----------------------------------------------------------

  describe('barre d’itération d’App Studio', () => {
    it('fichiers modifiés : vide puis plein, un clic ouvre le fichier', () => {
      const empty = render(<ChangedFilesStrip changes={[]} />);
      expectOneLanguage(readable(empty.container));
      cleanup();
      const onOpen = vi.fn();
      const view = render(
        <ChangedFilesStrip
          changes={[
            { path: 'src/App.tsx', kind: 'added' },
            { path: 'src/main.tsx', kind: 'modified' },
            { path: 'old.css', kind: 'deleted' },
          ]}
          onOpen={onOpen}
        />,
      );
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toContain(i18n.t('studio.iterate.changesSummary', { added: 1, modified: 1, deleted: 1 }));
      fireEvent.click(screen.getByTitle('src/main.tsx'));
      expect(onOpen).toHaveBeenCalledWith('src/main.tsx');
    });

    it.each([
      ['arrêté, sans aperçu', { status: 'idle' as const, url: undefined }],
      ['démarrage', { status: 'starting' as const, url: undefined }],
      ['actif, adresse locale', { status: 'running' as const, url: 'http://127.0.0.1:5173/' }],
      ['actif, adresse non locale', { status: 'running' as const, url: 'https://example.com/' }],
      ['erreur, adresse illisible', { status: 'dead' as const, url: 'pas une adresse' }],
    ])('barre de test de l’aperçu (%s)', (_name, props) => {
      const onToggle = vi.fn();
      const onDevice = vi.fn();
      const view = render(
        <PreviewToolbar {...props} device="desktop" onToggle={onToggle} onDevice={onDevice} onReload={noop} onOpenExternal={noop} />,
      );
      // L'adresse « illisible » est un contenu de l'utilisateur, mais c'est le composant qui la juge : son verdict est traduit.
      expectOneLanguage(readable(view.container));
      fireEvent.click(screen.getByText(i18n.t('studio.preview.tablet')));
      expect(onDevice).toHaveBeenCalledWith('tablet');
      fireEvent.click(screen.getByLabelText(i18n.t(props.status === 'idle' || props.status === 'dead' ? 'studio.iterate.startLabel' : 'studio.iterate.stopLabel')));
      expect(onToggle).toHaveBeenCalledTimes(1);
    });

    function previewApis(over: Partial<AppStudioApis['devServer']> = {}): AppStudioApis {
      return {
        devServer: {
          start: vi.fn(async () => ({ ok: true as const, data: { pid: 7, origin: 'http://127.0.0.1:5173', url: 'http://127.0.0.1:5173/' } })),
          stop: vi.fn(async () => ({ ok: true as const, data: { pid: 7, output: '' } })),
          status: vi.fn(async () => ({ ok: true as const, data: { instances: [], raw: '' } })),
          logs: vi.fn(),
          ...over,
        },
        files: { read: vi.fn(async () => ({ ok: false as const, error: 'absent' })) },
      } as unknown as AppStudioApis;
    }

    it('aperçu : au repos, en démarrage, puis en échec', async () => {
      const view = render(<StudioPreviewPane apis={previewApis()} cwd="/proj" />);
      expectOneLanguage(readable(view.container));

      cleanup();
      const failing = previewApis({ start: vi.fn(async () => ({ ok: false as const, error: '' })) });
      const failedView = render(<StudioPreviewPane apis={failing} cwd="/proj" />);
      await act(async () => {
        fireEvent.click(screen.getByLabelText(i18n.t('studio.iterate.startLabel')));
      });
      await waitFor(() => expect(failedView.container.textContent).toContain(i18n.t('studio.iterate.devServerFailed')));
      const failedStrings = readable(failedView.container);
      expectOneLanguage(failedStrings);
      // Message vide du moteur → phrase de repli traduite.
      expect(failedStrings).toContain(i18n.t('studio.iterate.devServerDidNotStart'));

      cleanup();
      const pending = previewApis({ start: vi.fn(() => new Promise<never>(() => {})) });
      const startingView = render(<StudioPreviewPane apis={pending} cwd="/proj" />);
      await act(async () => {
        fireEvent.click(screen.getByLabelText(i18n.t('studio.iterate.startLabel')));
      });
      await waitFor(() => expect(startingView.container.textContent).toContain(i18n.t('studio.iterate.startingServer')));
      expectOneLanguage(readable(startingView.container));
    });

    it('chat d’itération (rendu seulement) : message, erreur du fournisseur, pièces jointes, plan à implémenter', () => {
      setElectron({
        model: { capabilities: vi.fn(async () => ({ supportsVision: false })), switch: vi.fn() },
        config: { listModels: vi.fn(async () => []) },
      });
      const view = render(
        <StudioChatPanel
          messages={[
            { id: '1', role: 'user', text: 'App.tsx' },
            { id: '2', role: 'assistant', text: 'plan A B C' },
            { id: '3', role: 'assistant', text: 'CodeBuddy API error: fetch failed', problem: { kind: 'network', raw: 'CodeBuddy API error: fetch failed' } },
          ]}
          suggestions={[]}
          mode="discuss"
          onModeChange={noop}
          onImplementPlan={noop}
          onSend={noop}
          onAttachImage={noop}
          contextPanel={<div />}
          estimateTokens={() => 1234}
          attachments={[{ id: 'a', kind: 'cible', label: 'main.tsx', onRemove: noop }]}
        />,
      );
      // Le texte d'origine de l'erreur est dans un bloc replié, volontairement non traduit.
      const strings = readable(view.container).filter((s) => !s.includes('fetch failed'));
      expectOneLanguage(strings);
    });
  });

  // --- journal du hook ------------------------------------------------------------

  describe('journal et erreurs de useAppStudio', () => {
    function studioApis(over: { code?: number } = {}): Partial<AppStudioApis> {
      return {
        devServer: {
          start: vi.fn(async () => ({ ok: true as const, data: { pid: 42, origin: 'http://127.0.0.1:5173', url: 'http://127.0.0.1:5173/' } })),
          stop: vi.fn(async () => ({ ok: true as const, data: { pid: 42, output: '' } })),
          status: vi.fn(async () => ({ ok: true as const, data: { instances: [], raw: '' } })),
          logs: vi.fn(),
        },
        files: {
          list: vi.fn(async () => ({ ok: true as const, data: [{ name: 'package.json', path: 'package.json', type: 'file' as const }] })),
          read: vi.fn(async (_root: string, file: string) =>
            file === 'package.json'
              ? { ok: true as const, data: { path: file, content: '{"dependencies":{"react":"1"},"scripts":{"dev":"vite"}}' } }
              : { ok: false as const, error: 'absent' }),
          write: vi.fn(async (_root: string, file: string) => ({ ok: true as const, data: { path: file } })),
        },
        commands: {
          run: vi.fn(),
          runToEnd: vi.fn(async () => ({ ok: true as const, data: { code: over.code ?? 1 } })),
          kill: vi.fn(),
        },
        scaffold: {
          list: vi.fn(async () => []),
          generate: vi.fn(async () => ({ ok: true as const, data: { projectDir: '/proj' } })),
        },
      } as unknown as Partial<AppStudioApis>;
    }

    it('erreurs de lancement, de squelette et d’installation dans la langue active', async () => {
      setElectron({ creativeAssets: { materialize: vi.fn(async () => ({ ok: false })) } });
      const apis = studioApis();
      const { result } = renderHook(() => useAppStudio({ apis, projectRoot: '/proj' }));
      await waitFor(() => expect(result.current.state.tree.length).toBeGreaterThan(0));

      // Dépendance déclarée absente → `npm install` rend un code de sortie non nul.
      await act(async () => {
        await result.current.actions.startDev();
      });
      // Reprise 6 : l'état retient le CAS et le code de sortie ; la phrase est écrite au rendu.
      expect(result.current.state.buildError).toEqual({ kind: 'installExit', code: 1 });

      // Squelette sans dossier cible.
      await act(async () => {
        await result.current.actions.scaffold({ template: 'react-ts', targetDir: '', vars: {} } as never);
      });
      expect(result.current.state.buildError).toEqual({ kind: 'noTarget' });

      // Squelette complet avec ressources créatives indisponibles.
      await act(async () => {
        await result.current.actions.scaffold({ template: 'react-ts', targetDir: '/proj', vars: {}, assetIds: ['a'] } as never);
      });
      const strings = result.current.state.terminalOutput.filter((s) => s !== '$ npm install');
      expectOneLanguage(strings);
      expect(strings).toContain(i18n.t('studio.iterate.log.projectCreated', { path: '/proj' }));
      expect(strings).toContain(i18n.t('studio.iterate.log.assets', { error: i18n.t('studio.iterate.log.assetsUnavailable') }));
    });

    it('démarrage, enregistrement et arrêt du serveur', async () => {
      const apis = studioApis({ code: 0 });
      const { result } = renderHook(() => useAppStudio({ apis, projectRoot: '/proj' }));
      await waitFor(() => expect(result.current.state.tree.length).toBeGreaterThan(0));
      await act(async () => {
        await result.current.actions.openFile('package.json');
      });
      await act(async () => {
        await result.current.actions.saveFile();
      });
      await act(async () => {
        await result.current.actions.startDev({ command: 'vite', url: 'http://127.0.0.1:5173/' });
      });
      await act(async () => {
        await result.current.actions.stopDev();
      });
      const strings = result.current.state.terminalOutput;
      expectOneLanguage(strings);
      expect(strings).toContain(i18n.t('studio.iterate.log.saved', { file: 'package.json' }));
      expect(strings).toContain(i18n.t('studio.iterate.log.serverReady', { url: 'http://127.0.0.1:5173/' }));
      expect(strings).toContain(i18n.t('studio.iterate.log.serverStopped', { pid: 42 }));
    });

    it('aucun dossier de projet pour démarrer le serveur', async () => {
      const apis = studioApis();
      const { result } = renderHook(() => useAppStudio({ apis }));
      await act(async () => {
        await result.current.actions.startDev();
      });
      expect(result.current.state.buildError).toEqual({ kind: 'noProject' });
      expectOneLanguage(result.current.state.terminalOutput);
      expect(result.current.state.terminalOutput).toContain(i18n.t('studio.iterate.log.noProject'));
    });
  });

  // --- coque : barre de titre, sélecteur de modèle, segment de mode, barre d'état -----

  describe('coque (E4/E5)', () => {
    it('barre de titre historique : documentation, raccourcis, voix, serveur (arrêté, en marche, en erreur)', async () => {
      const server = { running: false, port: null, host: null, websocket: false } as Record<string, unknown>;
      setElectron({
        platform: 'linux',
        window: { minimize: noop, maximize: noop, close: noop },
        server: { status: vi.fn(async () => server), start: vi.fn(), stop: vi.fn() },
      });
      const view = await act(async () => render(<Titlebar />));
      const own = ['documentation-button', 'shortcuts-help-button', 'voice-overlay-button', 'server-toggle-button'];
      const strings = own.flatMap((id) => readable(screen.getByTestId(id)));
      expectOneLanguage(strings);
      expect(screen.getByTestId('documentation-button').getAttribute('aria-label')).toBe(i18n.t('titlebar.showDocumentation'));
      expect(screen.getByTestId('shortcuts-help-button').getAttribute('aria-label')).toBe(i18n.t('titlebar.showShortcuts'));
      expect(screen.getByTestId('voice-overlay-button').getAttribute('aria-label')).toBe(i18n.t('titlebar.voiceOverlay'));
      expect(screen.getByTestId('server-toggle-button').getAttribute('aria-label')).toBe(i18n.t('titlebar.server.start'));
      cleanup();

      Object.assign(server, { running: true, port: 3000, host: '127.0.0.1', websocket: true });
      const running = await act(async () => render(<Titlebar />));
      await waitFor(() => expect(screen.getByTestId('server-toggle-button').getAttribute('aria-label')).toBe(i18n.t('titlebar.server.stop')));
      expectOneLanguage(readable(screen.getByTestId('server-toggle-button')));
      expect(screen.getByTestId('server-toggle-button').getAttribute('title')).toBe(
        i18n.t('titlebar.server.tooltipRunning', { host: '127.0.0.1', port: 3000, websocket: ' +WS' }),
      );
      running.unmount();

      Object.assign(server, { running: false, error: 'EADDRINUSE' });
      await act(async () => render(<Titlebar />));
      await waitFor(() => expect(screen.getByTestId('server-toggle-button').getAttribute('title')).toContain('EADDRINUSE'));
      expectOneLanguage(readable(screen.getByTestId('server-toggle-button')).filter((s) => !s.includes('EADDRINUSE')));
      expect(view).toBeTruthy();
    });

    it('sélecteur de modèle : liste, filtre vision, avis d’image, échec', async () => {
      setElectron({
        model: { switch: vi.fn(async () => true), capabilities: vi.fn(async (model: string) => ({ supportsVision: model === 'gpt-4o' })) },
        config: { listModels: vi.fn(async () => [{ id: 'o3-mini', name: 'o3-mini' }, { id: 'gpt-4o', name: 'GPT-4o' }]) },
        session: { updateSettings: vi.fn(async () => true) },
      });
      const view = render(<ModelChip hasImage />);
      expectOneLanguage(readable(view.container));
      fireEvent.click(screen.getByTestId('model-chip'));
      expectOneLanguage(readable(view.container)); // chargement
      await screen.findByRole('button', { name: 'GPT-4o' });
      expectOneLanguage(readable(view.container).filter((s) => !/GPT-4o|o3-mini/.test(s)));
      fireEvent.click(screen.getByRole('checkbox'));
      expectOneLanguage(readable(view.container).filter((s) => !/GPT-4o|o3-mini/.test(s)));
      cleanup();

      // Aucun modèle, puis échec du catalogue.
      setElectron({ config: { listModels: vi.fn(async () => []), getPresets: vi.fn(async () => ({ openai: { models: [] } })) }, model: { capabilities: vi.fn(async () => ({})) } });
      const empty = render(<ModelChip />);
      fireEvent.click(screen.getByTestId('model-chip'));
      await waitFor(() => expect(empty.container.textContent).toContain(i18n.t('composer.noModels')));
      expectOneLanguage(readable(empty.container));
      cleanup();
      setElectron({ config: { listModels: vi.fn(async () => { throw new Error('offline'); }) } });
      const failed = render(<ModelChip />);
      fireEvent.click(screen.getByTestId('model-chip'));
      await screen.findByRole('alert');
      expectOneLanguage(readable(failed.container));
    });

    it('segment de mode : trois modes dans la langue active, un clic appelle le callback', () => {
      const onChange = vi.fn();
      const view = render(<ModeSegment value="plan" onChange={onChange} />);
      const strings = readable(view.container);
      expectOneLanguage(strings);
      expect(strings).toEqual(expect.arrayContaining([i18n.t('composer.discuss'), i18n.t('composer.plan'), i18n.t('composer.act'), i18n.t('composer.modeLabel')]));
      fireEvent.click(screen.getByText(i18n.t('composer.act')));
      expect(onChange).toHaveBeenCalledWith('act');
    });

    it('barre d’état : sans dossier, avec tâches et pairs', async () => {
      setElectron({});
      useAppStore.setState({ workingDir: null, fleetPeers: {} } as never);
      const empty = await act(async () => render(<StatusBar />));
      expectOneLanguage(readable(empty.container));
      cleanup();
      useAppStore.setState({
        workingDir: '/tmp/projet',
        fleetPeers: { a: { status: 'connected', capability: { activeRequests: 2 } }, b: { status: 'offline' } },
      } as never);
      const full = await act(async () => render(<StatusBar />));
      const strings = readable(full.container);
      expectOneLanguage(strings.filter((s) => s !== '/tmp/projet'));
      expect(strings).toContain(i18n.t('shell.status.tasks', { count: 2 }));
      expect(strings).toContain(i18n.t('shell.status.peers', { count: 2 }));
    });
  });
});

// --- libellés de tour envoyés par NewShell ------------------------------------------

describe('E7c — libellés de tour (versions nommées « Tour : … »)', () => {
  const NEWSHELL = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/components/NewShell.tsx'), 'utf8');
  const OLD_FRENCH_LABELS = [
    'Correction des erreurs de la console', 'Suite du plan', 'Correction automatique', 'Correction demandée',
    'Génération', 'Vérification web_test', 'Implémentation du plan',
  ];

  it('NewShell ne code plus aucun libellé de tour en dur', () => {
    const literal = NEWSHELL.split('\n').filter((line) => /\blabel:\s*[`'"]/.test(line) && OLD_FRENCH_LABELS.some((old) => line.includes(old)));
    expect(literal).toEqual([]);
  });

  it.each(['en', 'fr', 'zh'])('les sept libellés existent en %s et sont lus par NewShell', (lang) => {
    const locale = readLocale(lang);
    // Reprise 1 : NewShell passe des CLÉS (`labelKey: 'planContinue'`), la traduction se fait à l'affichage.
    const keys = [...NEWSHELL.matchAll(/labelKey: '(\w+)'/g)].map((m) => `studio.turnLabels.${m[1]}`);
    keys.push('studio.turnLabels.generation'); // encodeTurnVersion({ key: 'generation' })
    expect(new Set(keys).size).toBe(7);
    for (const key of keys) expect(typeof lookup(locale, key)).toBe('string');
  });

  it('en `fr`, les libellés sont ceux qui s’affichaient avant (verbatim) ; en `en`, un anglais naturel', () => {
    const fr = readLocale('fr');
    expect(lookup(fr, 'studio.turnLabels.consoleFix')).toBe('Correction des erreurs de la console');
    expect(lookup(fr, 'studio.turnLabels.planContinue')).toBe('Suite du plan');
    expect(lookup(fr, 'studio.turnLabels.fixRequested')).toBe('Correction demandée');
    expect(lookup(fr, 'studio.turnLabels.generation')).toBe('Génération');
    expect(lookup(fr, 'studio.turnLabels.verifyWebTest')).toBe('Vérification web_test');
    expect(lookup(fr, 'studio.turnLabels.implementPlan')).toBe('Implémentation du plan');
    expect(lookup(fr, 'studio.turnLabels.autoFix')).toBe('Correction automatique {{attempt}}');
    const en = ['consoleFix', 'planContinue', 'autoFix', 'fixRequested', 'generation', 'verifyWebTest', 'implementPlan'].map((k) => String(lookup(readLocale('en'), `studio.turnLabels.${k}`)));
    expectEnglishWith(en, FRENCH_FORBIDDEN_IN_EN);
  });
});

// --- clés ---------------------------------------------------------------------------

describe('E7c — chaque clé utilisée par les composants du groupe existe en en, fr et zh', () => {
  const FILES = [
    'components/studio/StudioConsolePane.tsx',
    'components/studio/StudioContextPanel.tsx',
    'components/studio/StudioSecretsPane.tsx',
    'components/studio/StudioVersionsPane.tsx',
    'components/studio/use-app-studio.ts',
    'components/studio-iterate/ChangedFilesStrip.tsx',
    'components/studio-iterate/PreviewToolbar.tsx',
    'components/studio-iterate/StudioPreviewPane.tsx',
    'components/Titlebar.tsx',
    'components/NewShell.tsx',
    'components/studio/version-labels.ts',
    // Reprise 6 : les phrases d'erreur de la barre d'état sont écrites ici, au rendu.
    'components/studio/build-errors.ts',
  ];

  it('aucune clé manquante ni en trop dans l’espace de noms du groupe', () => {
    const used = new Set<string>();
    for (const file of FILES) {
      const source = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer', file), 'utf8');
      // Les sept libellés de tour sont lus par `t(`studio.turnLabels.${key}`)` dans version-labels.ts.
      for (const key of ['consoleFix', 'planContinue', 'autoFix', 'fixRequested', 'generation', 'verifyWebTest', 'implementPlan']) used.add(`studio.turnLabels.${key}`);
      for (const [, key] of source.matchAll(/(?:\bt|tRef\.current|labelKey:|i18nKey=)\(?\s*['"]((?:studio|titlebar)\.[\w.]+)['"]/g)) used.add(key!);
    }
    expect(used.size).toBeGreaterThan(60);
    const missing: string[] = [];
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = readLocale(lang);
      for (const key of used) if (typeof lookup(locale, key) !== 'string') missing.push(`${lang}:${key}`);
    }
    expect(missing).toEqual([]);

    // Pas de clé en trop : chaque feuille ajoutée par le groupe est lue quelque part.
    const flatten = (value: unknown, prefix: string): string[] =>
      value && typeof value === 'object'
        ? Object.entries(value as Json).flatMap(([k, v]) => flatten(v, `${prefix}.${k}`))
        : [prefix];
    const mine = ['studio.consolePane', 'studio.contextPanel', 'studio.secrets', 'studio.versions', 'studio.iterate', 'studio.turnLabels', 'titlebar']
      .flatMap((ns) => flatten(lookup(readLocale('en'), ns), ns));
    expect(mine.filter((key) => !used.has(key))).toEqual([]);
    for (const lang of ['fr', 'zh']) {
      const other = ['studio.consolePane', 'studio.contextPanel', 'studio.secrets', 'studio.versions', 'studio.iterate', 'studio.turnLabels', 'titlebar']
        .flatMap((ns) => flatten(lookup(readLocale(lang), ns), ns));
      expect(other.sort()).toEqual([...mine].sort());
    }
  });
});
