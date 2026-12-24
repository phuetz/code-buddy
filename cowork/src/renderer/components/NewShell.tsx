/**
 * NewShell — the opt-in redesigned Cowork shell (behind COWORK_NEW_SHELL). See cowork/REDESIGN.md.
 *
 * Slice 1: prove the calm information architecture without breaking anything. One thin rail drives a
 * single `primaryView` (replacing the ~44 `show*` overlay flags): Chat is the home (DockWorkspace
 * already shows the WelcomeView when no session is active), Activity/Workspace reuse the existing
 * overlays, and Advanced is a progressive-disclosure launcher into the current panels. Everything
 * dense stays one click away but out of sight until asked for.
 *
 * The old shell (ShellNavigation + DockWorkspace) is unchanged and still the default; App.tsx only
 * renders NewShell when `newShellEnabled` is set.
 */
import { useAppStore } from '../store';
import type { PrimarySection, PrimaryView } from '../store';
import { DEVELOPER_SECTIONS, VIEW_SECTIONS, effectiveSection, effectiveView } from '../store/primary-view';
import { DockWorkspace } from './DockWorkspace';
import { PlanPanel } from './PlanPanel';
import { HomeView } from './HomeView';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppWindow, History, House, MessagesSquare, Network, Settings, Sparkles, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
// NewShell translates its own labels: it initialises the i18n instance it uses. Before E8 this came
// transitively (FileActivityPanel → utils/i18n-format → i18n/config); the Studio wiring benches mount
// StudioView from here without importing i18n themselves and rely on it.
import '../i18n/config';
import type { TFunction } from 'i18next';
import { useAppStudio } from './studio/use-app-studio';
import { useStudioRequestContext } from './studio/use-studio-request-context';
import type { AttachedLogs } from './studio/request-context';
import type { ContentBlock } from '../types';
import { isNpmProject, isStaticProject } from './studio/static-project-model';
import {
  buildIterationPrompt,
  lockedPathsTouched,
  revertNote,
  toggleLock,
  type IterationMode,
} from './studio/iteration-prompt';
import {
  shouldAutoBuild,
  canRetry,
  buildFixPrompt,
  MAX_FIX_ATTEMPTS,
  autoFixNote,
} from './studio/auto-build-model';
import { sessionToStudioMessages } from './studio/studio-chat-adapter';
import {
  MAX_APP_STUDIO_AUTO_CONTINUATIONS,
  advancePlan,
  buildDevPlan,
  devPlanProgressSnapshot,
  hasDevPlanProgress,
  hasPendingBuildStep,
  isAppStudioPlanSession,
  latestLlmPlan,
  type DevPlanProgressSnapshot,
} from './studio/dev-plan';
import { describeBuildNote, type BuildNote } from './studio/build-notes';
import type { PreviewProblemCase } from './studio/build-errors';
import { consoleFixRequest, implementPlanRequest, planContinuePrompt, verifyPrompt, withActionHeader } from './studio/action-prompts';
import { promptLang, type PromptLang } from './studio/prompt-lang';
import { VERSION_BASELINE, VERSION_MANUAL, encodeTurnVersion, type TurnLabelKey } from './studio/version-labels';
import { changedFilesFromTrace } from './studio/trace-changes';
import { flattenFiles } from './studio/utils/file-tree-model';
import { latestWebTestReport } from './studio/web-test-report-model';
import { createStudioApis } from './studio/studio-api-bridge';
import type { StudioScaffoldRequest } from './studio/StudioComposer';
import { buildAiGenerationPrompt } from './studio/studio-ai-generation';
import { getStarterFiles, shouldSeedStarter, starterProbePaths } from './studio/starter-templates';
import {
  buildPreviewFixPrompt,
  collectPreviewHealth,
  type PreviewHealthReport,
  type PreviewSignals,
} from './studio/preview-health-model';
import { useIPC } from '../hooks/useIPC';
import { getInitialSessionTitle } from '../../shared/session-title';
import { ConversationHistoryDrawer } from './ConversationHistoryDrawer';
import { ThreadList } from './threads/ThreadList';
import { ThreadsLanding } from './threads/ThreadsLanding';
import { OnboardingTour } from './onboarding/OnboardingTour';
import { GuidedTooltip } from './Tooltip';
import { resolveLazyNamedExport } from '../utils/vite-preload-recovery';
import { StatusBar } from './shell/StatusBar';

const AppStudioView = lazy(() =>
  import('./studio/AppStudioView').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.AppStudioView)
  )
);
const MissionControlView = lazy(() =>
  import('./os/MissionControlView').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.MissionControlView)
  )
);
const LabsGallery = lazy(() =>
  import('./labs/LabsGallery').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.LabsGallery)
  )
);
const CreationsView = lazy(() =>
  import('./deliverables/CreationsView').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.CreationsView)
  )
);
const MediaLibraryView = lazy(() =>
  import('./deliverables/MediaLibraryView').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.MediaLibraryView)
  )
);
const VideoStudioView = lazy(() =>
  import('./videostudio/VideoStudioView').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.VideoStudioView)
  )
);
const MeetingLiveView = lazy(() =>
  import('./MeetingLiveView').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.MeetingLiveView)
  )
);
const AdvancedCommandCenter = lazy(() =>
  import('./advanced/AdvancedCommandCenter').then((module) =>
    resolveLazyNamedExport(module, (loaded) => loaded.AdvancedCommandCenter)
  )
);

interface RailItem {
  view: PrimaryView;
  label: string;
  /** Icône au trait (même famille que le reste de l'interface), pas un emoji. */
  icon: LucideIcon;
  help: string;
}

// Cinq destinations (plan E7). Les anciennes entrées (Plan, Activité, Fichiers, Bibliothèque,
// Video Studio, Réunion, Mission Control, Labs, Avancé) sont des sous-vues : voir SECTIONS.
const RAIL: RailItem[] = [
  {
    view: 'home',
    label: 'Home',
    icon: House,
    help: 'Start something new, resume a recent session, and see what needs your attention.',
  },
  {
    view: 'threads',
    label: 'Threads',
    icon: MessagesSquare,
    help: 'Chat with Code Buddy, attach files, follow the plan and the activity of a session.',
  },
  {
    view: 'studio',
    label: 'App Studio',
    icon: AppWindow,
    help: 'Build an application with a generate, test, and improve loop.',
  },
  {
    view: 'atelier',
    label: 'Atelier',
    icon: Sparkles,
    help: 'Find your deliverables and media: documents, sheets, decks, videos, and exports.',
  },
  {
    view: 'fleet',
    label: 'Fleet',
    icon: Network,
    help: 'Drive your agents and machines: tasks, load, constitution, and proofs.',
  },
];

interface SectionMeta {
  id: PrimarySection;
  label: string;
}

/** Sous-vues d'une destination, dans l'ordre des onglets. Les libellés sont dans `shell.section.*`. */
const SECTION_META: Record<PrimarySection, SectionMeta> = {
  chat: { id: 'chat', label: 'Conversation' },
  plan: { id: 'plan', label: 'Plan' },
  activity: { id: 'activity', label: 'Activity' },
  workspace: { id: 'workspace', label: 'Files' },
  creations: { id: 'creations', label: 'Creations' },
  library: { id: 'library', label: 'Library' },
  videostudio: { id: 'videostudio', label: 'Video Studio' },
  meeting: { id: 'meeting', label: 'Meeting' },
  mission: { id: 'mission', label: 'Mission Control' },
  labs: { id: 'labs', label: 'Labs' },
  advanced: { id: 'advanced', label: 'Advanced' },
};

// `labelKey` : libellé traduit (Clair / Sombre / Système) ; les autres thèmes
// portent un nom propre, identique dans toutes les langues.
const THEME_OPTIONS = [
  { value: 'light', label: 'Light', labelKey: 'shell.theme.light', glyph: '☀️' },
  { value: 'dark', label: 'Dark', labelKey: 'shell.theme.dark', glyph: '🌙' },
  { value: 'system', label: 'System', labelKey: 'shell.theme.system', glyph: '🖥️' },
  { value: 'ember', label: 'Ember', glyph: '🔥' },
  { value: 'genspark', label: 'Genspark', glyph: '✨' },
  { value: 'codex', label: 'Codex', glyph: '◼️' },
  { value: 'anthropic', label: 'Anthropic', glyph: '🟠' },
] as const;

/** Suggestions d'itération d'App Studio, dans la langue de l'interface. */
export function studioSuggestions(t: TFunction): string[] {
  return [
    t('studio.suggestions.theme', 'Change the theme'),
    t('studio.suggestions.darkMode', 'Add a dark mode'),
    t('studio.suggestions.responsive', 'Make it responsive'),
  ];
}

function themeGlyph(theme: string): string {
  return THEME_OPTIONS.find((option) => option.value === theme)?.glyph ?? '🎨';
}

/**
 * App Studio (bolt.diy-style: file tree + editor + terminal + live preview) as a
 * full-screen primaryView. The preload-backed APIs are built once from
 * window.electronAPI.studio; with no project selected the view renders its own
 * calm empty state ("Décris une app pour commencer").
 */
export function StudioView() {
  const { t, i18n } = useTranslation();
  // Langue des consignes fabriquées pour le modèle : celle de l'interface AU MOMENT de l'envoi.
  const promptLangRef = useRef<PromptLang>('en');
  promptLangRef.current = promptLang(i18n.language);
  // Lue dans l'effet de continuation automatique sans le relancer à chaque changement de langue.
  const tRef = useRef(t);
  tRef.current = t;
  const apis = useMemo(() => createStudioApis(), []);
  const activeSessionId = useAppStore((st) => st.activeSessionId);
  const sessions = useAppStore((st) => st.sessions);
  const sessionStates = useAppStore((st) => st.sessionStates);
  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const sessionCwd = activeSession?.cwd ?? '';
  // Point the workbench at the active project session's dir so files/preview
  // populate as the app is generated (bolt.new-style unified workspace).
  // platform picks the static-serve python binary (win32 → python).
  const { viewProps, actions, state } = useAppStudio({
    apis,
    projectRoot: sessionCwd,
    platform: window.electronAPI?.platform ?? 'linux',
  });
  const { startSession, continueSession, stopSession, getSessionMessages, getSessionTraceSteps } = useIPC();
  const setActiveSession = useAppStore((st) => st.setActiveSession);
  const setMessages = useAppStore((st) => st.setMessages);
  const setTraceSteps = useAppStore((st) => st.setTraceSteps);
  const workingDir = useAppStore((st) => st.workingDir);

  // Hydrate a COLD session from the DB (after an app reload, sessionStates
  // starts empty — only live events fill it). Without this the bolt split
  // loses the LLM plan (```plan block in a persisted assistant message), the
  // verify card (web_test in persisted trace steps) and the changed files.
  useEffect(() => {
    if (!activeSessionId || !sessionCwd) return;
    const state = useAppStore.getState().sessionStates[activeSessionId];
    if (state?.messages?.length || state?.activeTurn) return; // live or already hydrated
    void Promise.all([
      getSessionMessages(activeSessionId),
      getSessionTraceSteps(activeSessionId),
    ]).then(([messages, steps]) => {
      const current = useAppStore.getState().sessionStates[activeSessionId];
      if (current?.activeTurn) return; // a live turn started meanwhile — don't clobber
      if (messages?.length && !current?.messages?.length) setMessages(activeSessionId, messages);
      if (steps?.length && !current?.traceSteps?.length) setTraceSteps(activeSessionId, steps);
    });
  }, [
    activeSessionId,
    sessionCwd,
    getSessionMessages,
    getSessionTraceSteps,
    setMessages,
    setTraceSteps,
  ]);

  // Refresh the file tree as the agent writes files: the initial load happens
  // before generation, so without this the workbench stays on "les fichiers
  // apparaîtront ici" even once index.html exists (seen live on e2e-meteo5).
  // `actions.refreshTree` is the hook's stable useCallback (the `actions`
  // object itself is re-created per render — don't depend on it).
  const refreshTree = actions.refreshTree;
  const st = activeSessionId ? sessionStates[activeSessionId] : undefined;
  const turnActive = Boolean(st?.activeTurn);
  const traceCount = st?.traceSteps?.length ?? 0;
  useEffect(() => {
    if (!sessionCwd) return;
    // New tool steps / turn end = files may have changed on disk.
    void refreshTree(sessionCwd);
  }, [sessionCwd, traceCount, turnActive, refreshTree]);

  const changes = changedFilesFromTrace(st?.traceSteps ?? []);
  const llmPlan = latestLlmPlan(st?.messages ?? [], st?.partialMessage);
  const plan = advancePlan(llmPlan ?? buildDevPlan(activeSession?.title ?? ''), {
    hasFiles: viewProps.tree.length > 0,
    previewRunning: viewProps.previewStatus === 'running',
    busy: turnActive,
    changedPaths: changes.map((change) => change.path),
  });

  // ── Tours, versions locales, verrous, mode discussion ─────────────────────
  // Chaque tour envoyé par App Studio (génération, message, correction,
  // continuation) passe par sendTurn : instantané de l'état avant le tour
  // (sert de référence pour annuler ce qui est interdit), puis envoi. En fin
  // de tour : annulation des fichiers verrouillés touchés (ou de TOUT en mode
  // discussion), nouvelle version « Tour : … », puis sonde de l'aperçu.
  const versionsApi = window.electronAPI?.studio?.versions;
  const locksApi = window.electronAPI?.studio?.locks;
  const [chatMode, setChatMode] = useState<IterationMode>('build');
  const [lockedPaths, setLockedPaths] = useState<string[]>([]);
  const lockedRef = useRef<string[]>([]);
  lockedRef.current = lockedPaths;
  // Jeton de chargement : un verrou posé par l'utilisateur pendant que la
  // lecture initiale est en vol ne doit pas être écrasé par son résultat.
  const locksLoadRef = useRef(0);
  const [versionsKey, setVersionsKey] = useState(0);
  const [turnNote, setTurnNote] = useState<BuildNote | null>(null);
  const turnRef = useRef<{ root: string; preId: string | null; mode: IterationMode; label: string }>({
    root: '',
    preId: null,
    mode: 'build',
    label: '',
  });

  useEffect(() => {
    setLockedPaths([]);
    setChatMode('build');
    setTurnNote(null);
    // La génération prépare son tour AVANT que la session (et donc son cwd)
    // n'existe : ne pas l'effacer quand le projet devient actif.
    if (turnRef.current.root !== sessionCwd) turnRef.current = { root: sessionCwd, preId: null, mode: 'build', label: '' };
    if (!sessionCwd || !locksApi) return;
    const token = ++locksLoadRef.current;
    void locksApi
      .get(sessionCwd)
      .then((res) => {
        if (res.ok && locksLoadRef.current === token) setLockedPaths(res.data);
      })
      .catch(() => undefined);
  }, [sessionCwd, locksApi]);

  const onToggleLock = useCallback(
    (path: string) => {
      if (!sessionCwd || !locksApi) return;
      locksLoadRef.current += 1;
      const next = toggleLock(lockedRef.current, path);
      setLockedPaths(next);
      void locksApi.set(sessionCwd, next).catch(() => undefined);
    },
    [sessionCwd, locksApi],
  );

  const takeVersion = useCallback(
    async (label: string, root = sessionCwd): Promise<string | null> => {
      if (!root || !versionsApi) return null;
      const res = await versionsApi.snapshot(root, label).catch(() => null);
      if (!res?.ok) return null;
      if (res.data.changed) setVersionsKey((k) => k + 1);
      return res.data.id;
    },
    [sessionCwd, versionsApi],
  );

  // Point de passage UNIQUE de tout ce qui part vers le modèle depuis App
  // Studio : les valeurs des secrets du projet sont masquées par le processus
  // principal (qui seul les connaît). Si le masquage échoue, rien ne part.
  const secretsApi = window.electronAPI?.studio?.secrets;
  // L'annulation retient un CAS (`send` ou `generation`), jamais la phrase déjà traduite : elle est
  // calculée à l'affichage, dans la langue active, et suit donc un changement de langue.
  // `raw` : diagnostic du refus de masquage (message du service, jamais traduit), conservé pour les
  // « Détails techniques » du chat ; il ne part jamais vers le modèle (l'envoi est annulé avant).
  const [sendNoteCase, setSendNote] = useState<{ kind: 'send' | 'generation'; raw?: string } | null>(null);
  const redactDiagnosticRef = useRef<string | undefined>(undefined);
  const sendNote =
    sendNoteCase?.kind === 'send'
      ? t('studio.sendCancelledSecrets', 'Send cancelled: the project secrets could not be masked.')
      : sendNoteCase?.kind === 'generation'
        ? t('studio.generationCancelledSecrets', 'Generation cancelled: the project secrets could not be masked.')
        : null;
  const redactForModel = useCallback(
    async (root: string, text: string): Promise<string | null> => {
      if (!secretsApi || !root) return text;
      const res = await secretsApi
        .redact(root, text)
        .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error), code: undefined }));
      if (res?.ok) return res.data;
      const failure = res as { error?: string; code?: string } | null | undefined;
      redactDiagnosticRef.current = failure?.error ? `${failure.error}${failure.code ? ` (${failure.code})` : ''}` : undefined;
      return null;
    },
    [secretsApi],
  );

  const sendTurn = useCallback(
    async (
      content: string | ContentBlock[],
      opts: { mode: IterationMode; label?: string; labelKey?: TurnLabelKey; attempt?: number },
    ): Promise<boolean> => {
      if (!activeSessionId) return false;
      const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      const safe: ContentBlock[] = [];
      for (const block of blocks) {
        if (block.type !== 'text') {
          safe.push(block);
          continue;
        }
        const text = await redactForModel(sessionCwd, block.text);
        if (text === null) {
          setSendNote({ kind: 'send', raw: redactDiagnosticRef.current });
          return false;
        }
        safe.push({ type: 'text', text });
      }
      setSendNote(null);
      // Le libellé (début de la demande) devient le nom de la version : masqué
      // lui aussi ; s'il ne peut pas l'être, libellé neutre.
      // Nom persisté de la version : un identifiant neutre pour les libellés fixes (traduits à
      // l'affichage), le texte de l'utilisateur masqué pour le reste (neutre si le masquage échoue).
      const label = opts.labelKey
        ? encodeTurnVersion({ key: opts.labelKey, attempt: opts.attempt })
        : encodeTurnVersion({ text: (await redactForModel(sessionCwd, opts.label ?? '')) ?? '' });
      const preId = await takeVersion(VERSION_MANUAL);
      turnRef.current = { root: sessionCwd, preId, mode: opts.mode, label };
      const only = safe.length === 1 ? safe[0] : undefined;
      await continueSession(activeSessionId, only && only.type === 'text' ? only.text : safe);
      return true;
    },
    [activeSessionId, continueSession, sessionCwd, takeVersion, redactForModel],
  );

  // Pièces jointes de la prochaine demande : élément ciblé, journaux, image,
  // fichiers du contexte, noms des secrets (voir use-studio-request-context).
  const appModel = useAppStore((state) => state.appConfig?.model ?? '');
  const [contextRefresh, setContextRefresh] = useState(0);
  const onFixWithLogsRef = useRef<(logs: AttachedLogs) => void>(() => undefined);
  const requestCtx = useStudioRequestContext({
    root: sessionCwd,
    previewUrl: viewProps.previewUrl,
    previewRunning: viewProps.previewStatus === 'running',
    devPid: state.devPid,
    model: activeSession?.model || appModel,
    lockedFiles: () => lockedRef.current,
    onFixWithLogs: (logs) => onFixWithLogsRef.current(logs),
    refreshKey: contextRefresh,
  });
  const compose = requestCtx.compose;
  onFixWithLogsRef.current = (logs) => {
    autoBuildRef.current.attempts = 0;
    const source = logs.source === 'serveur' ? 'server' : 'browser';
    void compose(consoleFixRequest(source, promptLangRef.current), 'build', { logs, action: { key: 'consoleFix', source } })
      .then((content) => sendTurn(content, { mode: 'build', labelKey: 'consoleFix' }))
      .then((sent) => {
        if (sent) requestCtx.clearOneShot();
      });
  };

  interface AutoContinuationState {
    sessionId: string | null;
    count: number;
    stagnantCount: number;
    inFlight: boolean;
    sawRunning: boolean;
    stopped: boolean;
    baseline: DevPlanProgressSnapshot | null;
  }

  const autoContinuationRef = useRef<AutoContinuationState>({
    sessionId: null,
    count: 0,
    stagnantCount: 0,
    inFlight: false,
    sawRunning: false,
    stopped: false,
    baseline: null,
  });

  // Boucle App Studio uniquement : un vrai plan LLM et le marqueur du prompt sont obligatoires.
  useEffect(() => {
    const state = autoContinuationRef.current;
    if (state.sessionId !== activeSessionId) {
      autoContinuationRef.current = {
        sessionId: activeSessionId,
        count: 0,
        stagnantCount: 0,
        inFlight: false,
        sawRunning: false,
        stopped: false,
        baseline: null,
      };
    }

    const current = autoContinuationRef.current;
    const running = activeSession?.status === 'running' || turnActive;
    if (running) {
      if (current.inFlight) current.sawRunning = true;
      return;
    }
    if (
      current.stopped ||
      !activeSessionId ||
      !llmPlan ||
      turnRef.current.mode === 'discuss' ||
      !isAppStudioPlanSession(st?.messages ?? [])
    ) {
      return;
    }

    const snapshot = devPlanProgressSnapshot(plan, [
      ...flattenFiles(viewProps.tree),
      ...changes.map((change) => change.path),
    ]);

    if (current.inFlight) {
      // Attend d'avoir réellement observé le tour actif pour résister au double effet de React StrictMode.
      if (!current.sawRunning || !current.baseline) return;
      current.stagnantCount = hasDevPlanProgress(current.baseline, snapshot)
        ? 0
        : current.stagnantCount + 1;
      current.inFlight = false;
      current.sawRunning = false;
      current.baseline = null;
      if (current.stagnantCount >= 2) {
        current.stopped = true;
        return;
      }
    }

    if (!hasPendingBuildStep(plan) || current.count >= MAX_APP_STUDIO_AUTO_CONTINUATIONS) {
      current.stopped = true;
      return;
    }

    current.count += 1;
    current.inFlight = true;
    current.baseline = snapshot;
    void sendTurn(planContinuePrompt(promptLangRef.current), { mode: 'build', labelKey: 'planContinue' });
  }, [
    activeSession?.status,
    activeSessionId,
    changes,
    sendTurn,
    llmPlan,
    plan,
    st?.messages,
    turnActive,
    viewProps.tree,
  ]);

  // ── G1+G2: auto install/build → preview, with a capped auto-fix loop ───────
  // When the agent finishes generating an npm app, App Studio installs it and
  // starts the dev server (G1, via the install-aware startDev). If install/
  // build/start fails, the error is fed back to the SAME session to fix (G2),
  // capped at MAX_FIX_ATTEMPTS so the loop can't run away. Static sites keep
  // auto-serving inside the hook — this only drives npm projects.
  const ensurePreview = actions.ensurePreview;
  const previewUrl = viewProps.previewUrl;
  const previewStatus = viewProps.previewStatus;
  const tree = viewProps.tree;
  const terminalRef = useRef<string[]>([]);
  terminalRef.current = viewProps.terminalOutput;
  const prevTurnActiveRef = useRef(false);
  const autoBuildRef = useRef({
    root: sessionCwd,
    attempts: 0,
    awaitingFix: false,
    everBuilt: false,
    pendingFirstBuild: false,
  });
  const [autoFixAttempt, setAutoFixAttempt] = useState<number | null>(null);
  // Dernier problème d'aperçu quand le budget automatique est épuisé : affiché
  // avec un bouton « Corriger » (une tentative à la demande, comme bolt.new).
  // Genres de problème (traduits au rendu) + diagnostic d'origine de la sonde ou du serveur, jamais une phrase.
  // `prompt` : corps de la consigne de correction, écrit dans la langue de l'interface au moment du clic.
  const [previewProblem, setPreviewProblem] = useState<(PreviewProblemCase & { prompt: (lang: PromptLang) => string }) | null>(null);

  // Fresh project → fresh auto-build state.
  useEffect(() => {
    autoBuildRef.current = {
      root: sessionCwd,
      attempts: 0,
      awaitingFix: false,
      everBuilt: false,
      pendingFirstBuild: false,
    };
    setAutoFixAttempt(null);
    setPreviewProblem(null);
  }, [sessionCwd]);

  const runBuild = useCallback(async () => {
    if (!activeSessionId || !sessionCwd) return;
    const st = autoBuildRef.current;
    st.everBuilt = true;
    // Premier build : installe et démarre. Tours suivants : l'aperçu tourne
    // déjà (rechargement à chaud) — on le garde et on le SONDE à nouveau.
    const result = await ensurePreview();
    // "The dev server answers" is not "the app renders": probe the preview
    // (vite build + hidden-window load) and treat a broken preview like a
    // failed build, so the capped fix loop gets the real error.
    let health: PreviewHealthReport | null = null;
    if (result.ok && result.url) {
      const probe = (await window.electronAPI?.studio?.preview
        ?.probe({ cwd: sessionCwd, url: result.url })
        .catch(() => null)) as { ok?: boolean; data?: PreviewSignals } | null | undefined;
      if (probe?.ok && probe.data) health = collectPreviewHealth(probe.data);
    }
    if (result.ok && (!health || health.ok)) {
      st.awaitingFix = false;
      setAutoFixAttempt(null);
      setPreviewProblem(null);
      return;
    }
    // Corps de la consigne de correction dans une langue donnée (l'en-tête d'action est ajouté à l'envoi).
    const failedHealth = health && !health.ok ? health : null;
    const logTail = [...terminalRef.current];
    const fixPrompt = (lang: PromptLang) =>
      failedHealth ? buildPreviewFixPrompt(failedHealth, lang) : buildFixPrompt(result.error ?? '', logTail, lang);
    const problem: PreviewProblemCase =
      health && !health.ok
        ? { kinds: health.problems.map((p) => p.kind), raw: health.problems.map((p) => `${p.kind}: ${p.detail}`).join('\n') }
        : { kinds: ['start'], raw: result.error ?? '' };
    if (!canRetry(st.attempts)) {
      // Budget spent — leave the error visible and hand back to the user.
      st.awaitingFix = false;
      setAutoFixAttempt(null);
      setPreviewProblem({ ...problem, prompt: fixPrompt });
      return;
    }
    setPreviewProblem(null);
    st.attempts += 1;
    st.awaitingFix = true;
    setAutoFixAttempt(st.attempts);
    const lang = promptLangRef.current;
    void sendTurn(withActionHeader({ key: 'autoFix', attempt: st.attempts }, fixPrompt(lang), lang), {
      mode: 'build',
      labelKey: 'autoFix',
      attempt: st.attempts,
    });
  }, [activeSessionId, sessionCwd, ensurePreview, sendTurn]);

  // Falling edge of the agent turn = generation, a message, or a fix just finished.
  const refreshTreeForTurn = actions.refreshTree;
  useEffect(() => {
    const wasActive = prevTurnActiveRef.current;
    prevTurnActiveRef.current = turnActive;
    if (!(wasActive && !turnActive)) return;
    const root = sessionCwd;
    const turn = turnRef.current;
    void (async () => {
      // 1. Verrous et mode discussion : remettre en l'état ce que le tour n'avait pas le droit de toucher.
      let note: BuildNote | null = null;
      if (root && turn.preId && versionsApi && (turn.mode === 'discuss' || lockedRef.current.length > 0)) {
        const changed = await versionsApi.changedSince(root, turn.preId).catch(() => null);
        if (changed?.ok) {
          const targets = turn.mode === 'discuss' ? changed.data : lockedPathsTouched(changed.data, lockedRef.current);
          if (targets.length > 0) {
            const reverted = await versionsApi.revertPaths(root, turn.preId, targets).catch(() => null);
            if (reverted?.ok) note = revertNote(reverted.data, turn.mode);
          }
        }
      }
      setTurnNote(note);
      setContextRefresh((k) => k + 1);
      // 2. Une version par tour (aucune si rien n'a changé).
      if (turn.mode !== 'discuss') await takeVersion(turn.label || encodeTurnVersion({}), root);
      // 3. Aperçu : correction en attente, sinon re-sonde après chaque tour de construction.
      const st = autoBuildRef.current;
      if (st.awaitingFix) {
        st.awaitingFix = false;
        void runBuild();
      } else if (turn.mode !== 'discuss') {
        if (st.everBuilt) void runBuild();
        else st.pendingFirstBuild = true;
      }
      if (root) void refreshTreeForTurn(root);
    })();
  }, [turnActive, runBuild, sessionCwd, takeVersion, versionsApi, refreshTreeForTurn]);

  // First auto-build once the generated files are on disk (the tree refresh is
  // async, so the falling edge only ARMS the build; this fires it when the
  // package.json actually appears).
  useEffect(() => {
    const st = autoBuildRef.current;
    if (!st.pendingFirstBuild || turnActive) return;
    if (previewUrl) {
      st.pendingFirstBuild = false;
      // Site statique : le hook le sert tout seul, mais personne ne le
      // sondait (aucune correction automatique pour la pile par défaut).
      if (!st.everBuilt && previewStatus === 'running' && isStaticProject(tree) && !isNpmProject(tree)) {
        void runBuild();
      }
      return;
    }
    if (
      shouldAutoBuild({
        isNpm: isNpmProject(tree),
        hasPreview: Boolean(previewUrl),
        previewStatus,
        turnActive: false,
        alreadyBuilt: st.everBuilt,
      })
    ) {
      st.pendingFirstBuild = false;
      void runBuild();
    }
  }, [turnActive, tree, previewUrl, previewStatus, runBuild]);

  const buildNote =
    [describeBuildNote(autoFixNote(autoFixAttempt), t), describeBuildNote(turnNote, t), activeSessionId ? null : sendNote].filter(Boolean).join(' · ') || null;
  // Écran vide (pas de session, donc pas de chat) : le diagnostic du refus de masquage de la génération
  // est replié sous la note de la barre d'état. Il ne part jamais vers le modèle (la génération est annulée).
  const buildNoteDetails = !activeSessionId && sendNoteCase ? (sendNoteCase.raw ?? null) : null;
  const onFixProblem = useCallback(() => {
    const problem = previewProblem;
    if (!problem) return;
    const st = autoBuildRef.current;
    // Une seule tentative : pas de relance automatique si elle échoue encore.
    st.attempts = MAX_FIX_ATTEMPTS;
    st.awaitingFix = true;
    setPreviewProblem(null);
    const lang = promptLangRef.current;
    void sendTurn(withActionHeader({ key: 'fixRequested' }, problem.prompt(lang), lang), { mode: 'build', labelKey: 'fixRequested' });
  }, [previewProblem, sendTurn]);

  // AI generation: start a project-scoped agent session and STAY in App Studio —
  // the bolt.new split shows the chat (left) driving the workbench (right) live.
  // memoryEnabled=true so the build taps Code Buddy's cross-session memory
  // (remembered stack/design preferences) — App Studio isn't a silo.
  const onGenerateWithAI = useCallback(
    async (request: StudioScaffoldRequest) => {
      const cwd = request.targetDir?.trim() || workingDir || undefined;
      const materialized = request.assetIds?.length && cwd
        ? await window.electronAPI?.creativeAssets?.materialize({ ids: request.assetIds, targetRoot: cwd, stack: request.stack })
        : undefined;
      const enrichedRequest = materialized?.ok && materialized.assets
        ? { ...request, materializedAssets: materialized.assets }
        : request;
      // bolt.diy-style starter: seed a known-good skeleton (package.json, Vite
      // config, entry point) into an EMPTY target so the model only writes the
      // app itself. Never overwrites an existing project.
      let starterSeeded = false;
      const studioFiles = window.electronAPI?.studio?.files;
      if (cwd && studioFiles) {
        const existing: string[] = [];
        for (const name of starterProbePaths(request.stack)) {
          const read = (await studioFiles.read(cwd, name).catch(() => null)) as { ok?: boolean } | null;
          if (read?.ok) existing.push(name);
        }
        if (shouldSeedStarter(request.stack, existing)) {
          const files = getStarterFiles(request.stack);
          const writes = await Promise.all(
            files.map((f) => studioFiles.write(cwd, f.path, f.content).catch(() => null)),
          );
          starterSeeded = writes.every((w) => (w as { ok?: boolean } | null)?.ok === true);
        }
      }
      // La demande de génération passe elle aussi par le masquage des secrets
      // (l'utilisateur peut y coller une clé) ; rien ne part s'il échoue.
      // Dossier cible relatif (« app-studio-project ») : résolu sous le dossier de travail.
      const isAbs = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
      const redactRoot = cwd && isAbs(cwd) ? cwd : cwd && workingDir ? `${workingDir.replace(/[\\/]+$/, '')}/${cwd}` : '';
      const rawPrompt = buildAiGenerationPrompt(enrichedRequest, { starterSeeded, lang: promptLangRef.current });
      const rawTitle = getInitialSessionTitle(request.prompt);
      const prompt = redactRoot ? await redactForModel(redactRoot, rawPrompt) : rawPrompt;
      const title = redactRoot ? await redactForModel(redactRoot, rawTitle) : rawTitle;
      if (prompt === null || title === null) {
        setSendNote({ kind: 'generation', raw: redactDiagnosticRef.current });
        return;
      }
      setSendNote(null);
      // Version de départ (squelette ou dossier existant) : on peut toujours y revenir.
      const preId = cwd ? await takeVersion(VERSION_BASELINE, cwd) : null;
      turnRef.current = { root: cwd ?? '', preId, mode: 'build', label: encodeTurnVersion({ key: 'generation' }) };
      autoBuildRef.current.attempts = 0;
      const session = await startSession(
        title,
        prompt,
        cwd,
        null,
        true,
        // App Studio = build-an-app flow: bypass confirmations entirely so it runs
        // end-to-end without dialogs, like bolt.new. acceptEdits was not enough —
        // it auto-approves the write but the downstream safety gates still prompt;
        // bypassPermissions short-circuits the whole chain. The session is sandboxed
        // to its own cwd and the generation prompt forbids shell.
        { permissionMode: 'bypassPermissions' }
      );
      if (session?.id) setActiveSession(session.id);
    },
    [startSession, setActiveSession, workingDir, takeVersion, redactForModel]
  );

  // "Vérifier" taps Code Buddy's web_test through the agent session (which owns
  // the tool + the browser; the preview origin is already a registered dev
  // origin via app_server). The verify report lands in the chat.
  const onVerifyPreview = useCallback(() => {
    const url = viewProps.previewUrl;
    if (!activeSessionId || !url) return;
    // Consigne dans la langue de l'interface ; la bulle du chat affiche le libellé traduit de l'action.
    void sendTurn(verifyPrompt(url, promptLangRef.current), { mode: 'build', labelKey: 'verifyWebTest' });
  }, [activeSessionId, viewProps.previewUrl, sendTurn]);

  // The bolt.new iterate chat, driven by the active project session (a session
  // with a cwd). Absent → App Studio shows its composer entry screen.
  const chat = useMemo(() => {
    if (!activeSessionId || !sessionCwd) return undefined;
    const st = sessionStates[activeSessionId];
    // bolt.new's "plan" step: prefer the plan the AGENT emitted (the ```plan
    // block asked by buildAiGenerationPrompt — specific to this app), fall back
    // to the deterministic plan derived from the prompt; then advance its steps
    // from the real project state (files present, preview running, building).
    const busy = Boolean(st?.activeTurn);
    // Latest web_test verification (the "Vérifier" button / the agent's own
    // check) rendered as a PASSED/FAILED card under the chat.
    const verifyReport = latestWebTestReport(st?.traceSteps ?? []);
    return {
      messages: sessionToStudioMessages(st?.messages ?? [], {
        running: busy,
        ...(st?.partialMessage ? { partial: st.partialMessage } : {}),
      }),
      busy,
      suggestions: studioSuggestions(t),
      plan,
      changes,
      verifyReport,
      mode: chatMode,
      onModeChange: setChatMode,
      onSend: (text: string, composerMode?: 'act' | 'discuss' | 'plan') => {
        // Nouveau message de l'utilisateur = nouveau budget de corrections automatiques.
        autoBuildRef.current.attempts = 0;
        void compose(text, chatMode, composerMode ? { composerMode } : undefined)
          .then((content) =>
            sendTurn(content, {
              mode: chatMode,
              label: text.slice(0, 80),
            }),
          )
          // Pièces jointes à usage unique vidées SEULEMENT si la demande est partie.
          .then((sent) => {
            if (sent) requestCtx.clearOneShot();
          });
      },
      attachments: requestCtx.attachments,
      onAttachImage: requestCtx.attachImage,
      notice: sendNote ?? requestCtx.notice,
      noticeDetails: sendNote ? (sendNoteCase?.raw ?? null) : requestCtx.noticeDetails,
      contextPanel: requestCtx.contextPanel(chatMode, 0),
      estimateTokens: (draft: string) => requestCtx.estimate(draft, chatMode),
      onImplementPlan: () => {
        setChatMode('build');
        autoBuildRef.current.attempts = 0;
        const lang = promptLangRef.current;
        void sendTurn(
          buildIterationPrompt(implementPlanRequest(lang), {
            lockedFiles: lockedRef.current,
            mode: 'build',
            lang,
            action: { key: 'implementPlan' },
          }),
          { mode: 'build', labelKey: 'implementPlan' },
        );
      },
      onStop: () => stopSession(activeSessionId),
    };
  }, [
    activeSessionId,
    changes,
    sessionCwd,
    sessionStates,
    sendTurn,
    stopSession,
    chatMode,
    plan,
    compose,
    requestCtx,
    sendNote,
    sendNoteCase,
    t,
  ]);

  return (
    <AppStudioView
      {...viewProps}
      buildNote={buildNote}
      buildNoteDetails={buildNoteDetails}
      {...(viewProps.previewUrl
        ? { onOpenPreviewExternal: () => void window.electronAPI?.openExternal?.(viewProps.previewUrl ?? '') }
        : {})}
      buildProblem={previewProblem ? { kinds: previewProblem.kinds, raw: previewProblem.raw } : null}
      {...(previewProblem ? { onFixProblem } : {})}
      onGenerateWithAI={onGenerateWithAI}
      destinationRoot={workingDir ?? ''}
      onVerifyPreview={onVerifyPreview}
      onNewApp={() => setActiveSession(null)}
      lockedPaths={lockedPaths}
      onToggleLock={onToggleLock}
      versionsKey={versionsKey}
      previewSelect={{ selecting: requestCtx.selecting, onToggle: requestCtx.toggleSelect, onFrameLoad: requestCtx.onFrameLoad }}
      console={{ ...requestCtx.consoleProps, busy: turnActive }}
      onSecretsChange={requestCtx.setSecretNames}
      onVersionRestored={() => {
        if (sessionCwd) void refreshTreeForTurn(sessionCwd);
        setVersionsKey((k) => k + 1);
      }}
      {...(chat ? { chat } : {})}
    />
  );
}

interface NewShellProps {
  onboardingActive: boolean;
  settingsOpen?: boolean;
}

export function NewShell({ onboardingActive, settingsOpen = false }: NewShellProps) {
  const { t } = useTranslation();
  const rawView = useAppStore((st) => st.primaryView);
  const rawSection = useAppStore((st) => st.primarySection);
  const developerMode = useAppStore((st) => st.developerMode);
  const setPrimaryView = useAppStore((st) => st.setPrimaryView);
  const setShowCommandPalette = useAppStore((st) => st.setShowCommandPalette);
  const setShowShortcutsDialog = useAppStore((st) => st.setShowShortcutsDialog);
  const activeSessionId = useAppStore((st) => st.activeSessionId);
  // Défensif : un état brut peut encore porter une ancienne valeur (état restauré, setState direct).
  const hasSession = Boolean(activeSessionId);
  const view = effectiveView(rawView, { hasSession });
  const section = effectiveSection(rawView, rawSection, { hasSession }, developerMode);
  const { getSessionMessages, getSessionTraceSteps } = useIPC();
  const setMessages = useAppStore((st) => st.setMessages);
  const setTraceSteps = useAppStore((st) => st.setTraceSteps);
  const theme = useAppStore((st) => st.settings.theme);
  const updateSettings = useAppStore((st) => st.updateSettings);
  const [themePickerOpen, setThemePickerOpen] = useState(false);

  useEffect(() => {
    if (!themePickerOpen) return;
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setThemePickerOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [themePickerOpen]);
  // E7, reprise 4 : le menu de thème (état local du rail) se referme quand la destination change.
  useEffect(() => setThemePickerOpen(false), [view, section]);

  // Hydrate ANY cold session from the DB — resuming from Home after a reload
  // showed « Démarrez la conversation » on a session full of persisted
  // messages (StudioView had this; the chat view did not). Same guards: never
  // clobber a live turn or an already-hydrated state.
  useEffect(() => {
    if (!activeSessionId) return;
    const state = useAppStore.getState().sessionStates[activeSessionId];
    if (state?.messages?.length || state?.activeTurn) return;
    void Promise.all([
      getSessionMessages(activeSessionId),
      getSessionTraceSteps(activeSessionId),
    ]).then(([messages, steps]) => {
      const current = useAppStore.getState().sessionStates[activeSessionId];
      if (current?.activeTurn) return;
      if (messages?.length && !current?.messages?.length) setMessages(activeSessionId, messages);
      if (steps?.length && !current?.traceSteps?.length) setTraceSteps(activeSessionId, steps);
    });
  }, [activeSessionId, getSessionMessages, getSessionTraceSteps, setMessages, setTraceSteps]);
  // Home owns the only empty-chat composer (REDESIGN.md § Home). E8: Fils without a selected thread
  // shows the thread list and an invitation to choose one — no second composer.
  const showHome = view === 'home';
  const showThreadsLanding = view === 'threads' && section === 'chat' && !activeSessionId;
  const threadsChat = view === 'threads' && section === 'chat';
  const visibleSections = VIEW_SECTIONS[view].filter(
    (id) => developerMode || !DEVELOPER_SECTIONS.includes(id),
  );
  // Threads without a session shows Home, so its tabs would float over it: hide them until a session exists.
  const showSectionTabs = visibleSections.length > 1 && !(view === 'threads' && !hasSession && section === 'chat');

  return (
    <div className="h-full min-h-0 flex flex-col overflow-hidden bg-background" data-testid="new-shell">
      <div className={`flex flex-1 min-h-0 overflow-hidden ${settingsOpen ? 'invisible' : ''}`} aria-hidden={settingsOpen || undefined}>
      {/* Thin rail — one calm nav, not three. */}
      <nav
        className="flex w-rail shrink-0 flex-col items-stretch border-r border-border py-2"
        aria-label={t('shell.navLabel', 'Main navigation')}
        data-testid="shell-rail"
      >
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain">
          {RAIL.map((item) => {
            const active = view === item.view;
            const label = t(`shell.rail.${item.view}.label`, item.label);
            return (
              <GuidedTooltip
                key={item.view}
                title={label}
                description={t(`shell.rail.${item.view}.help`, item.help)}
                kicker={t('shell.railKicker', 'Cowork workspace')}
                side="right"
                block
              >
                {/* Recette du 11/10 (DEF-07) : la pastille d'état n'entoure que l'icône, le libellé
                    est dessous, sur toute la largeur du rail — il ne déborde plus et « App Studio »
                    tient sur une ligne ; le libellé actif suit text-foreground, l'icône active
                    text-accent-foreground (sombre sur brun donnait 2,1:1). */}
                <button
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setPrimaryView(item.view)}
                  title={label}
                  data-testid={`rail-${item.view}`}
                  data-rail-destination={item.view}
                  className="group flex w-full flex-col items-center gap-1 px-1 py-1.5 text-[11px] leading-tight outline-none transition-colors"
                >
                  <span
                    className={`flex h-8 w-11 items-center justify-center rounded-lg transition-colors group-focus-visible:ring-2 group-focus-visible:ring-accent ${
                      active
                        ? 'bg-accent text-accent-foreground'
                        : 'text-muted-foreground group-hover:bg-surface-hover group-hover:text-foreground'
                    }`}
                    aria-hidden="true"
                  >
                    <item.icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.25 : 1.75} />
                  </span>
                  <span
                    className={`max-w-full text-center ${
                      active ? 'font-semibold text-foreground' : 'text-muted-foreground group-hover:text-foreground'
                    }`}
                  >
                    {label}
                  </span>
                </button>
              </GuidedTooltip>
            );
          })}
        </div>

        {/* Footer: the discoverability net. ⌘K reaches every capability; "?" lists all shortcuts. */}
        <div className="shrink-0 border-t border-border/70 pt-1">
          <GuidedTooltip
            title={t('shell.history.label', 'History')}
            description={t(
              'shell.history.help',
              'Find a previous session, its messages, and its proofs without leaving your workspace.'
            )}
            kicker={t('shell.navKicker', 'Navigation')}
            side="right"
            block
          >
            <button
              type="button"
              onClick={() => useAppStore.getState().setShowConversationHistory(true)}
              title={t('shell.history.title', 'Conversation history')}
              className="group flex w-full flex-col items-center gap-0.5 px-1 py-1 text-[11px] leading-tight text-muted-foreground transition-colors hover:text-foreground"
              data-testid="rail-history"
            >
              <span className="flex h-7 w-11 items-center justify-center rounded-lg group-hover:bg-surface-hover" aria-hidden="true">
                <History className="h-4 w-4" strokeWidth={1.75} />
              </span>
              <span className="max-w-full text-center">{t('shell.history.label', 'History')}</span>
            </button>
          </GuidedTooltip>
          <button
            type="button"
            onClick={() => useAppStore.getState().setShowSettings(true)}
            title={t('shell.settings.title', 'Settings')}
            className="group flex w-full flex-col items-center gap-0.5 px-1 py-1 text-[11px] leading-tight text-muted-foreground transition-colors hover:text-foreground"
            data-testid="rail-settings"
          >
            <span className="flex h-7 w-11 items-center justify-center rounded-lg group-hover:bg-surface-hover" aria-hidden="true">
              <Settings className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <span className="max-w-full text-center">{t('shell.settings.label', 'Settings')}</span>
          </button>
          <div className="grid grid-cols-3 gap-0.5 px-1 pt-1">
          <div className="relative">
            <button
              type="button"
              onClick={() => setThemePickerOpen((open) => !open)}
              title={t('shell.theme.buttonTitle', 'Choose the app theme')}
              aria-label={t('shell.theme.button', 'Choose the theme')}
              aria-haspopup="menu"
              aria-expanded={themePickerOpen}
              className="flex h-9 w-full items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60"
              data-testid="rail-theme"
            >
              <span className="text-base leading-none" aria-hidden="true">
                {themeGlyph(theme)}
              </span>
            </button>
            {themePickerOpen && (
              <div
                role="menu"
                aria-label={t('shell.theme.button', 'Choose the theme')}
                className="absolute bottom-0 left-full z-50 ml-2 w-52 overflow-hidden rounded-xl border border-border bg-surface p-2 shadow-xl"
                data-testid="theme-picker"
              >
                <div className="px-2 pb-2 pt-1 text-xs font-semibold text-foreground">
                  {t('shell.theme.heading', 'Appearance')}
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {THEME_OPTIONS.map((option) => {
                    const selected = theme === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          updateSettings({ theme: option.value });
                          setThemePickerOpen(false);
                        }}
                        className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                          selected
                            ? 'border-accent bg-accent/10 text-foreground'
                            : 'border-transparent text-muted-foreground hover:border-border hover:bg-accent/50 hover:text-foreground'
                        }`}
                        data-testid={`theme-option-${option.value}`}
                      >
                        <span aria-hidden="true">{option.glyph}</span>
                        <span>{'labelKey' in option ? t(option.labelKey, option.label) : option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowCommandPalette(true)}
            title={t('shell.commandPalette.title', 'Command palette (⌘K) — reach any feature')}
            aria-label={t('shell.commandPalette.label', 'Command palette')}
            className="flex h-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60"
          >
            <span className="text-xs leading-none font-mono" aria-hidden="true">
              ⌘K
            </span>
          </button>
          <button
            type="button"
            onClick={() => setShowShortcutsDialog(true)}
            title={t('shell.shortcuts.title', 'Keyboard shortcuts (⌘/)')}
            aria-label={t('shell.shortcuts.label', 'Keyboard shortcuts')}
            className="flex h-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60"
          >
            <span className="text-base leading-none" aria-hidden="true">
              ?
            </span>
          </button>
          </div>
        </div>
      </nav>

      {/* Primary area */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        {showSectionTabs && (
          <div
            role="tablist"
            aria-label={t(`shell.rail.${view}.label`, RAIL.find((item) => item.view === view)?.label ?? view)}
            className="flex shrink-0 items-center gap-1 border-b border-border bg-background px-3 py-1.5"
            data-testid="section-tabs"
          >
            {visibleSections.map((id) => {
              const selected = section === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setPrimaryView(view, id)}
                  data-testid={`section-${id}`}
                  className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                    selected
                      ? 'bg-accent text-accent-foreground'
                      : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground'
                  }`}
                >
                  {t(`shell.section.${id}`, SECTION_META[id].label)}
                </button>
              );
            })}
          </div>
        )}
        <div className="flex-1 min-w-0 min-h-0 relative">
        {/* Home owns the only empty-chat composer. DockWorkspace stays mounted
            while an active session exists so peeking at another view does not
            tear that session down, but it is not mounted before then. */}
        {showHome && (
          <div className="absolute inset-0">
            <HomeView />
          </div>
        )}
        {showThreadsLanding && (
          <div className="absolute inset-0">
            <ThreadsLanding />
          </div>
        )}
        {/* Fils = thread list + conversation (+ its Result panel, inside the chat view). The dock stays
            mounted (hidden) while another view is shown, so the session and its draft survive. */}
        {activeSessionId && (
          <div className={`absolute inset-0 ${threadsChat ? 'flex' : 'hidden'}`} data-testid="threads-workspace">
            {threadsChat && <ThreadList />}
            <div className={`relative min-w-0 flex-1 ${threadsChat ? '' : 'hidden'}`}>
              <DockWorkspace />
            </div>
          </div>
        )}
        {view === 'threads' && section === 'plan' && <PlanPanel />}
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              {t('shell.loading', 'Loading…')}
            </div>
          }
        >
          {view === 'studio' && <StudioView />}
          {view === 'atelier' && section === 'creations' && <CreationsView />}
          {view === 'atelier' && section === 'videostudio' && <VideoStudioView />}
          {view === 'atelier' && section === 'meeting' && <MeetingLiveView />}
          {view === 'atelier' && section === 'library' && <MediaLibraryView />}
          {view === 'fleet' && section === 'mission' && <MissionControlView />}
          {view === 'fleet' && section === 'labs' && <LabsGallery />}
          {view === 'fleet' && section === 'advanced' && <AdvancedCommandCenter />}
        </Suspense>
        </div>
      </div>
      </div>
      <StatusBar />
      <ConversationHistoryDrawer />
      <OnboardingTourHost onboardingActive={onboardingActive} />
    </div>
  );
}

/**
 * OnboardingTourHost — shows the tour on FIRST launch (localStorage latch)
 * and whenever ⌘K « Visite guidée » flips the store flag.
 *
 * Recette du 11/10 (DEF-01) : l'assistant de premier lancement EST l'accueil. Dès qu'il
 * s'affiche, la visite est marquée vue et ne s'empile plus derrière lui à sa fermeture ;
 * elle reste accessible par ⌘K.
 */
function OnboardingTourHost({ onboardingActive }: { onboardingActive: boolean }) {
  const show = useAppStore((st) => st.showOnboardingTour);
  const setShow = useAppStore((st) => st.setShowOnboardingTour);
  const wizardShown = useRef(false);
  useEffect(() => {
    if (onboardingActive) {
      wizardShown.current = true;
      localStorage.setItem('cowork.tourSeen', '1');
      setShow(false);
      return;
    }
    if (!wizardShown.current && !localStorage.getItem('cowork.tourSeen')) {
      setShow(true);
    }
  }, [onboardingActive, setShow]);
  return (
    <OnboardingTour
      open={!onboardingActive && show}
      onClose={() => {
        localStorage.setItem('cowork.tourSeen', '1');
        setShow(false);
      }}
    />
  );
}
