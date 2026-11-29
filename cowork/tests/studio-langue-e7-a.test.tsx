/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 (groupe « a ») — « Une seule langue par écran » pour les volets de
 * l'éditeur, du terminal, des points de contrôle, du rapport de vérification, de l'historique
 * des projets et de l'avis d'aperçu statique d'App Studio.
 *
 * Chaque composant est rendu en FRANÇAIS puis en ANGLAIS, dans tous les états atteignables par
 * ses props. Sont lus le texte ET les attributs `title`, `aria-label`, `placeholder`, `alt`.
 * Les listes ci-dessous sont les phrases EXACTES qui s'affichaient avant la correction :
 * le test est rouge sur l'ancien code.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// CodeMirror et xterm ne sont pas l'objet du test (jsdom ne les mesure pas) : on garde le
// cadre du composant (en-tête, boutons, libellés) et on remplace le moteur.
vi.mock('@uiw/react-codemirror', () => ({
  default: ({ onChange }: { onChange?: (value: string) => void }) =>
    React.createElement('button', { type: 'button', 'data-testid': 'cm-type', onClick: () => onChange?.('x') }),
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    loadAddon() {}
    open() {}
    onData() {
      return { dispose() {} };
    }
    dispose() {}
    clear() {}
    write() {}
    writeln() {}
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { CheckpointDiffView, type DiffFileEntry } from '../src/renderer/components/studio/CheckpointDiffView';
import { CheckpointTimeline, type CheckpointEntry } from '../src/renderer/components/studio/CheckpointTimeline';
import { CodeEditorPane } from '../src/renderer/components/studio/CodeEditorPane';
import { EditorTabs } from '../src/renderer/components/studio/EditorTabs';
import { TerminalInput } from '../src/renderer/components/studio/TerminalInput';
import { TerminalPane } from '../src/renderer/components/studio/TerminalPane';
import { VerifyReportCard } from '../src/renderer/components/studio/VerifyReportCard';
import { StudioProjectHistory } from '../src/renderer/components/studio/StudioProjectHistory';
import { StaticPreviewNotice } from '../src/renderer/components/studio/StaticPreviewNotice';
import type { WebTestReport } from '../src/renderer/components/studio/web-test-report-model';
import type { Session } from '../src/renderer/types';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

const localesDir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
type Json = Record<string, unknown>;
const readLocale = (lang: string): Json =>
  JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8')) as Json;

/** Ce qui s'affichait en anglais avant E7 : interdit en `fr`. */
const ENGLISH_FORBIDDEN_IN_FR = [
  // différences d'un point de contrôle
  'Checkpoint diff', 'Close', 'No changes', 'This checkpoint contains no files to compare.',
  'Added', 'Modified', 'Deleted',
  // frise des points de contrôle
  'No checkpoints', 'Project snapshots will appear here as soon as they are created.', 'Diff', 'Restore',
  // éditeur, onglets
  'No file', 'saved', 'Save', 'Open files',
  // terminal
  'Command running', 'Type a command', 'Terminal command', 'Clear', 'Clear the terminal',
  // rapport de vérification
  'Verification report', 'PASSED', 'FAILED', 'Re-run', 'Re-run verification',
  'console error(s)', 'network failure(s)', 'Verification screenshot',
  // historique des projets, aperçu statique
  'Recent projects', 'Untitled', 'Static site', 'Build project', 'dev server', 'no build',
];

/** Ce qui s'affichait en français dans l'écran anglais (frise des points de contrôle). */
const FRENCH_FORBIDDEN_IN_EN = ["Aujourd'hui", 'Aujourd’hui', 'Hier', 'fichier', 'fichiers'];

const expectFrench = (strings: string[]): void => expectFrenchWith(strings, ENGLISH_FORBIDDEN_IN_FR);
const expectEnglish = (strings: string[]): void => expectEnglishWith(strings, FRENCH_FORBIDDEN_IN_EN);

// --- fixtures ---------------------------------------------------------------

const DIFF_CASES: Array<[string, DiffFileEntry[]]> = [
  ['vide', []],
  [
    'plein',
    [
      { path: 'src/new.ts', status: 'added', additions: 12 },
      { path: 'src/main.ts', status: 'modified', additions: 3, deletions: 2 },
      { path: 'old.css', status: 'deleted', deletions: 40 },
    ],
  ],
];

const DAY = 24 * 60 * 60 * 1000;
function checkpoint(id: string, createdAt: number, files: string[]): CheckpointEntry {
  return { id, label: `Checkpoint ${id}`, createdAt, files };
}
const TIMELINE_CASES: Array<[string, CheckpointEntry[], boolean]> = [
  ['vide', [], true],
  [
    'aujourd’hui, hier et plus ancien, avec comparaison',
    [
      checkpoint('a', Date.now() - 1000, []),
      checkpoint('b', Date.now() - 2 * 1000, ['src/index.ts']),
      checkpoint('c', Date.now() - DAY, ['a.ts', 'b.ts']),
      checkpoint('d', Date.now() - 5 * DAY, ['a.ts', 'b.ts', 'c.ts']),
    ],
    true,
  ],
  ['sans comparaison', [checkpoint('e', Date.now() - 3000, ['a.ts', 'b.ts'])], false],
];

const REPORTS: Array<[string, WebTestReport]> = [
  [
    'réussi',
    {
      passed: true,
      url: 'http://127.0.0.1:5173/',
      checks: [{ name: 'navigation', passed: true }],
      consoleErrorCount: 0,
      networkFailureCount: 0,
    },
  ],
  [
    'échoué, avec capture',
    {
      passed: false,
      url: 'http://127.0.0.1:5173/',
      checks: [
        { name: 'navigation', passed: true },
        { name: 'console', passed: false },
      ],
      consoleErrorCount: 2,
      networkFailureCount: 1,
      screenshotPath: '/tmp/shot.png',
    },
  ],
];

function session(id: string, cwd: string, title: string, updatedAt: number): Session {
  return { id, cwd, title, updatedAt, status: 'idle', createdAt: updatedAt, mountedPaths: [], allowedTools: [], memoryEnabled: false } as unknown as Session;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  window.matchMedia ||= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ||= class {
    observe() {}
    disconnect() {}
    unobserve() {}
  };
});
beforeEach(() => {
  useAppStore.setState({ sessions: [], activeSessionId: null } as never);
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const LANGS: Array<['fr' | 'en', (strings: string[]) => void]> = [
  ['fr', expectFrench],
  ['en', expectEnglish],
];

describe.each(LANGS)('E7 groupe a — une seule langue : %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  });

  it.each(DIFF_CASES)('les différences d’un point de contrôle (%s)', (_name, entries) => {
    const view = render(<CheckpointDiffView entries={entries} onClose={() => {}} />);
    const strings = readable(view.container);
    expectOneLanguage(strings);
    expect(strings.length).toBeGreaterThan(2);
  });

  it.each(TIMELINE_CASES)('la frise des points de contrôle (%s)', (_name, entries, withDiff) => {
    const view = render(
      <CheckpointTimeline checkpoints={entries} onRestore={() => {}} {...(withDiff ? { onDiff: () => {} } : {})} />,
    );
    expectOneLanguage(readable(view.container));
    expect(readable(view.container).length).toBeGreaterThan(1);
  });

  it('l’éditeur de code (sans fichier, modifié, enregistré, lecture seule)', () => {
    const empty = render(<CodeEditorPane path="" value="" onChange={() => {}} onSave={() => {}} />);
    expectOneLanguage(readable(empty.container));
    cleanup();

    const onSave = vi.fn();
    const view = render(<CodeEditorPane path="src/main.ts" value="" onChange={() => {}} onSave={onSave} />);
    fireEvent.click(screen.getByTestId('cm-type')); // saisie -> marque « modifié »
    expectOneLanguage(readable(view.container));
    expect(view.container.querySelectorAll('[aria-label]').length).toBeGreaterThan(1);
    fireEvent.click(view.container.querySelector('button[title]') as HTMLElement);
    expect(onSave).toHaveBeenCalledTimes(1);
    expectOneLanguage(readable(view.container)); // « enregistré »
    cleanup();

    const ro = render(<CodeEditorPane path="a.css" value="" onChange={() => {}} onSave={() => {}} readOnly />);
    expectOneLanguage(readable(ro.container));
  });

  it('les onglets de l’éditeur (vide, ouverts, modifié)', () => {
    const none = render(<EditorTabs tabs={[]} activePath={null} onSelect={() => {}} onClose={() => {}} />);
    expect(readable(none.container)).toEqual([]);
    cleanup();

    const onClose = vi.fn();
    const view = render(
      <EditorTabs
        tabs={[{ path: 'src/main.ts', dirty: true }, { path: 'index.html' }]}
        activePath="index.html"
        onSelect={() => {}}
        onClose={onClose}
      />,
    );
    const strings = readable(view.container);
    expectOneLanguage(strings);
    // Le nom du fichier reste celui du fichier, dans la phrase de la langue active.
    expect(strings.some((s) => s.includes('main.ts') && s !== 'main.ts')).toBe(true);
    fireEvent.click(view.container.querySelectorAll('button[title="' + i18n.t('studio.close') + '"]')[1] as HTMLElement);
    expect(onClose).toHaveBeenCalledWith('index.html');
  });

  it('la ligne de commande du terminal (libre, occupée)', () => {
    const onRun = vi.fn();
    const idle = render(<TerminalInput onRun={onRun} history={[]} />);
    expectOneLanguage(readable(idle.container));
    expect(readable(idle.container).length).toBeGreaterThan(1);
    const input = screen.getByTestId('terminal-input');
    fireEvent.change(input, { target: { value: 'ls' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRun).toHaveBeenCalledWith('ls');
    cleanup();

    const busy = render(<TerminalInput onRun={() => {}} history={['ls']} busy />);
    expectOneLanguage(readable(busy.container));
    expect((screen.getByTestId('terminal-input') as HTMLInputElement).placeholder.length).toBeGreaterThan(3);
  });

  it('le volet du terminal (avec et sans bouton d’effacement)', () => {
    const onClear = vi.fn();
    const withClear = render(<TerminalPane output={['ok']} onClear={onClear} />);
    expectOneLanguage(readable(withClear.container));
    expect(readable(withClear.container).length).toBeGreaterThan(1);
    fireEvent.click(withClear.container.querySelector('button') as HTMLElement);
    expect(onClear).toHaveBeenCalledTimes(1);
    cleanup();

    const plain = render(<TerminalPane output={[]} />);
    expectOneLanguage(readable(plain.container));
  });

  it.each(REPORTS)('le rapport de vérification (%s)', (_name, report) => {
    const onRerun = vi.fn();
    const view = render(<VerifyReportCard report={report} onRerun={onRerun} />);
    const strings = readable(view.container);
    // Les noms de contrôles (« navigation », « console ») sont ceux du moteur : mots simples.
    expectOneLanguage(strings);
    expect(strings.some((s) => /web_test/.test(s))).toBe(true);
    fireEvent.click(view.container.querySelector('button') as HTMLElement);
    expect(onRerun).toHaveBeenCalledTimes(1);
    cleanup();

    const noRerun = render(<VerifyReportCard report={report} />);
    expectOneLanguage(readable(noRerun.container));
    expect(noRerun.container.querySelector('button')).toBeNull();
  });

  it('l’historique des projets (titre, projet sans titre)', () => {
    const none = render(<StudioProjectHistory />);
    expect(none.container.textContent).toBe('');
    cleanup();

    useAppStore.setState({
      sessions: [
        session('s1', '/work/meteo', 'Application météo', Date.UTC(2026, 9, 8, 10)),
        session('s2', '/work/vide', '', Date.UTC(2026, 9, 7, 10)),
      ],
    } as never);
    const view = render(<StudioProjectHistory />);
    const strings = readable(view.container);
    // Le titre d'une session est un contenu de l'utilisateur : il reste tel qu'il l'a écrit.
    expectOneLanguage(strings.filter((s) => !s.includes('Application météo')));
    expect(strings).toContain('Application météo');
    fireEvent.click(screen.getAllByRole('button')[0]!);
    expect(useAppStore.getState().activeSessionId).toBe('s1');
  });

  it.each([
    ['site statique', 'static' as const, 'index.html'],
    ['site statique sans entrée', 'static' as const, null],
    ['projet à compiler', 'dev-server' as const, null],
  ])('l’avis d’aperçu (%s)', (_name, mode, entry) => {
    const view = render(<StaticPreviewNotice mode={mode} entry={entry} />);
    const strings = readable(view.container);
    expectOneLanguage(strings);
    expect(strings.join(' ')).toMatch(mode === 'static' ? /index\.html/ : /npm run dev/);
  });
});

describe('E7 groupe a — les phrases changent bien avec la langue', () => {
  afterAll(async () => {
    await i18n.changeLanguage('en');
  });

  it('la frise : Aujourd’hui / Hier / pluriel en français, Today / Yesterday / files en anglais', async () => {
    const entries = [
      checkpoint('a', Date.now() - 1000, ['x.ts']),
      checkpoint('c', Date.now() - DAY, ['a.ts', 'b.ts']),
    ];
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    const fr = render(<CheckpointTimeline checkpoints={entries} onRestore={() => {}} />);
    expect(fr.container.textContent).toContain('Aujourd’hui');
    expect(fr.container.textContent).toContain('Hier');
    expect(fr.container.textContent).toContain('1 fichier');
    expect(fr.container.textContent).toContain('2 fichiers');
    cleanup();
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    const en = render(<CheckpointTimeline checkpoints={entries} onRestore={() => {}} />);
    expect(en.container.textContent).toContain('Today');
    expect(en.container.textContent).toContain('Yesterday');
    expect(en.container.textContent).toContain('1 file');
    expect(en.container.textContent).toContain('2 files');
  });

  it('la frise : « Restaurer » appelle le rappel avec l’identifiant du point de contrôle', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    const onRestore = vi.fn();
    const onDiff = vi.fn();
    render(<CheckpointTimeline checkpoints={[checkpoint('k1', Date.now(), ['a.ts'])]} onRestore={onRestore} onDiff={onDiff} />);
    fireEvent.click(screen.getByText('Restaurer'));
    fireEvent.click(screen.getByText('Différences'));
    expect(onRestore).toHaveBeenCalledWith('k1');
    expect(onDiff).toHaveBeenCalledWith('k1');
  });

  it('le texte du moteur (détail d’un contrôle) reste intact, sans traduction', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    const report: WebTestReport = {
      passed: false,
      url: 'http://127.0.0.1:5173/',
      checks: [{ name: 'console', passed: false, detail: '2 error(s): TypeError x is not a function' }],
      consoleErrorCount: 2,
      networkFailureCount: 0,
    };
    const view = render(<VerifyReportCard report={report} />);
    expect(view.container.textContent).toContain('2 error(s): TypeError x is not a function');
    expect(view.container.textContent).toContain('web_test ÉCHOUÉ · 0/1');
  });
});

describe('E7 groupe a — les clés existent dans les trois locales', () => {
  it('chaque t(\'studio.…\') des composants et modèles traités existe en en, fr et zh', () => {
    const files = [
      'components/studio/CheckpointDiffView.tsx',
      'components/studio/CheckpointTimeline.tsx',
      'components/studio/checkpoint-timeline-model.ts',
      'components/studio/CodeEditorPane.tsx',
      'components/studio/EditorTabs.tsx',
      'components/studio/TerminalInput.tsx',
      'components/studio/TerminalPane.tsx',
      'components/studio/VerifyReportCard.tsx',
      'components/studio/StudioProjectHistory.tsx',
      'components/studio/StaticPreviewNotice.tsx',
    ];
    const lookup = (locale: Json, key: string): unknown =>
      key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Json)[part] : undefined), locale);
    const missing: string[] = [];
    let found = 0;
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = readLocale(lang);
      for (const file of files) {
        const source = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer', file), 'utf8');
        for (const [, key] of source.matchAll(/\bt\(\s*'(studio\.[\w.-]+)'/g)) {
          found += 1;
          if (typeof lookup(locale, key!) !== 'string') missing.push(`${lang}:${file}:${key}`);
        }
      }
    }
    expect(found).toBeGreaterThan(60);
    expect(missing).toEqual([]);
  });
});
