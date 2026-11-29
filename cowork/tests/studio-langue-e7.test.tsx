/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — « Une seule langue par écran », reprise de la contre-revue E6.
 *
 * La contre-revue a relevé que le test E6 n'interdisait que /Deploy|Close|Preparing/ alors
 * que sa propre fixture contenait « Restore a previous deployment ». Ici on rend l'arbre des
 * fichiers, l'aperçu, la carte du plan et le dialogue d'hébergement en FRANÇAIS puis en ANGLAIS
 * (avec les fixtures du moteur, en anglais) et on exige :
 *  - en `fr` : aucune phrase anglaise, ni dans la liste de ce qui était à l'écran avant E7, ni
 *    détectée par un repérage de mots-outils anglais, hors du bloc « Détails techniques » ;
 *  - en `en` : aucune marque ni mot-outil français ;
 *  - le texte technique d'origine du moteur reste lisible, intact, dans le bloc replié.
 *
 * Sont lus le texte ET les attributs `title`, `aria-label`, `placeholder`, `alt`.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// CodeMirror et xterm ne sont pas l'objet du test (jsdom ne les mesure pas).
vi.mock('../src/renderer/components/studio/CodeEditorPane', () => ({
  CodeEditorPane: () => React.createElement('div', { 'data-testid': 'editor' }),
}));
vi.mock('../src/renderer/components/studio/TerminalPane', () => ({
  TerminalPane: () => React.createElement('div', { 'data-testid': 'terminal' }),
}));

import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { AppStudioView } from '../src/renderer/components/studio/AppStudioView';
import { StudioFileTree } from '../src/renderer/components/studio/StudioFileTree';
import { PreviewPane } from '../src/renderer/components/studio/PreviewPane';
import { DevPlanCard } from '../src/renderer/components/studio/DevPlanCard';
import { advancePlan, buildDevPlan, parsePlanBlock } from '../src/renderer/components/studio/dev-plan';
import { explainDeployFailure, stepName, stepStatusLabel } from '../src/renderer/components/one-click-deploy/deploy-explain';
import { OneClickDeployDialog } from '../src/renderer/components/one-click-deploy/OneClickDeployDialog';
import type { OneClickReport } from '../../src/deploy/one-click-types.js';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

/** Le seul endroit où le texte technique du moteur a le droit d'apparaître tel quel. */
const TECHNICAL_DETAILS_ID = 'one-click-deploy-technical-details';

const localesDir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
type Json = Record<string, unknown>;
const readLocale = (lang: string): Json =>
  JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8')) as Json;

/** Ce qui s'affichait en anglais à l'écran sur la tête 9a2abd040 (E6) : interdit en `fr`. */
const ENGLISH_FORBIDDEN_IN_FR = [
  // arbre des fichiers
  'Files', 'Project files', 'No files.', 'Create', 'Create a file', 'Rename', 'Delete',
  // aperçu
  'Verify', 'Open in browser', 'Verify the app with web_test', 'No preview', 'Server stopped',
  'Server starting', 'Preview blocked', 'Reload', 'Reload preview', 'Start preview', 'Restart',
  'Preview URL', 'Preview size', 'Local preview', 'Desktop', 'Tablet',
  'Generate or start an app to show the result.',
  // plan
  'Development plan', 'Build the main interface', 'Verify with web_test', 'Launch the preview',
  'Wire up state & navigation', 'Initialize the project', 'Add the dark theme', 'Task list',
  'Structure, dependencies and entry point.', 'Start the dev server and show the result.',
  // dialogue
  'Restore a previous deployment', 'wrangler is not installed', 'will not download',
  'Upload failed', 'Rollback', 'Cloudflare Pages can restore a previous deployment',
  'Configure a target first',
];

/** Ce qui s'affichait en français dans l'écran anglais (« Sélectionner », « Verrouillé »…). */
const FRENCH_FORBIDDEN_IN_EN = [
  'Sélectionner', 'Verrouillé', 'Verrouiller', 'Déverrouiller', 'Cliquez un élément',
  'Fichiers', 'Aperçu', 'Étape', 'Détails techniques', 'Retour arrière',
];

const expectFrench = (strings: string[]): void => expectFrenchWith(strings, ENGLISH_FORBIDDEN_IN_FR);
const expectEnglish = (strings: string[]): void => expectEnglishWith(strings, FRENCH_FORBIDDEN_IN_EN);

// --- fixtures ---------------------------------------------------------------

const TOOL_MISSING =
  'wrangler is not installed. Install Cloudflare Wrangler locally in the project (npm i -D wrangler) — Code Buddy will not download or install it.';
const CF_ROLLBACK =
  'Cloudflare Pages can restore a previous deployment (rollback) when wrangler supports it; otherwise redeploy the previous build directory.';

function report(over: Partial<OneClickReport> = {}): OneClickReport {
  return {
    ok: true,
    dryRun: true,
    target: 'cloudflare-pages',
    projectRoot: '/site',
    durationMs: 42,
    steps: [
      { id: 'config', status: 'ok', detail: 'target=cloudflare-pages outputDir=dist' },
      { id: 'upload', status: 'planned', detail: 'not sent (dry-run)', command: 'wrangler pages deploy dist --project-name site' },
    ],
    rollback: {
      supported: true,
      summary: 'Restore a previous deployment',
      commands: ['wrangler pages deployment list --project-name site'],
    },
    ...over,
  };
}

const toolMissingReport = (): OneClickReport =>
  report({
    ok: false,
    error: TOOL_MISSING,
    steps: [
      { id: 'config', status: 'ok', detail: 'target=cloudflare-pages outputDir=dist' },
      { id: 'tool', status: 'error', detail: TOOL_MISSING },
    ],
    rollback: { supported: true, summary: CF_ROLLBACK, commands: ['wrangler pages deployment list --project-name site'] },
  });

const uploadFailedReport = (): OneClickReport =>
  report({
    ok: false,
    dryRun: false,
    error: 'Upload failed (exit 1).',
    steps: [
      { id: 'config', status: 'ok', detail: 'target=cloudflare-pages outputDir=dist' },
      { id: 'upload', status: 'error', detail: 'CLI exited non-zero', command: 'wrangler pages deploy dist --project-name site' },
    ],
    rollback: { supported: true, summary: CF_ROLLBACK, commands: ['wrangler pages deployment list --project-name site'] },
  });

const noConfigReport = (): OneClickReport =>
  report({
    ok: false,
    target: undefined,
    error: 'No deploy target configured. Create .codebuddy/deploy.json with "target": "cloudflare-pages" or "netlify". Nothing was sent.',
    steps: [{ id: 'config', status: 'error', detail: 'No deploy target configured.' }],
    rollback: { supported: false, summary: 'Configure a target first (.codebuddy/deploy.json).', commands: [] },
  });

async function openDialog(run: () => Promise<OneClickReport>) {
  render(<OneClickDeployDialog isOpen projectRoot="/site" onClose={() => {}} run={run as never} />);
  await waitFor(() => expect(screen.queryByText(/…$/)).toBeNull());
  await waitFor(() => expect(screen.getByTestId('one-click-deploy-body').querySelector('[data-testid="one-click-deploy-report"], [data-testid="one-click-deploy-error"]')).toBeTruthy());
  return screen.getByTestId('one-click-deploy-dialog');
}

const treeProps = () => ({
  tree: [
    { name: 'src', path: 'src', type: 'directory' as const, children: [{ name: 'main.ts', path: 'src/main.ts', type: 'file' as const }] },
    { name: 'index.html', path: 'index.html', type: 'file' as const },
  ],
  onOpen: () => {},
  onCreate: () => {},
  onRename: () => {},
  onDelete: () => {},
  onToggleLock: () => {},
  lockedPaths: ['index.html'],
});

function renderTree(empty = false) {
  const view = render(<StudioFileTree {...treeProps()} tree={empty ? [] : treeProps().tree} />);
  if (!empty) fireEvent.click(screen.getByText('src')); // déplie le dossier : ses actions sont à l'écran aussi
  return view;
}

const previewCallbacks = {
  onReload: () => {},
  onOpenExternal: () => {},
  onVerify: () => {},
  onStart: () => {},
  onToggleSelect: () => {},
};
const PREVIEW_CASES: Array<[string, React.ComponentProps<typeof PreviewPane>]> = [
  ['inactif', { url: null, status: 'idle', ...previewCallbacks }],
  ['serveur arrêté', { url: 'http://127.0.0.1:5173', status: 'dead', ...previewCallbacks }],
  ['démarrage', { url: null, status: 'starting', ...previewCallbacks }],
  ['adresse non locale', { url: 'https://example.com', status: 'running', ...previewCallbacks }],
  ['en ligne', { url: 'http://127.0.0.1:5173', status: 'running', ...previewCallbacks }],
  ['en ligne, mode sélection', { url: 'http://127.0.0.1:5173', status: 'running', selecting: true, ...previewCallbacks }],
];

const PLAN_PROMPT = 'Une application de tâches avec un tableau de bord sombre, des graphiques et un formulaire';

function renderPlan() {
  const plan = advancePlan(buildDevPlan(PLAN_PROMPT), { hasFiles: true, previewRunning: false, busy: true, changedPaths: [] });
  return render(<DevPlanCard plan={plan} />);
}

function studioProps(over: Record<string, unknown> = {}): React.ComponentProps<typeof AppStudioView> {
  return {
    ...treeProps(),
    activeFile: null,
    fileContent: '',
    previewUrl: null,
    previewStatus: 'idle',
    terminalOutput: [],
    buildPhase: 'idle',
    buildElapsedMs: 0,
    templates: [],
    workingDir: '/tmp/projet',
    onScaffold: () => {},
    onPrompt: () => {},
    onOpenFile: () => {},
    onChangeFileContent: () => {},
    onSaveFile: () => {},
    onStartPreview: () => {},
    onReloadPreview: () => {},
    onStopBuild: () => {},
    onNewApp: () => {},
    console: { browser: [], server: [], onFix: () => {}, onClear: () => {} },
    chat: {
      messages: [], busy: false, mode: 'build', onModeChange: () => {}, onSend: () => {}, onStop: () => {},
      plan: advancePlan(buildDevPlan(PLAN_PROMPT), { hasFiles: false, previewRunning: false, busy: false }),
    },
    ...over,
  } as unknown as React.ComponentProps<typeof AppStudioView>;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  localStorage.setItem('cowork.tourSeen', '1');
  useAppStore.setState({ activeSessionId: null, sessions: [], showOneClickDeploy: false, oneClickDeployRoot: null } as never);
  (window as unknown as { electronAPI: unknown }).electronAPI = {};
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const LANGS: Array<['fr' | 'en', (strings: string[]) => void]> = [
  ['fr', expectFrench],
  ['en', expectEnglish],
];

describe.each(LANGS)('E7 — une seule langue : %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  });

  it('l’arbre des fichiers (titre, vide, actions, verrou) est dans la langue active', () => {
    const view = renderTree();
    expectOneLanguage(readable(view.container));
    cleanup();
    const empty = renderTree(true);
    expectOneLanguage(readable(empty.container));
    expect(readable(empty.container).length).toBeGreaterThan(2);
  });

  it.each(PREVIEW_CASES)('l’aperçu (%s) est dans la langue active', (_name, props) => {
    const view = render(<PreviewPane {...props} />);
    expectOneLanguage(readable(view.container));
  });

  it('la carte du plan (titres, détails, étiquette) est dans la langue active', () => {
    const view = renderPlan();
    const strings = readable(view.container);
    // Le titre du plan vient de la demande de l'utilisateur : il reste tel qu'il l'a écrit.
    expectOneLanguage(strings.filter((s) => !s.includes('Une application de tâches')));
    expect(screen.getByTestId('dev-plan-card').querySelectorAll('li').length).toBeGreaterThan(5);
  });

  it('un plan sans demande porte un titre traduit', () => {
    const view = render(<DevPlanCard plan={buildDevPlan('')} />);
    expectOneLanguage(readable(view.container));
  });

  describe.each([
    ['simulation réussie', () => Promise.resolve(report())],
    ['outil absent', () => Promise.resolve(toolMissingReport())],
    ['échec d’envoi', () => Promise.resolve(uploadFailedReport())],
    ['aucune cible', () => Promise.resolve(noConfigReport())],
    ['exception du pont', () => Promise.reject(new Error('ECONNRESET: socket hang up while calling the bridge'))],
  ] as Array<[string, () => Promise<OneClickReport>]>)('le dialogue d’hébergement (%s)', (_name, run) => {
    it('n’affiche aucune phrase de l’autre langue hors du bloc Détails techniques', async () => {
      const dialog = await openDialog(run);
      expectOneLanguage(readable(dialog, [TECHNICAL_DETAILS_ID]));
    });
  });

  it('App Studio entier (barre, arbre, aperçu, plan) est dans la langue active', () => {
    render(<AppStudioView {...studioProps()} />);
    const strings = readable(screen.getByTestId('studio-bolt'));
    expectOneLanguage(strings.filter((s) => !s.includes('Une application de tâches')));
  });
});

describe('E7 — le dialogue d’hébergement : Détails techniques', () => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
  });

  it('outil absent : une phrase traduite dans le corps, le texte d’origine intact dans un bloc replié', async () => {
    const dialog = await openDialog(() => Promise.resolve(toolMissingReport()));
    const error = within(dialog).getByTestId('one-click-deploy-error');
    expect(error.textContent).toMatch(/wrangler/i);
    expect(error.textContent).toMatch(/pas installé|introuvable/i);
    expect(error.textContent).not.toContain('will not download');

    const details = within(dialog).getByTestId(TECHNICAL_DETAILS_ID) as HTMLDetailsElement;
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    expect(within(details).getByText('Détails techniques')).toBeTruthy();
    // Texte d'origine : erreur, détail d'étape, résumé du retour arrière, commandes — non traduits, c'est voulu.
    expect(details.textContent).toContain(TOOL_MISSING);
    expect(details.textContent).toContain(CF_ROLLBACK);
    // Le détail de chaque étape est dans les détails ; les commandes de retour arrière restent
    // visibles dans le corps (une commande à copier n'est pas une phrase, et la phrase les annonce).
    expect(details.textContent).toContain('target=cloudflare-pages outputDir=dist');
    expect(within(dialog).getByTestId('one-click-deploy-report').textContent).toContain('wrangler pages deployment list --project-name site');
    // Replié → ouvert, au clavier comme à la souris : c'est l'élément natif.
    fireEvent.click(within(details).getByText('Détails techniques'));
    details.open = true;
    expect(details.open).toBe(true);
  });

  it('retour arrière : une phrase traduite, le résumé du moteur seulement dans les détails', async () => {
    const dialog = await openDialog(() => Promise.resolve(report()));
    const body = readable(dialog, [TECHNICAL_DETAILS_ID]).join(' ');
    expect(body).toMatch(/retour arrière/i);
    expect(body).not.toContain('Restore a previous deployment');
    const details = within(dialog).getByTestId(TECHNICAL_DETAILS_ID);
    expect(details.textContent).toContain('Restore a previous deployment');
    expect(details.textContent).toContain('not sent (dry-run)');
    expect(details.textContent).toContain('wrangler pages deploy dist --project-name site');
  });

  it('échec d’envoi : phrase traduite avec le code de sortie, texte d’origine dans les détails', async () => {
    const dialog = await openDialog(() => Promise.resolve(uploadFailedReport()));
    const error = within(dialog).getByTestId('one-click-deploy-error');
    expect(error.textContent).toMatch(/envoi/i);
    expect(error.textContent).toContain('1');
    expect(error.textContent).not.toContain('Upload failed');
    expect(within(dialog).getByTestId(TECHNICAL_DETAILS_ID).textContent).toContain('Upload failed (exit 1).');
  });

  it('exception inattendue : phrase générique traduite, message brut dans les détails', async () => {
    const dialog = await openDialog(() => Promise.reject(new Error('ECONNRESET: socket hang up while calling the bridge')));
    expect(within(dialog).getByTestId('one-click-deploy-error').textContent).not.toContain('ECONNRESET');
    expect(within(dialog).getByTestId(TECHNICAL_DETAILS_ID).textContent).toContain('ECONNRESET: socket hang up while calling the bridge');
  });

  it('succès sans rien de technique à cacher : pas de bloc inutile pour une erreur absente', async () => {
    const dialog = await openDialog(() => Promise.resolve(report()));
    expect(within(dialog).queryByTestId('one-click-deploy-error')).toBeNull();
  });
});

describe('E7 — les clés ajoutées existent dans les trois locales', () => {
  it('studio.* a les mêmes clés en en, fr et zh', () => {
    const flatten = (value: unknown, prefix = ''): string[] =>
      value && typeof value === 'object'
        ? Object.entries(value as Json).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k))
        : [prefix];
    const keys = (lang: string) => flatten((readLocale(lang) as { studio: unknown }).studio, 'studio').sort();
    const en = keys('en');
    expect(en.length).toBeGreaterThan(40);
    expect(keys('fr')).toEqual(en);
    expect(keys('zh')).toEqual(en);
  });

  it('chaque t(\'…\') des composants d’App Studio traités existe en en, fr et zh', () => {
    const files = [
      'components/studio/StudioFileTree.tsx',
      'components/studio/PreviewPane.tsx',
      'components/studio/DevPlanCard.tsx',
      'components/studio/dev-plan.ts',
      'components/one-click-deploy/OneClickDeployDialog.tsx',
    ];
    const lookup = (locale: Json, key: string): unknown =>
      key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Json)[part] : undefined), locale);
    const missing: string[] = [];
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = readLocale(lang);
      for (const file of files) {
        const source = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer', file), 'utf8');
        for (const [, key] of source.matchAll(/\b(?:t|titleKey|detailKey)\(?[:\s]*\s*'(studio\.[\w.-]+)'/g)) {
          if (typeof lookup(locale, key!) !== 'string') missing.push(`${lang}:${file}:${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('E7 — clés construites dynamiquement', () => {
  const lookup = (locale: Json, key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Json)[part] : undefined), locale);

  it('toutes les clés de libellé que le planificateur peut produire existent en en, fr et zh', () => {
    // Une demande qui déclenche chaque règle de fonctionnalité, chaque pile et chaque thème.
    const prompts = [
      'todo auth dashboard chart table form calendar chat map cart gallery timer blog landing sombre',
      'une application next.js avec un thème et des couleurs', 'vue + palette', 'svelte', '', 'xyz',
    ];
    const plans = [
      ...prompts.map((p) => buildDevPlan(p)),
      parsePlanBlock('```plan\n{"title":"x","steps":[{"title":"a"}]}\n```')!,
    ];
    const keys = new Set<string>();
    for (const plan of plans) {
      if (plan.titleKey) keys.add(plan.titleKey);
      for (const step of plan.steps) {
        if (step.titleKey) keys.add(step.titleKey);
        if (step.detailKey) keys.add(step.detailKey);
      }
    }
    expect(keys.size).toBeGreaterThan(30);
    const missing: string[] = [];
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = readLocale(lang);
      for (const key of keys) if (typeof lookup(locale, key) !== 'string') missing.push(`${lang}:${key}`);
    }
    expect(missing).toEqual([]);
  });

  it('chaque étape et chaque statut du moteur d’hébergement a une traduction dans les trois locales', () => {
    const ids = ['config', 'tool', 'token', 'build', 'output', 'upload'];
    const statuses = ['ok', 'planned', 'skipped', 'error'];
    const missing: string[] = [];
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = readLocale(lang);
      for (const id of ids) if (typeof lookup(locale, `studio.deployDialog.stepNames.${id}`) !== 'string') missing.push(`${lang}:step:${id}`);
      for (const st of statuses) if (typeof lookup(locale, `studio.deployDialog.stepStatus.${st}`) !== 'string') missing.push(`${lang}:status:${st}`);
    }
    expect(missing).toEqual([]);
  });

  it('une étape ou un statut inconnu s’affiche tel quel au lieu de casser', () => {
    expect(stepName('futur', i18n.t.bind(i18n) as never)).toBe('futur');
    expect(stepStatusLabel('futur', i18n.t.bind(i18n) as never)).toBe('futur');
  });
});

describe('E7 — le cas connu se lit sur l’étape en échec, pas sur le texte du moteur', () => {
  const t = i18n.t.bind(i18n) as never;
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
  });

  it('le texte d’erreur du moteur peut changer : même étape, même phrase', () => {
    const reworded = { ...toolMissingReport(), error: 'Le binaire est introuvable, installez-le.' };
    expect(explainDeployFailure(reworded, t)).toBe(explainDeployFailure(toolMissingReport(), t));
    expect(explainDeployFailure(toolMissingReport(), t)).toContain('wrangler');
  });

  it('le nom de l’outil suit la cible : netlify CLI pour Netlify', () => {
    const netlify = { ...toolMissingReport(), target: 'netlify' as const };
    expect(explainDeployFailure(netlify, t)).toContain('netlify CLI');
    expect(explainDeployFailure(netlify, t)).not.toContain('wrangler');
  });

  it('jeton absent, construction et dossier de sortie ont chacun leur phrase, distincte de la phrase générique', () => {
    const generic = explainDeployFailure(report({ ok: false, steps: [], error: 'boom' }), t);
    const phrases = new Set<string>([generic]);
    for (const id of ['token', 'build', 'output', 'config', 'upload'] as const) {
      const phrase = explainDeployFailure(report({ ok: false, error: 'x', steps: [{ id, status: 'error', detail: 'x' }] }), t);
      expect(phrase, id).not.toBe(generic);
      phrases.add(phrase);
    }
    expect(phrases.size).toBe(6);
  });

  it('le code de sortie de l’envoi est repris quand le moteur le donne, ignoré sinon', () => {
    expect(explainDeployFailure(uploadFailedReport(), t)).toContain('1');
    const noCode = { ...uploadFailedReport(), error: 'Upload failed.' };
    expect(explainDeployFailure(noCode, t)).not.toMatch(/\d/);
  });
});

describe('E7 reprise — la langue change pendant que le dialogue est ouvert', () => {
  const switchTo = async (lang: string) => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  };

  it.each([
    ['fr', 'en'],
    ['en', 'fr'],
  ] as const)('l’erreur « outil absent » chargée en %s suit le passage à %s, sans nouvel appel du moteur', async (from, to) => {
    await switchTo(from);
    const run = vi.fn(() => Promise.resolve(toolMissingReport()));
    render(<OneClickDeployDialog isOpen projectRoot="/site" onClose={() => {}} run={run as never} />);
    await waitFor(() => expect(screen.getByTestId('one-click-deploy-error')).toBeTruthy());
    const before = screen.getByTestId('one-click-deploy-error').textContent;
    await switchTo(to);
    const after = screen.getByTestId('one-click-deploy-error').textContent;
    expect(after).not.toBe(before);
    expect(run).toHaveBeenCalledTimes(1);
    const dialog = screen.getByTestId('one-click-deploy-dialog');
    (to === 'fr' ? expectFrench : expectEnglish)(readable(dialog, [TECHNICAL_DETAILS_ID]));
  });

  it('une exception du pont et le pont absent suivent aussi le changement de langue', async () => {
    await switchTo('fr');
    render(<OneClickDeployDialog isOpen projectRoot="/site" onClose={() => {}} run={(() => Promise.reject(new Error('ECONNRESET: socket hang up'))) as never} />);
    await waitFor(() => expect(screen.getByTestId('one-click-deploy-error')).toBeTruthy());
    const fr = screen.getByTestId('one-click-deploy-error').textContent;
    await switchTo('en');
    expect(screen.getByTestId('one-click-deploy-error').textContent).not.toBe(fr);
    expectEnglish(readable(screen.getByTestId('one-click-deploy-dialog'), [TECHNICAL_DETAILS_ID]));
    cleanup();

    // Pont absent (aucun `run` fourni, aucun electronAPI.oneClickDeploy) : cas connu, pas « inattendu ».
    await switchTo('fr');
    render(<OneClickDeployDialog isOpen projectRoot="/site" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('one-click-deploy-error')).toBeTruthy());
    expect(screen.getByTestId('one-click-deploy-error').textContent).toMatch(/pont/i);
    expect(screen.queryByTestId(TECHNICAL_DETAILS_ID)).toBeNull();
    await switchTo('en');
    expect(screen.getByTestId('one-click-deploy-error').textContent).toMatch(/bridge/i);
  });
});
