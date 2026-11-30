/**
 * App Studio orchestration hook.
 *
 * The integrator should pass the real preload-backed implementation from
 * `window.electronAPI.studio.*`. This hook imports no preload/global/store API;
 * no-op defaults keep it testable and renderable in isolation.
 *
 * @module renderer/components/studio/use-app-studio
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AppStudioViewProps } from './AppStudioView.js';
import type { BuildPhase } from './BuildStatusStrip.js';
import type { StudioScaffoldRequest } from './StudioComposer.js';
import { filterStudioTree, pickDefaultFile, type TreeNode } from './utils/file-tree-model.js';
import { detectDevCommand } from '../studio-iterate/studio-preview-model.js';
import { isStaticProject, isNpmProject, staticServePlan } from './static-project-model.js';
import { openTab, closeTab as closeTabModel, nextActiveAfterClose, type EditorTab } from './editor-tabs-model.js';
import type { AppStudioApis, CommandOutputEvent, StudioTemplateCard } from './studio-api.js';
import { listDeclaredDependencies } from './preview-health-model.js';
import { buildFailureDiagnostic, describeBuildFailure, type BuildFailure } from './build-errors.js';

export interface UseAppStudioOptions {
  apis?: Partial<AppStudioApis>;
  projectRoot?: string;
  devCommand?: string;
  devUrl?: string;
  /** Host platform (process.platform) — picks the static-serve python binary. */
  platform?: string;
  commandIdFactory?: () => string;
}

export interface AppStudioState {
  projectRoot: string;
  tree: TreeNode[];
  activeFile: string | null;
  fileContent: string;
  previewUrl: string | null;
  previewStatus: AppStudioViewProps['previewStatus'];
  terminalOutput: string[];
  buildPhase: BuildPhase;
  buildElapsedMs: number;
  /** Cas d'erreur de la barre d'état (phrase écrite au rendu, diagnostic d'origine conservé). */
  buildError: BuildFailure | null;
  templates: StudioTemplateCard[];
  busy: boolean;
  devPid: number | null;
}

export const DEFAULT_TEMPLATES: StudioTemplateCard[] = [
  {
    id: 'react-tailwind',
    label: 'React + Tailwind Studio',
    description: 'Styled Vite app with tokens, reusable components, and light/dark themes.',
  },
  { id: 'react-ts', label: 'React + TypeScript (bare)', description: 'Minimal Vite web app with React and TypeScript.' },
  { id: 'express-api', label: 'Express API', description: 'Node/Express API with a TypeScript structure.' },
  { id: 'node-cli', label: 'Node CLI', description: 'Node.js TypeScript CLI ready to compile.' },
  {
    id: 'expo-rn',
    label: 'Expo / React Native',
    description: 'Mobile app with tabs, list/detail, light/dark theme, and sample network fetch.',
  },
];

const noopResult = async (error = 'App Studio API not connected'): Promise<{ ok: false; error: string }> => ({ ok: false, error });

const NOOP_APIS: AppStudioApis = {
  devServer: {
    start: () => noopResult(),
    stop: () => noopResult(),
    status: () => noopResult(),
    logs: () => noopResult(),
  },
  files: {
    list: () => noopResult(),
    read: () => noopResult(),
    write: () => noopResult(),
    create: () => noopResult(),
    rename: () => noopResult(),
    delete: () => noopResult(),
  },
  commands: {
    run: () => noopResult(),
    runToEnd: () => noopResult(),
    kill: () => noopResult(),
  },
  scaffold: {
    list: async () => DEFAULT_TEMPLATES,
    generate: () => noopResult(),
  },
};

function mergeApis(apis?: Partial<AppStudioApis>): AppStudioApis {
  return {
    devServer: { ...NOOP_APIS.devServer, ...apis?.devServer },
    files: { ...NOOP_APIS.files, ...apis?.files },
    commands: { ...NOOP_APIS.commands, ...apis?.commands },
    scaffold: { ...NOOP_APIS.scaffold, ...apis?.scaffold },
  };
}

function defaultCommandId(): string {
  return `studio-${Date.now().toString(36)}`;
}

function terminalLine(event: CommandOutputEvent): string {
  if (event.stream === 'system') return event.line;
  return `[${event.stream}] ${event.line}`;
}

export function useAppStudio(options: UseAppStudioOptions = {}) {
  const { t } = useTranslation();
  const apis = useMemo(() => mergeApis(options.apis), [options.apis]);
  const [projectRoot, setProjectRoot] = useState(options.projectRoot ?? '');
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [openTabs, setOpenTabs] = useState<EditorTab[]>([]);
  const [fileContent, setFileContent] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewStatus, setPreviewStatus] = useState<AppStudioViewProps['previewStatus']>('idle');
  const [terminalOutput, setTerminalOutput] = useState<string[]>([]);
  const [buildPhase, setBuildPhase] = useState<BuildPhase>('idle');
  const [buildStartedAt, setBuildStartedAt] = useState<number | null>(null);
  const [buildElapsedMs, setBuildElapsedMs] = useState(0);
  const [buildError, setBuildError] = useState<BuildFailure | null>(null);
  const [templates, setTemplates] = useState<StudioTemplateCard[]>(DEFAULT_TEMPLATES);
  const [busy, setBusy] = useState(false);
  const [devPid, setDevPid] = useState<number | null>(null);
  const [, setLastPrompt] = useState('');

  const appendTerminal = useCallback((line: string) => {
    setTerminalOutput((current) => [...current.slice(-499), line]);
  }, []);

  const beginPhase = useCallback((phase: BuildPhase) => {
    setBuildPhase(phase);
    setBuildError(null);
    setBuildStartedAt(Date.now());
    setBuildElapsedMs(0);
  }, []);

  useEffect(() => {
    setProjectRoot(options.projectRoot ?? '');
  }, [options.projectRoot]);

  useEffect(() => {
    let cancelled = false;
    void apis.scaffold.list().then((nextTemplates) => {
      if (!cancelled && nextTemplates.length > 0) setTemplates(nextTemplates);
    });
    return () => {
      cancelled = true;
    };
  }, [apis]);

  useEffect(() => {
    const unsubscribe = apis.commands.onOutput?.((event) => appendTerminal(terminalLine(event)));
    return unsubscribe;
  }, [apis, appendTerminal]);

  useEffect(() => {
    if (buildStartedAt === null) return undefined;
    const update = () => setBuildElapsedMs(Date.now() - buildStartedAt);
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [buildStartedAt]);

  const refreshTree = useCallback(async (root = projectRoot) => {
    if (!root) return;
    const result = await apis.files.list(root);
    if (result.ok) {
      setTree(filterStudioTree(result.data));
    } else {
      setBuildError({ kind: 'listFailed', raw: result.error });
      appendTerminal(result.error);
    }
  }, [apis, appendTerminal, projectRoot]);

  // Load the file tree whenever the project root changes (AI-generated project,
  // opened folder) so the bolt.new-style workbench reflects the current project.
  useEffect(() => {
    if (projectRoot) void refreshTree(projectRoot);
  }, [projectRoot, refreshTree]);

  const scaffold = useCallback(async (request: StudioScaffoldRequest) => {
    if (!request.targetDir) {
      const failure: BuildFailure = { kind: 'noTarget' };
      setBuildError(failure);
      appendTerminal(describeBuildFailure(failure, t));
      return;
    }
    setBusy(true);
    beginPhase('scaffolding');
    const result = await apis.scaffold.generate({
      template: request.template,
      targetDir: request.targetDir,
      vars: request.vars,
      ...(request.designSystem ? { designSystem: request.designSystem } : {}),
    });
    if (result.ok) {
      const nextProjectRoot = result.data.projectDir;
      if (request.assetIds?.length) {
        const materialized = await window.electronAPI?.creativeAssets?.materialize({
          ids: request.assetIds,
          targetRoot: nextProjectRoot,
          stack: request.stack,
        });
        if (!materialized?.ok) appendTerminal(
            t('studio.iterate.log.assets', {
              error: materialized?.error ?? t('studio.iterate.log.assetsUnavailable', 'materialization unavailable'),
              defaultValue: 'Creative assets: {{error}}',
            }),
          );
      }
      setProjectRoot(nextProjectRoot);
      setActiveFile(null);
      setFileContent('');
      setPreviewUrl(null);
      setPreviewStatus('idle');
      appendTerminal(t('studio.iterate.log.projectCreated', { path: nextProjectRoot, defaultValue: 'Project created: {{path}}' }));
      beginPhase('installing');
      await refreshTree(nextProjectRoot);
      setBuildPhase('idle');
      setBuildStartedAt(null);
    } else {
      setBuildError({ kind: 'scaffoldFailed', raw: result.error });
      appendTerminal(result.error);
      setBuildPhase('error');
    }
    setBusy(false);
  }, [apis, appendTerminal, beginPhase, refreshTree, t]);

  const openFile = useCallback(async (path: string) => {
    if (!projectRoot) return;
    const result = await apis.files.read(projectRoot, path);
    if (result.ok) {
      setActiveFile(path);
      setOpenTabs((tabs) => openTab(tabs, path));
      setFileContent(result.data.content);
    } else {
      appendTerminal(result.error);
    }
  }, [apis, appendTerminal, projectRoot]);

  // Close an editor tab; if it was active, focus a neighbour (bolt.new tabs).
  const closeFileTab = useCallback((path: string) => {
    setOpenTabs((tabs) => {
      const nextActive = nextActiveAfterClose(tabs, path, activeFile);
      if (nextActive !== activeFile) {
        if (nextActive) void openFile(nextActive);
        else {
          setActiveFile(null);
          setFileContent('');
        }
      }
      return closeTabModel(tabs, path);
    });
  }, [activeFile, openFile]);

  const saveFile = useCallback(async () => {
    if (!projectRoot || !activeFile) return;
    const result = await apis.files.write(projectRoot, activeFile, fileContent);
    appendTerminal(result.ok ? t('studio.iterate.log.saved', { file: activeFile, defaultValue: 'Saved: {{file}}' }) : result.error);
  }, [activeFile, apis, appendTerminal, fileContent, projectRoot, t]);

  // bolt.new opens a file immediately — auto-select a sensible default once the
  // tree loads and nothing is open yet.
  useEffect(() => {
    if (!activeFile && tree.length > 0) {
      const def = pickDefaultFile(tree);
      if (def) void openFile(def);
    }
  }, [tree, activeFile, openFile]);

  // Real `npm install` for npm projects before the dev server starts (App
  // Studio G1). Streams output to the terminal, drives the "installing" build
  // phase, and resolves once the install exits — so a React/Vue app that the
  // agent wrote file-by-file actually gets its node_modules before preview.
  //
  // Skip rule: every DECLARED dependency is present in node_modules. The former
  // rule ("installed once this session" / npm's .package-lock.json marker)
  // skipped the install after an auto-fix that ADDED a package to
  // package.json, so the retry hit the same unresolved import again.
  const dependenciesMissing = useCallback(
    async (cwd: string): Promise<boolean> => {
      const pkg = await apis.files.read(cwd, 'package.json');
      const declared = pkg.ok ? listDeclaredDependencies(pkg.data.content) : [];
      if (declared.length === 0) {
        return !(await apis.files.read(cwd, 'node_modules/.package-lock.json')).ok;
      }
      for (const dep of declared) {
        if (!(await apis.files.read(cwd, `node_modules/${dep}/package.json`)).ok) return true;
      }
      return false;
    },
    [apis]
  );

  const ensureInstalled = useCallback(
    async (cwd: string): Promise<{ ok: true } | { ok: false; failure: BuildFailure }> => {
      const missing = await dependenciesMissing(cwd);
      if (!missing) return { ok: true };
      beginPhase('installing');
      appendTerminal('$ npm install');
      const id = (options.commandIdFactory ?? defaultCommandId)();
      const result = await apis.commands.runToEnd({ cwd, command: 'npm install', id });
      if (!result.ok) return { ok: false, failure: { kind: 'installFailed', raw: result.error } };
      // Le code de sortie est retenu, pas une phrase : elle est écrite au rendu, dans la langue active.
      if (result.data.code !== 0) return { ok: false, failure: { kind: 'installExit', code: result.data.code ?? null } };
      return { ok: true };
    },
    [apis, appendTerminal, beginPhase, dependenciesMissing, options.commandIdFactory]
  );

  const startDev = useCallback(async (input?: { cwd?: string; command?: string; url?: string }): Promise<{ ok: boolean; error?: string; url?: string }> => {
    const cwd = input?.cwd ?? projectRoot;
    // `error` (valeur rendue) part vers le modèle dans l'invite de correction : diagnostic technique,
    // indépendant de la langue de l'écran. La barre d'état, elle, reçoit le CAS.
    if (!cwd) {
      const failure: BuildFailure = { kind: 'noProject' };
      setBuildError(failure);
      appendTerminal(describeBuildFailure(failure, t));
      return { ok: false, error: buildFailureDiagnostic(failure) };
    }
    // G1: an npm project (root package.json) needs its dependencies installed
    // before the dev server can boot. Install first (idempotent, cached per
    // session); a failed install surfaces as a build error the auto-fix loop
    // can pick up, without ever spawning a doomed dev server.
    if (!input?.command && isNpmProject(tree)) {
      const installed = await ensureInstalled(cwd);
      if (!installed.ok) {
        setPreviewStatus('dead');
        setBuildError(installed.failure);
        setBuildPhase('error');
        appendTerminal(installed.failure.kind === 'installFailed' ? installed.failure.raw : describeBuildFailure(installed.failure, t));
        return { ok: false, error: buildFailureDiagnostic(installed.failure) };
      }
    }
    beginPhase('starting');
    setPreviewStatus('starting');
    // Detect the dev command/URL from the project's package.json (Vite/Next/
    // Astro/CRA) so "Lancer" works beyond Vite; explicit input/options win.
    let command = input?.command ?? options.devCommand;
    let url = input?.url ?? options.devUrl;
    // Static project (index.html, no package.json — the AI generation's usual
    // output): serve it with a loopback http.server instead of npm run dev.
    if (!command && isStaticProject(tree)) {
      const plan = staticServePlan(cwd, options.platform ?? 'linux');
      command = plan.command;
      url = url ?? plan.url;
    }
    if (!command || !url) {
      try {
        const pkg = await apis.files.read(cwd, 'package.json');
        if (pkg.ok) {
          const detected = detectDevCommand(JSON.parse(pkg.data.content) as { scripts?: Record<string, string> });
          command = command ?? detected.command;
          url = url ?? detected.url;
        }
      } catch {
        /* fall back to Vite defaults below */
      }
    }
    const startInput = {
      cwd,
      command: command ?? 'npm run dev',
      url: url ?? 'http://127.0.0.1:5173/',
    };
    let result = await apis.devServer.start(startInput);
    // Port occupé par NOTRE propre serveur d'une session précédente (le main
    // garde le process quand le renderer se recharge et perd le pid) : le
    // retrouver via status(), l'arrêter, retenter UNE fois. Un service
    // inconnu sur le port reste une erreur (app_server n'adopte jamais).
    if (!result.ok && /already in use/i.test(result.error)) {
      const status = await apis.devServer.status();
      // Plusieurs instances peuvent exister pour ce projet (les mortes des
      // lancements précédents restent listées) — ne stopper que la VIVANTE
      // la plus récente, sinon on stoppe un cadavre et le port reste pris.
      const ours = status.ok
        ? status.data.instances
            .filter((inst) => (inst.cwd === cwd || inst.url === startInput.url) && inst.state === 'running')
            .pop()
        : undefined;
      if (ours) {
        appendTerminal(
          t('studio.iterate.log.previousStopped', { pid: ours.pid, defaultValue: 'Previous server {{pid}} stopped (resuming after reload).' }),
        );
        await apis.devServer.stop(ours.pid);
        // Le socket met un instant à se libérer après SIGTERM — retente avec
        // un court backoff plutôt qu'échouer sur le premier essai.
        for (let attempt = 0; attempt < 4; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          result = await apis.devServer.start(startInput);
          if (result.ok || !/already in use/i.test(result.error)) break;
        }
      }
    }
    if (result.ok) {
      setDevPid(result.data.pid);
      setPreviewUrl(result.data.url);
      setPreviewStatus('running');
      // Le compteur repart ici : la barre d'état dit « en ligne depuis », pas « depuis le démarrage ».
      beginPhase('running');
      appendTerminal(t('studio.iterate.log.serverReady', { url: result.data.url, defaultValue: 'Server ready: {{url}}' }));
      return { ok: true, url: result.data.url };
    }
    setPreviewStatus('dead');
    setBuildError({ kind: 'startFailed', raw: result.error });
    setBuildPhase('error');
    appendTerminal(result.error);
    return { ok: false, error: result.error };
  }, [apis, appendTerminal, beginPhase, ensureInstalled, options.devCommand, options.devUrl, options.platform, projectRoot, t, tree]);

  // bolt.new restores the preview when you reopen a project. For STATIC
  // projects the serve is a loopback python http.server — cheap and safe to
  // auto-start once the tree confirms the shape. npm projects keep the manual
  // « Démarrer la preview » button (a dev server is heavier than a file
  // server, don't spawn it unasked).
  const autoServedRootRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectRoot || previewUrl || previewStatus !== 'idle') return;
    if (autoServedRootRef.current === projectRoot) return;
    if (tree.length === 0 || !isStaticProject(tree)) return;
    autoServedRootRef.current = projectRoot;
    void startDev();
  }, [projectRoot, previewUrl, previewStatus, tree, startDev]);

  const stopDev = useCallback(async () => {
    if (devPid === null) return;
    const result = await apis.devServer.stop(devPid);
    appendTerminal(result.ok ? t('studio.iterate.log.serverStopped', { pid: devPid, defaultValue: 'Server stopped: {{pid}}' }) : result.error);
    if (!result.ok) setBuildError({ kind: 'stopFailed', raw: result.error });
    setPreviewStatus('dead');
    setBuildPhase('idle');
    setDevPid(null);
  }, [apis, appendTerminal, devPid, t]);

  // Tours suivants : l'aperçu tourne déjà (Vite recharge à chaud, le serveur
  // statique relit le disque) — inutile de le relancer, sauf si une dépendance
  // déclarée manque (il faut alors installer puis redémarrer).
  const ensurePreview = useCallback(async (): Promise<{ ok: boolean; error?: string; url?: string }> => {
    if (projectRoot && previewStatus === 'running' && previewUrl) {
      if (!isNpmProject(tree)) return { ok: true, url: previewUrl };
      if (!(await dependenciesMissing(projectRoot))) return { ok: true, url: previewUrl };
      await stopDev();
    }
    return startDev();
  }, [dependenciesMissing, previewStatus, previewUrl, projectRoot, startDev, stopDev, tree]);

  const runCommand = useCallback(async (command: string) => {
    if (!projectRoot || !command.trim()) return;
    const id = (options.commandIdFactory ?? defaultCommandId)();
    appendTerminal(`$ ${command}`);
    const result = await apis.commands.run({ cwd: projectRoot, command, id });
    if (!result.ok) { setBuildError({ kind: 'commandFailed', raw: result.error }); appendTerminal(result.error); }
  }, [apis, appendTerminal, options.commandIdFactory, projectRoot]);

  const reloadPreview = useCallback(() => {
    if (previewStatus === 'dead') void startDev();
  }, [previewStatus, startDev]);

  const clearTerminal = useCallback(() => setTerminalOutput([]), []);

  const state: AppStudioState = {
    projectRoot,
    tree,
    activeFile,
    fileContent,
    previewUrl,
    previewStatus,
    terminalOutput,
    buildPhase,
    buildElapsedMs,
    buildError,
    templates,
    busy,
    devPid,
  };

  const viewProps: AppStudioViewProps = {
    tree,
    activeFile,
    openTabs,
    onCloseTab: closeFileTab,
    fileContent,
    previewUrl,
    previewStatus,
    terminalOutput,
    buildPhase,
    buildElapsedMs,
    buildError,
    templates,
    busy,
    workingDir: options.projectRoot ?? '',
    onScaffold: scaffold,
    onPrompt: setLastPrompt,
    onOpenFile: openFile,
    onChangeFileContent: setFileContent,
    onSaveFile: saveFile,
    onStartPreview: startDev,
    onReloadPreview: reloadPreview,
    onTerminalInput: runCommand,
    onClearTerminal: clearTerminal,
    onStopBuild: stopDev,
  };

  return {
    state,
    viewProps,
    actions: {
      scaffold,
      openFile,
      saveFile,
      startDev,
      ensurePreview,
      stopDev,
      runCommand,
      refreshTree,
      clearTerminal,
      setPrompt: setLastPrompt,
      setFileContent,
    },
  };
}
