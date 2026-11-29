/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E6 — « Hiérarchie des actions d'App Studio ».
 *
 * - un bouton primaire « Publier… » ouvre un menu de 4 entrées (archive zip,
 *   dossier du site, hébergeur, GitHub) ; les quatre anciens boutons de la barre
 *   ont disparu ;
 * - « simulation » est écrit dans le CORPS du dialogue de déploiement ;
 * - un seul « Arrêter le serveur », distinct de l'arrêt de l'agent dans le champ ;
 * - « Serveur en ligne depuis 46 s » remplace la tuile « Duration » ;
 * - une erreur réseau devient une phrase suivie d'une action (« Vérifier le modèle ») ;
 * - l'export affiche son succès ou son échec.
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
import { BuildStatusStrip } from '../src/renderer/components/studio/BuildStatusStrip';
import { StudioChatPanel } from '../src/renderer/components/studio-iterate/StudioChatPanel';
import { OneClickDeployDialog } from '../src/renderer/components/one-click-deploy/OneClickDeployDialog';
import { explainStudioError } from '../src/renderer/components/studio/studio-error-model';
import { sessionToStudioMessages } from '../src/renderer/components/studio/studio-chat-adapter';
import type { OneClickReport } from '../../src/deploy/one-click-types.js';

type Api = Record<string, unknown>;
const setApi = (api: Api) => {
  (window as unknown as { electronAPI: Api }).electronAPI = api;
};

function studioProps(over: Record<string, unknown> = {}): React.ComponentProps<typeof AppStudioView> {
  return {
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
    chat: { messages: [], busy: false, mode: 'build', onModeChange: () => {}, onSend: () => {}, onStop: () => {} },
    ...over,
  } as unknown as React.ComponentProps<typeof AppStudioView>;
}

function report(over: Partial<OneClickReport> = {}): OneClickReport {
  return {
    ok: true,
    dryRun: true,
    target: 'cloudflare-pages',
    projectRoot: '/site',
    durationMs: 42,
    steps: [{ id: 'config', status: 'ok', detail: 'target=cloudflare-pages outputDir=dist' }],
    rollback: { supported: true, summary: 'Restore a previous deployment', commands: ['wrangler pages deployment list'] },
    ...over,
  };
}

const localesDir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
const readLocale = (lang: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8')) as Record<string, unknown>;

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

beforeEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('fr');
  });
  useAppStore.setState({ activeSessionId: null, sessions: [], showOneClickDeploy: false, oneClickDeployRoot: null } as never);
  setApi({});
});

afterEach(cleanup);

afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('E6 — le menu Publier', () => {
  it('remplace les quatre boutons par « Publier… » et ouvre un menu de 4 entrées', () => {
    render(<AppStudioView {...studioProps()} />);
    // Plus aucun des quatre anciens boutons dans la barre.
    for (const id of ['studio-export-zip', 'studio-export-site', 'studio-deploy', 'studio-github-push']) {
      expect(screen.queryByTestId(id), `${id} ne doit plus être dans la barre`).toBeNull();
    }
    const publish = screen.getByRole('button', { name: /^Publier…/ });
    expect(publish.getAttribute('aria-haspopup')).toBe('menu');
    expect(publish.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(publish);
    const menu = screen.getByRole('menu');
    expect(publish.getAttribute('aria-expanded')).toBe('true');
    const items = within(menu).getAllByRole('menuitem');
    expect(items).toHaveLength(4);
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Archive zip'),
      expect.stringContaining('Dossier du site'),
      expect.stringContaining('Hébergeur (essai puis envoi)'),
      expect.stringContaining('GitHub'),
    ]);
    // Échap referme le menu et rend le focus au bouton.
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(publish);
  });

  it('« Hébergeur » ouvre le dialogue de déploiement sur le dossier du projet', () => {
    render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-deploy'));
    expect(useAppStore.getState().showOneClickDeploy).toBe(true);
    expect(useAppStore.getState().oneClickDeployRoot).toBe('/tmp/projet');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('l’archive zip affiche son succès, avec le chemin enregistré', async () => {
    const exportZip = vi.fn(async () => ({ ok: true, savedTo: '/tmp/export/projet.zip' }));
    setApi({ studio: { exportZip } });
    render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-export-zip'));
    const banner = await screen.findByTestId('studio-export-result');
    expect(exportZip).toHaveBeenCalledWith('/tmp/projet');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('Archive enregistrée');
    expect(banner.textContent).toContain('/tmp/export/projet.zip');
  });

  it('l’archive zip affiche son échec, tel que le rapporte le processus principal', async () => {
    setApi({ studio: { exportZip: vi.fn(async () => ({ ok: false, error: 'Export annulé : un secret du projet figure en clair dans config.js.' })) } });
    render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-export-zip'));
    const banner = await screen.findByTestId('studio-export-result');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('L’archive n’a pas pu être créée');
    expect(banner.textContent).toContain('un secret du projet figure en clair dans config.js');
  });

  it('une exception du pont est aussi affichée, et une annulation ne montre rien', async () => {
    const exportZip = vi.fn(async () => ({ ok: false, canceled: true }));
    setApi({ studio: { exportZip } });
    render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-export-zip'));
    await waitFor(() => expect(exportZip).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('studio-export-result')).toBeNull();

    exportZip.mockImplementationOnce(async () => {
      throw new Error('EACCES');
    });
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-export-zip'));
    const banner = await screen.findByTestId('studio-export-result');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('EACCES');
  });

  it('GitHub appelle l’envoi existant sur le dossier du projet et garde son bandeau', async () => {
    const push = vi.fn(async () => ({ ok: true, data: { mode: 'pushed', url: 'https://github.com/demo/projet', log: '' } }));
    setApi({ studio: { github: { push } } });
    render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-github-push'));
    const banner = await screen.findByTestId('studio-github-result');
    expect(push).toHaveBeenCalledWith({ root: '/tmp/projet' });
    expect(banner.textContent).toContain('https://github.com/demo/projet');
  });

  it('le clavier parcourt les entrées (flèches, Début, Fin) et sans dossier de projet aucune ne part', () => {
    const view = render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    const menu = screen.getByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(items[3]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[3]);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
    view.unmount();

    render(<AppStudioView {...studioProps({ workingDir: undefined })} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    for (const item of within(screen.getByRole('menu')).getAllByRole('menuitem')) {
      expect((item as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('le dossier du site affiche son succès avec le même bandeau', async () => {
    setApi({ studio: { exportSite: vi.fn(async () => ({ ok: true, data: { kind: 'build', files: 12, savedTo: '/tmp/site' } })) } });
    render(<AppStudioView {...studioProps()} />);
    fireEvent.click(screen.getByRole('button', { name: /^Publier…/ }));
    fireEvent.click(screen.getByTestId('studio-export-site'));
    const banner = await screen.findByTestId('studio-export-result');
    expect(banner.textContent).toContain('Site construit exporté (12 fichiers)');
    expect(banner.textContent).toContain('/tmp/site');
  });
});

describe('E6 — « simulation » dans le corps du dialogue de déploiement', () => {
  it('le corps l’écrit avant même le premier résultat, et le titre ne suffit pas', async () => {
    let release: (value: OneClickReport) => void = () => {};
    const run = vi.fn(() => new Promise<OneClickReport>((resolve) => { release = resolve; }));
    render(<OneClickDeployDialog isOpen projectRoot="/site" onClose={() => {}} run={run} />);
    const body = screen.getByTestId('one-click-deploy-body');
    expect(within(body).getByText(/simulation/i)).toBeTruthy();
    expect(screen.getByRole('heading').textContent?.toLowerCase()).not.toContain('simulation');
    await act(async () => release(report()));
    await waitFor(() => expect(screen.getByTestId('one-click-deploy-report')).toBeTruthy());
    expect(screen.getByTestId('one-click-deploy-report').textContent).toMatch(/simulation/);
    expect(body.textContent).toMatch(/Étape 1 sur 2/);
  });

  it('est écrit dans une seule langue, et l’envoi réel passe à l’étape 2', async () => {
    const run = vi.fn(async (input: { apply?: boolean }) => report({ dryRun: !input.apply }));
    render(<OneClickDeployDialog isOpen projectRoot="/site" onClose={() => {}} run={run} />);
    await waitFor(() => expect(screen.getByTestId('one-click-deploy-report')).toBeTruthy());
    // E7 : l'ancien garde-fou ne cherchait que /Deploy|Close|Preparing/ alors que la fixture
    // contient « Restore a previous deployment » (contre-revue E6). On lit maintenant le corps
    // SANS le bloc « Détails techniques », seul endroit où le texte du moteur reste tel quel.
    const clone = screen.getByTestId('one-click-deploy-dialog').cloneNode(true) as HTMLElement;
    clone.querySelectorAll('[data-testid="one-click-deploy-technical-details"]').forEach((n) => n.remove());
    const text = clone.textContent ?? '';
    expect(text).not.toMatch(/Deploy|Close|Preparing/);
    expect(text).not.toMatch(/Restore a previous deployment|Rollback|\b(the|not|can|with|will)\b/i);
    expect(screen.getByTestId('one-click-deploy-technical-details').textContent).toContain('Restore a previous deployment');
    expect(screen.getAllByRole('button', { name: 'Fermer' }).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('one-click-deploy-apply'));
    await waitFor(() => expect(screen.getByTestId('one-click-deploy-body').textContent).toMatch(/Étape 2 sur 2/));
    expect(screen.getByTestId('one-click-deploy-report').textContent).toMatch(/envoi/);
  });
});

describe('E6 — la barre d’état du serveur', () => {
  const strip = (props: Partial<React.ComponentProps<typeof BuildStatusStrip>> = {}) =>
    render(<BuildStatusStrip phase="running" elapsedMs={46_000} onStop={() => {}} {...props} />);

  it('écrit « Serveur en ligne depuis 46 s » à la place de la tuile « Duration »', () => {
    strip();
    const status = screen.getByTestId('build-status-strip');
    expect(status.textContent).toContain('Serveur en ligne depuis 46 s');
    expect(status.textContent).not.toMatch(/Duration|Durée/);
    expect(screen.getByTestId('build-elapsed').textContent).toBe('Serveur en ligne depuis 46 s');
  });

  it('écrit les minutes, et une durée de démarrage sans prétendre que le serveur est en ligne', () => {
    const view = strip({ elapsedMs: 62_000 });
    expect(screen.getByTestId('build-elapsed').textContent).toBe('Serveur en ligne depuis 1 min 02 s');
    view.rerender(<BuildStatusStrip phase="starting" elapsedMs={9_000} onStop={() => {}} />);
    expect(screen.getByTestId('build-elapsed').textContent).toBe('En cours depuis 9 s');
    view.rerender(<BuildStatusStrip phase="idle" elapsedMs={0} onStop={() => {}} />);
    expect(screen.queryByTestId('build-elapsed')).toBeNull();
  });

  it('« Arrêter le serveur » : actif seulement quand le serveur tourne, et appelle onStop', () => {
    const onStop = vi.fn();
    const view = strip({ onStop });
    const stop = screen.getByRole('button', { name: 'Arrêter le serveur' }) as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    view.rerender(<BuildStatusStrip phase="idle" elapsedMs={0} onStop={onStop} />);
    expect((screen.getByRole('button', { name: 'Arrêter le serveur' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('est écrite dans une seule langue, y compris le problème d’aperçu', () => {
    // Reprise 6 : la barre reçoit des CAS (erreur, genres de problème) et écrit les phrases au rendu.
    strip({ phase: 'error', error: { kind: 'installExit', code: 1 }, problem: { kinds: ['blank'], raw: 'blank: The page renders nothing' }, onFix: () => {} });
    const text = screen.getByTestId('build-status-strip').textContent ?? '';
    expect(text).toContain('Erreur');
    expect(text).toContain('npm install s’est terminé avec le code 1');
    expect(text).toContain('Aperçu cassé : page vide');
    expect(text).toContain('Corriger');
    expect(text).not.toMatch(/Stop|Ready|Online|No active build/);
  });

  it('dans App Studio : un seul « Arrêter le serveur », et l’arrêt de l’agent est nommé autrement', () => {
    const view = render(<AppStudioView {...studioProps({ buildPhase: 'running', buildElapsedMs: 46_000, chat: { messages: [], busy: true, mode: 'build', onModeChange: () => {}, onSend: () => {}, onStop: () => {} } })} />);
    expect(screen.getAllByRole('button', { name: 'Arrêter le serveur' })).toHaveLength(1);
    const agentStop = screen.getByTestId('studio-agent-stop');
    expect(agentStop.textContent).toContain('Arrêter l’agent');
    expect(agentStop.textContent).not.toContain('serveur');
    view.unmount();
  });
});

describe('E6 — les erreurs réseau deviennent une phrase suivie d’une action', () => {
  it('classe les erreurs vues en vrai, sans toucher à une réponse ordinaire', () => {
    expect(explainStudioError('CodeBuddy API error: fetch failed')?.kind).toBe('network');
    expect(explainStudioError('Sorry, I encountered an error: CodeBuddy API error: Connection error.')?.kind).toBe('network');
    expect(explainStudioError('**Error**: 网络连接中断（fetch failed），可能是代理/网关不稳定，SDK 将自动重试。')?.kind).toBe('network');
    expect(explainStudioError('**Error**: connect ECONNREFUSED 127.0.0.1:11434')?.kind).toBe('network');
    expect(explainStudioError('CodeBuddy API error: 401 Incorrect API key provided')?.kind).toBe('auth');
    expect(explainStudioError('CodeBuddy API error: 429 Rate limit reached')?.kind).toBe('rate-limit');
    expect(explainStudioError('CodeBuddy API error: 503 Service Unavailable')?.kind).toBe('server');
    // Une réponse ordinaire qui parle de fetch n'est pas une erreur.
    expect(explainStudioError('Le code appelle fetch ; si « fetch failed » apparaît, vérifiez l’URL.')).toBeNull();
    expect(explainStudioError('Voici votre page mise à jour.')).toBeNull();
    // Le texte d'origine reste disponible.
    expect(explainStudioError('CodeBuddy API error: fetch failed')?.raw).toBe('CodeBuddy API error: fetch failed');
  });

  it('l’adaptateur marque le message d’erreur et laisse les autres inchangés', () => {
    const messages = sessionToStudioMessages([
      { id: '1', role: 'user', content: [{ type: 'text', text: 'Ajoute un pied de page.' }] },
      { id: '2', role: 'assistant', content: [{ type: 'text', text: 'Sorry, I encountered an error: CodeBuddy API error: fetch failed' }] },
      { id: '3', role: 'assistant', content: [{ type: 'text', text: 'Voici la page.' }] },
    ]);
    expect(messages[0]).toEqual({ id: '1', role: 'user', text: 'Ajoute un pied de page.' });
    expect(messages[1]?.problem?.kind).toBe('network');
    expect(messages[2]).toEqual({ id: '3', role: 'assistant', text: 'Voici la page.' });
  });

  it('le panneau écrit la phrase, garde le texte brut en détail, et « Vérifier le modèle » ouvre la puce', () => {
    useAppStore.setState({ activeSessionId: 's1', sessions: [{ id: 's1', title: 'T', status: 'idle', model: 'gpt-4.1', mountedPaths: [], allowedTools: [], memoryEnabled: true, createdAt: 1, updatedAt: 2 } as never] } as never);
    setApi({});
    const messages = sessionToStudioMessages([
      { id: '2', role: 'assistant', content: [{ type: 'text', text: 'Sorry, I encountered an error: CodeBuddy API error: fetch failed' }] },
    ]);
    render(<StudioChatPanel messages={messages} />);
    const card = screen.getByTestId('studio-chat-error');
    expect(card.textContent).toContain('Impossible de joindre le modèle');
    expect(card.querySelector('details')?.textContent).toContain('CodeBuddy API error: fetch failed');
    // Le texte brut n'est plus affiché en clair dans la bulle.
    expect(screen.getByTestId('studio-chat').querySelector('p.whitespace-pre-wrap')).toBeNull();
    const chip = screen.getByTestId('model-chip');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(within(card).getByRole('button', { name: 'Vérifier le modèle' }));
    expect(screen.getByTestId('model-chip').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('model-chip-menu')).toBeTruthy();
  });
});

describe('E6 — les nouvelles clés existent dans les trois locales', () => {
  const KEYS = [
    'studio.publish', 'studio.publishMenu.zip', 'studio.publishMenu.site', 'studio.publishMenu.host', 'studio.publishMenu.github',
    'studio.zipExported', 'studio.zipFailed', 'studio.build.onlineSince', 'studio.build.stopServer', 'studio.build.phase.running',
    'studio.deployDialog.simulation', 'studio.deployDialog.step1', 'studio.deployDialog.step2',
    'studioChat.error.network', 'studioChat.error.checkModel', 'studioChat.error.details', 'studioChat.stop',
  ];
  const at = (tree: unknown, key: string): unknown => key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), tree);
  it.each(['fr', 'en', 'zh'])('%s', (lang) => {
    const locale = readLocale(lang);
    for (const key of KEYS) expect(typeof at(locale, key), `${lang}: ${key}`).toBe('string');
  });
});
