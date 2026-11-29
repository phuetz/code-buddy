/**
 * E9 — établi d'App Studio : Aperçu large par défaut, arbre et éditeur sous « Code », Secrets et
 * Versions dans la même zone, tiroir Console / Terminal replié qui s'ouvre en un clic.
 *
 * Rendu réel d'AppStudioView (jsdom, i18n réel). Seuls l'éditeur CodeMirror et xterm sont remplacés
 * par des doublures qui COMPTENT leurs montages : un montage de trop = l'état local (marque
 * « modifié », historique d'annulation, historique des commandes) perdu.
 */
// @vitest-environment jsdom
import fs from 'fs';
import path from 'path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import type { StudioChatAttachment } from '../src/renderer/components/studio-iterate/StudioChatPanel';
import type { TreeNode } from '../src/renderer/components/studio/utils/file-tree-model';

const h = vi.hoisted(() => ({ mounts: { editor: 0, terminal: 0 }, visible: [] as Array<boolean | undefined> }));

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
      h.visible.push(visible);
      return <div data-testid="terminal" data-visible={String(visible)} />;
    },
  };
});

import { AppStudioView } from '../src/renderer/components/studio/AppStudioView';

type Props = ComponentProps<typeof AppStudioView>;

const TREE: TreeNode[] = [
  {
    name: 'src',
    path: 'src',
    type: 'directory',
    children: [
      { name: 'App.tsx', path: 'src/App.tsx', type: 'file' },
      { name: 'AddButton.tsx', path: 'src/AddButton.tsx', type: 'file' },
    ],
  },
  { name: 'index.html', path: 'index.html', type: 'file' },
  { name: 'package.json', path: 'package.json', type: 'file' },
];

const FILES: Record<string, string> = { 'src/App.tsx': 'export const App = 1;\n', 'src/AddButton.tsx': 'export const B = 2;\n', 'index.html': '<div></div>\n', 'package.json': '{}\n' };

/** Tient le rôle du hook useAppStudio : fichier actif, contenu (modifiable), onglets ouverts. */
function Harness({ onOpenSpy, ...over }: Partial<Props> & { onOpenSpy?: (p: string) => void }) {
  const [activeFile, setActiveFile] = useState<string | null>('src/App.tsx');
  const [content, setContent] = useState(FILES['src/App.tsx']!);
  const [tabs, setTabs] = useState([{ path: 'src/App.tsx' }]);
  const props: Props = {
    tree: TREE,
    activeFile,
    openTabs: tabs,
    fileContent: content,
    previewUrl: 'http://127.0.0.1:5173/',
    previewStatus: 'running',
    terminalOutput: ['$ npm run dev'],
    buildPhase: 'running',
    buildElapsedMs: 46_000,
    templates: [],
    workingDir: '/tmp/projet',
    onScaffold: () => {},
    onPrompt: () => {},
    onOpenFile: (p: string) => {
      onOpenSpy?.(p);
      setActiveFile(p);
      setContent(FILES[p] ?? '');
      setTabs((current) => (current.some((tab) => tab.path === p) ? current : [...current, { path: p }]));
    },
    onChangeFileContent: setContent,
    onSaveFile: () => {},
    onStartPreview: vi.fn(),
    onReloadPreview: () => {},
    onStopBuild: vi.fn(),
    onToggleLock: vi.fn(),
    lockedPaths: [],
    console: { browser: [], server: [], onAttach: vi.fn(), onFix: vi.fn(), onClear: vi.fn() },
    chat: { messages: [], onSend: vi.fn() },
    ...over,
  };
  return <AppStudioView {...props} />;
}

const panel = (id: 'preview' | 'code') => screen.getByTestId(`studio-panel-${id}`);
const selected = (id: string) => screen.getByTestId(`studio-tab-${id}`).getAttribute('aria-selected');

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(async () => {
  await i18n.changeLanguage('en');
  h.mounts.editor = 0;
  h.mounts.terminal = 0;
  h.visible.length = 0;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    studio: {
      secrets: { list: vi.fn(async () => ({ ok: true, data: [{ key: 'VITE_API_KEY' }] })) },
      versions: { list: vi.fn(async () => ({ ok: true, data: [] })) },
    },
  };
});

afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('E9 — Aperçu par défaut, arbre sous Code', () => {
  it("l'aperçu occupe la zone : aucun arbre visible, la frame est là sans clic", () => {
    render(<Harness />);
    expect(selected('preview')).toBe('true');
    expect(panel('preview').hasAttribute('hidden')).toBe(false);
    expect(panel('code').hasAttribute('hidden')).toBe(true);
    // Les requêtes par rôle ignorent un sous-arbre masqué : l'arbre n'est pas affiché.
    expect(screen.queryByRole('navigation', { name: 'Project files' })).toBeNull();
    expect(screen.getByTestId('studio-preview-frame')).toBeTruthy();
    // Plus de colonne d'arbre de 260 px ni de bas permanent de 220 px.
    const html = document.body.innerHTML;
    expect(html).not.toContain('grid-cols-[260px');
    expect(html).not.toContain('_220px]');
  });

  it('Code réunit arbre et éditeur ; la frame de l’aperçu reste la même pendant l’aller-retour', () => {
    render(<Harness />);
    const frame = screen.getByTestId('studio-preview-frame');
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    expect(selected('code')).toBe('true');
    expect(panel('preview').hasAttribute('hidden')).toBe(true);
    const tree = screen.getByRole('navigation', { name: 'Project files' });
    expect(within(panel('code')).getByTestId('editor-path').textContent).toBe('src/App.tsx');
    expect(panel('code').contains(tree)).toBe(true);
    fireEvent.click(screen.getByTestId('studio-tab-preview'));
    expect(screen.getByTestId('studio-preview-frame')).toBe(frame);
    expect(frame.isConnected).toBe(true);
  });

  it('aller-retour Aperçu ↔ Code avec une édition non enregistrée : éditeur jamais remonté, contenu et marque conservés', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    fireEvent.change(screen.getByLabelText('code'), { target: { value: 'export const App = 42; // non enregistré\n' } });
    expect(screen.getByTestId('editor-dirty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('studio-tab-preview'));
    fireEvent.click(screen.getByTestId('studio-tab-versions'));
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    expect((screen.getByLabelText('code') as HTMLTextAreaElement).value).toBe('export const App = 42; // non enregistré\n');
    expect(screen.getByTestId('editor-dirty')).toBeTruthy();
    expect(h.mounts.editor).toBe(1);
  });

  it('une instance d’éditeur par fichier : la marque « modifié » ne passe pas à un autre fichier', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    fireEvent.change(screen.getByLabelText('code'), { target: { value: 'brouillon\n' } });
    expect(screen.getByTestId('editor-dirty')).toBeTruthy();
    fireEvent.click(screen.getByText('index.html'));
    expect(screen.getByTestId('editor-path').textContent).toBe('index.html');
    expect(screen.queryByTestId('editor-dirty')).toBeNull();
    expect(h.mounts.editor).toBe(2);
  });

  it('fenêtre étroite : onglets en icône, leur nom reste accessible', () => {
    render(<Harness />);
    for (const [id, name] of [['preview', 'Preview'], ['code', 'Code'], ['versions', 'Versions'], ['secrets', 'Secrets']] as const) {
      const button = screen.getByTestId(`studio-tab-${id}`);
      expect(button.getAttribute('aria-label')).toBe(name);
      expect(button.getAttribute('title')).toBe(name);
    }
    expect(screen.getByRole('tab', { name: 'Code' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run' })).toBeTruthy();
  });

  it('Secrets et Versions s’ouvrent dans la même zone de droite', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('studio-tab-secrets'));
    expect(await screen.findByText('VITE_API_KEY')).toBeTruthy();
    expect(selected('secrets')).toBe('true');
    expect(panel('preview').hasAttribute('hidden')).toBe(true);
    expect(panel('code').hasAttribute('hidden')).toBe(true);
    fireEvent.click(screen.getByTestId('studio-tab-versions'));
    expect(selected('versions')).toBe('true');
    expect(screen.queryByText('VITE_API_KEY')).toBeNull();
    const api = (window as unknown as { electronAPI: { studio: { versions: { list: ReturnType<typeof vi.fn> } } } }).electronAPI;
    expect(api.studio.versions.list).toHaveBeenCalledWith('/tmp/projet');
  });

  it('Lancer revient sur l’aperçu', () => {
    const onStartPreview = vi.fn();
    render(<Harness onStartPreview={onStartPreview} buildPhase="idle" />);
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    fireEvent.click(screen.getByText('Run'));
    expect(onStartPreview).toHaveBeenCalledTimes(1);
    expect(selected('preview')).toBe('true');
  });

  it('un autre projet repart sur l’aperçu, tiroir replié', () => {
    const { rerender } = render(<Harness />);
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    fireEvent.click(screen.getByTestId('studio-bottom-terminal'));
    expect(screen.getByTestId('studio-drawer-body').hasAttribute('hidden')).toBe(false);
    rerender(<Harness workingDir="/tmp/autre-projet" />);
    expect(selected('preview')).toBe('true');
    expect(screen.getByTestId('studio-drawer-body').hasAttribute('hidden')).toBe(true);
  });
});

describe('E9 — tiroir Console / Terminal', () => {
  it('replié par défaut, barre visible avec la pastille d’erreur ; un clic sur Console l’ouvre', () => {
    render(
      <Harness
        console={{
          browser: [{ level: 'error', message: "Uncaught TypeError: reading 'map'", source: '/src/main.js', line: 4, at: 1 }],
          server: [],
          onAttach: vi.fn(),
          onFix: vi.fn(),
          onClear: vi.fn(),
        }}
      />,
    );
    const body = screen.getByTestId('studio-drawer-body');
    expect(body.hasAttribute('hidden')).toBe(true);
    expect(screen.getByTestId('studio-drawer-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('studio-console')).toBeNull();
    expect(screen.queryByTestId('terminal')).toBeNull();
    expect(within(screen.getByTestId('studio-bottom-console')).getByLabelText('errors')).toBeTruthy();

    fireEvent.click(screen.getByTestId('studio-bottom-console'));
    expect(body.hasAttribute('hidden')).toBe(false);
    expect(screen.getByTestId('studio-bottom-console').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/reading 'map'/)).toBeTruthy();
    expect(screen.getByTestId('studio-drawer-toggle').getAttribute('aria-expanded')).toBe('true');
  });

  it('terminal monté une seule fois, masqué au repli, remis à taille au dépliage ; la console reste montée', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('studio-bottom-terminal'));
    expect(h.mounts.terminal).toBe(1);
    expect(screen.getByTestId('terminal').getAttribute('data-visible')).toBe('true');

    fireEvent.click(screen.getByTestId('studio-bottom-console'));
    expect(screen.getByTestId('studio-console')).toBeTruthy();
    expect(screen.getByTestId('terminal').getAttribute('data-visible')).toBe('false');

    fireEvent.click(screen.getByTestId('studio-drawer-toggle'));
    expect(screen.getByTestId('studio-drawer-body').hasAttribute('hidden')).toBe(true);
    fireEvent.click(screen.getByTestId('studio-bottom-terminal'));
    expect(screen.getByTestId('studio-drawer-body').hasAttribute('hidden')).toBe(false);
    expect(screen.getByTestId('terminal').getAttribute('data-visible')).toBe('true');
    expect(screen.getByTestId('studio-console')).toBeTruthy();
    expect(h.mounts.terminal).toBe(1);
    // Repli puis dépliage par la flèche : il revient sur le même onglet.
    fireEvent.click(screen.getByTestId('studio-drawer-toggle'));
    expect(screen.getByTestId('terminal').getAttribute('data-visible')).toBe('false');
    fireEvent.click(screen.getByTestId('studio-drawer-toggle'));
    expect(screen.getByTestId('terminal').getAttribute('data-visible')).toBe('true');
    expect(h.mounts.terminal).toBe(1);
  });

  it('sans console (pas de relais), le tiroir ne propose que le terminal', () => {
    render(<Harness console={undefined} />);
    expect(screen.queryByTestId('studio-bottom-console')).toBeNull();
    fireEvent.click(screen.getByTestId('studio-drawer-toggle'));
    expect(screen.getByTestId('terminal').getAttribute('data-visible')).toBe('true');
  });
});

describe('E9 — un clic sur un fichier, la bande des changements ou la cible choisit Code', () => {
  const target = (over: Partial<StudioChatAttachment> = {}): StudioChatAttachment => ({
    id: 'cible',
    kind: 'cible',
    label: 'button “Ajouter” — src/AddButton.tsx:3-5',
    openPath: 'src/AddButton.tsx',
    onRemove: vi.fn(),
    ...over,
  });

  it('bande des changements → Code sur ce fichier', () => {
    const onOpenSpy = vi.fn();
    render(<Harness onOpenSpy={onOpenSpy} chat={{ messages: [], onSend: vi.fn(), changes: [{ path: 'src/AddButton.tsx', kind: 'modified' }] }} />);
    fireEvent.click(screen.getByTitle('src/AddButton.tsx'));
    expect(onOpenSpy).toHaveBeenCalledWith('src/AddButton.tsx');
    expect(selected('code')).toBe('true');
    expect(screen.getByTestId('editor-path').textContent).toBe('src/AddButton.tsx');
  });

  it('pastille de l’élément ciblé → Code sur le fichier localisé ; la pastille reste jointe', () => {
    const onOpenSpy = vi.fn();
    render(<Harness onOpenSpy={onOpenSpy} chat={{ messages: [], onSend: vi.fn(), attachments: [target()] }} />);
    const chip = screen.getByTestId('studio-attachment-cible');
    expect(chip.textContent).toContain('src/AddButton.tsx:3-5');
    fireEvent.click(screen.getByTestId('studio-attachment-cible-open'));
    expect(onOpenSpy).toHaveBeenCalledWith('src/AddButton.tsx');
    expect(selected('code')).toBe('true');
    expect(screen.getByTestId('studio-attachment-cible')).toBe(chip);
  });

  it('cible pas encore localisée : pas de lien, rien ne change d’onglet', () => {
    render(<Harness chat={{ messages: [], onSend: vi.fn(), attachments: [target({ openPath: undefined, label: 'button — locating the source…' })] }} />);
    expect(screen.queryByTestId('studio-attachment-cible-open')).toBeNull();
    expect(selected('preview')).toBe('true');
  });

  it('un fichier choisi dans l’arbre s’ouvre dans l’éditeur de Code', () => {
    const onOpenSpy = vi.fn();
    render(<Harness onOpenSpy={onOpenSpy} />);
    fireEvent.click(screen.getByTestId('studio-tab-code'));
    fireEvent.click(screen.getByText('index.html'));
    expect(onOpenSpy).toHaveBeenCalledWith('index.html');
    expect(screen.getByTestId('editor-path').textContent).toBe('index.html');
  });
});

describe('E9 — écrans traités : avec chat, sans chat, projet vide', () => {
  it('avec Demandes : colonne ≤ 400 px, Publier, Stop serveur distinct, puce Modèle et cartes conservés', () => {
    render(
      <Harness
        chat={{
          messages: [],
          onSend: vi.fn(),
          onStop: vi.fn(),
          busy: true,
          verifyReport: { url: 'http://127.0.0.1:5173/', passed: true, checks: [], consoleErrorCount: 0, networkFailureCount: 0 },
          changes: [{ path: 'index.html', kind: 'modified' }],
        }}
      />,
    );
    const split = screen.getByTestId('studio-bolt').querySelector('.grid') as HTMLElement;
    const columns = split.className.match(/grid-cols-\[minmax\((\d+)px,(\d+)px\)_minmax\(0,1fr\)\]/);
    expect(columns).not.toBeNull();
    expect(Number(columns?.[2])).toBeLessThanOrEqual(400);
    expect(within(screen.getByTestId('studio-toolbar')).getByTestId('studio-publish')).toBeTruthy();
    expect(screen.getByTestId('build-stop-server')).toBeTruthy();
    expect(screen.getByTestId('studio-agent-stop')).toBeTruthy();
    expect(screen.getByTestId('model-chip-container')).toBeTruthy();
    expect(screen.getByTestId('verify-report')).toBeTruthy();
    expect(screen.getByTitle('index.html')).toBeTruthy();
  });

  it('sans chat (écran de composition) : même établi, aperçu par défaut', () => {
    render(<Harness chat={undefined} />);
    expect(screen.queryByTestId('studio-bolt')).toBeNull();
    expect(screen.getByTestId('studio-workbench')).toBeTruthy();
    expect(selected('preview')).toBe('true');
    expect(screen.queryByRole('navigation', { name: 'Project files' })).toBeNull();
  });

  it('projet encore vide : ni établi ni tiroir, l’invitation reste (avec et sans chat)', () => {
    const { unmount } = render(<Harness tree={[]} activeFile={null} previewUrl={null} previewStatus="idle" />);
    expect(screen.queryByTestId('studio-workbench')).toBeNull();
    expect(screen.getByText(/files, code, and preview will appear here/)).toBeTruthy();
    unmount();
    render(<Harness chat={undefined} tree={[]} activeFile={null} previewUrl={null} previewStatus="idle" />);
    expect(screen.queryByTestId('studio-workbench')).toBeNull();
    expect(screen.getByText('What would you like to create?')).toBeTruthy();
  });
});

describe('E9 — libellés en/fr/zh', () => {
  it('onglets, bascule du tiroir et groupe technique suivent la langue (français)', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    render(<Harness tree={[...TREE, { name: 'package-lock.json', path: 'package-lock.json', type: 'file' }]} />);
    const toolbar = screen.getByTestId('studio-toolbar');
    expect(within(toolbar).getByRole('tablist').getAttribute('aria-label')).toBe('Vues de l’espace de travail');
    for (const label of ['Aperçu', 'Code', 'Versions', 'Secrets']) expect(within(toolbar).getByText(label)).toBeTruthy();
    expect(screen.getByTestId('studio-drawer-toggle').getAttribute('aria-label')).toBe('Afficher le panneau du bas');
    fireEvent.click(screen.getByTestId('studio-drawer-toggle'));
    expect(screen.getByTestId('studio-drawer-toggle').getAttribute('aria-label')).toBe('Masquer le panneau du bas');
    expect(screen.getByTestId('studio-tree-technical-toggle').textContent).toContain('Fichiers techniques');
  });

  it('chaque nouvelle clé existe en en, fr et zh (anglais par défaut)', () => {
    const dir = path.join(__dirname, '../src/renderer/i18n/locales');
    const keys = ['studio.tabs.code', 'studio.tabs.label', 'studio.drawer.show', 'studio.drawer.hide', 'studio.fileTree.technical', 'studio.fileTree.technicalTitle', 'studioChat.openInCode'];
    const values: Record<string, string[]> = {};
    for (const lang of ['en', 'fr', 'zh']) {
      const json = JSON.parse(fs.readFileSync(path.join(dir, `${lang}.json`), 'utf8')) as Record<string, unknown>;
      for (const key of keys) {
        const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], json);
        expect(typeof value, `${lang}:${key}`).toBe('string');
        (values[key] ??= []).push(value as string);
      }
    }
    expect(values['studio.drawer.show']?.[0]).toBe('Show the bottom panel');
    // Le chinois n'est pas une copie de l'anglais.
    for (const key of keys.filter((k) => k !== 'studio.tabs.code')) expect(values[key]?.[2]).not.toBe(values[key]?.[0]);
  });
});
