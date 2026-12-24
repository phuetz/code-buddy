import { ChevronDown, ChevronUp, Code2, Eye, PanelBottom, Play, Plus, Github, X, History as HistoryIcon, Globe, FolderOpen, KeyRound, SquareTerminal, ScrollText, Package, CircleAlert } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../store';
import { BuildStatusStrip, type BuildPhase } from './BuildStatusStrip.js';
import type { BuildFailure, PreviewProblemCase } from './build-errors.js';
import { TechnicalDetails } from './TechnicalDetails.js';
import { PublishMenu } from './PublishMenu.js';
import { CodeEditorPane } from './CodeEditorPane.js';
import { PreviewPane, type PreviewPaneProps } from './PreviewPane.js';
import { StudioComposer, type StudioScaffoldRequest, type TemplateCard } from './StudioComposer.js';
import { StudioFileTree } from './StudioFileTree.js';
import { TerminalPane } from './TerminalPane.js';
import type { TreeNode } from './utils/file-tree-model.js';
import { TemplateGallery } from '../template-gallery/TemplateGallery.js';
import { StudioProjectHistory } from './StudioProjectHistory';
import { StudioVersionsPane } from './StudioVersionsPane';
import { DEFAULT_TEMPLATES } from '../template-gallery/template-kinds.js';
import { EXTRA_GALLERY_ITEMS, extraPromptById } from './template-gallery/template-extra-bridge';
import { StudioChatPanel } from '../studio-iterate/StudioChatPanel.js';
import type { ComposerMode } from '../composer/ModeSegment';
import { ChangedFilesStrip } from '../studio-iterate/ChangedFilesStrip.js';
import type { StudioMessage, StudioFileChange } from '../studio-iterate/iterate-model.js';
import { DevPlanCard } from './DevPlanCard.js';
import type { DevPlan } from './dev-plan.js';
import { StaticPreviewNotice } from './StaticPreviewNotice.js';
import { describePreviewMode, previewEntry } from './static-project-model.js';
import { EditorTabs } from './EditorTabs.js';
import type { EditorTab } from './editor-tabs-model.js';
import { VerifyReportCard } from './VerifyReportCard.js';
import type { WebTestReport } from './web-test-report-model.js';
import type { IterationMode } from './iteration-prompt.js';
import { StudioConsolePane, type StudioConsolePaneProps } from './StudioConsolePane.js';
import { StudioSecretsPane } from './StudioSecretsPane.js';
import type { StudioChatAttachment } from '../studio-iterate/StudioChatPanel.js';

/** bolt.new-style iterate chat, driven by the active project session. */
export interface StudioChatProps {
  messages: StudioMessage[];
  busy?: boolean;
  suggestions?: string[];
  /** Development plan derived from the app prompt (bolt.new's plan step). */
  plan?: DevPlan;
  /** Files the agent created/edited this session (bolt.new's changed-files strip). */
  changes?: StudioFileChange[];
  /** Latest web_test verification report from the agent session, if any. */
  verifyReport?: WebTestReport | null;
  onSend: (text: string, composerMode?: ComposerMode) => void;
  onStop?: () => void;
  /** « Construire » ou « Discuter » (planifier sans modifier). */
  mode?: IterationMode;
  onModeChange?: (mode: IterationMode) => void;
  onImplementPlan?: () => void;
  attachments?: StudioChatAttachment[];
  onAttachImage?: (file: File) => void;
  notice?: string | null;
  noticeDetails?: string | null;
  contextPanel?: ReactNode;
  estimateTokens?: (draft: string) => number;
}

export interface AppStudioViewProps {
  tree: TreeNode[];
  activeFile: string | null;
  openTabs?: EditorTab[];
  onCloseTab?: (path: string) => void;
  fileContent: string;
  previewUrl: string | null;
  previewStatus: PreviewPaneProps['status'];
  terminalOutput: string[];
  buildPhase: BuildPhase;
  buildElapsedMs: number;
  /** Cas d'erreur de la barre d'état (phrase écrite au rendu). */
  buildError?: BuildFailure | null;
  /** Extra build-strip status (auto-fix "Fixing… n/3"), already in the active language. */
  buildNote?: string | null;
  /** Diagnostic d'origine de la note (refus du masquage), replié dans « Détails techniques ». */
  buildNoteDetails?: string | null;
  /** Aperçu cassé après épuisement des corrections automatiques. */
  buildProblem?: PreviewProblemCase | null;
  onFixProblem?: () => void;
  templates: TemplateCard[];
  busy?: boolean;
  workingDir?: string;
  /** Workspace folder chosen in the app, used for new-app destinations when no project is open. */
  destinationRoot?: string;
  /** When set, App Studio renders the bolt.new split (chat left, workbench right). */
  chat?: StudioChatProps;
  onScaffold: (request: StudioScaffoldRequest) => void;
  onGenerateWithAI?: (request: StudioScaffoldRequest) => void;
  onPrompt: (text: string) => void;
  onOpenFile: (path: string) => void;
  onChangeFileContent: (value: string) => void;
  onSaveFile: () => void;
  onCreateEntry?: (parentPath: string) => void;
  onRenameEntry?: (path: string) => void;
  onDeleteEntry?: (path: string) => void;
  onStartPreview: () => void;
  onReloadPreview: () => void;
  onOpenPreviewExternal?: () => void;
  /** Ask the agent session to verify the running app with web_test. */
  onVerifyPreview?: () => void;
  /** Start a fresh app (bolt.new "new") — returns to the composer entry. */
  onNewApp?: () => void;
  onTerminalInput?: (line: string) => void;
  onClearTerminal?: () => void;
  onStopBuild: () => void;
  /** Fichiers verrouillés (annulés en fin de tour si l'agent les modifie). */
  lockedPaths?: string[];
  onToggleLock?: (path: string) => void;
  /** Incrémenté à chaque nouvelle version locale du projet (recharge l'onglet Versions). */
  versionsKey?: number;
  /** Après la restauration d'une version : recharger l'arbre et l'aperçu. */
  onVersionRestored?: () => void;
  /** Mode sélection d'un élément dans l'aperçu. */
  previewSelect?: { selecting: boolean; onToggle: () => void; onFrameLoad?: () => void };
  /** Console du navigateur et journaux du serveur de dev (panneau du bas). */
  console?: StudioConsolePaneProps;
  /** Noms des secrets du projet (rappelés au modèle). */
  onSecretsChange?: (names: string[]) => void;
}

/**
 * E9 : l'aperçu occupe toute la zone de droite par défaut ; l'arbre et l'éditeur vivent sous « Code ».
 * Aperçu et Code restent montés (le panneau inactif est masqué) : la frame garde sa page et le script
 * de sélection, l'éditeur ses onglets, son contenu non enregistré et son historique d'annulation.
 */
type MainTab = 'preview' | 'code' | 'versions' | 'secrets';
type DrawerTab = 'terminal' | 'console';

/**
 * Résultat affiché sous la barre après « Archive zip » ou « Dossier du site ». Un CAS et ses
 * paramètres, jamais une phrase : elle est écrite au rendu, dans la langue active. Le message du
 * processus principal (`raw`) et le journal de construction restent intacts dans « Détails techniques ».
 */
type ExportOutcome =
  | { kind: 'zip' | 'site'; status: 'unavailable' }
  | { kind: 'zip'; status: 'saved'; savedTo?: string }
  | { kind: 'site'; status: 'saved'; built: boolean; files: number; savedTo: string }
  | { kind: 'zip' | 'site'; status: 'failed'; raw: string; log?: string[]; leak?: string[] };

/** Result surfaced by the "Push to GitHub" button (G3). */
interface GithubPushOutcome {
  mode: 'pushed' | 'manual';
  url?: string;
  log: string;
  instructions?: string[];
}

/** Ligne de commentaire des instructions manuelles (`# — or, without the gh CLI, …`) : remplacée par une phrase traduite. */
const isInstructionComment = (line: string) => line.trimStart().startsWith('#');

/** Blocs de commandes séparés par les lignes de commentaire (chaque commentaire devient une phrase traduite). */
function splitInstructions(lines: readonly string[]): string[][] {
  const blocks: string[][] = [[]];
  for (const line of lines) {
    if (isInstructionComment(line)) blocks.push([]);
    else blocks[blocks.length - 1]!.push(line);
  }
  return blocks.filter((block) => block.length > 0);
}

export function AppStudioView({
  tree,
  activeFile,
  openTabs,
  onCloseTab,
  fileContent,
  previewUrl,
  previewStatus,
  terminalOutput,
  buildPhase,
  buildElapsedMs,
  buildError,
  buildNote,
  buildNoteDetails,
  buildProblem,
  onFixProblem,
  templates,
  busy = false,
  workingDir,
  destinationRoot,
  chat,
  onScaffold,
  onGenerateWithAI,
  onPrompt,
  onOpenFile,
  onChangeFileContent,
  onSaveFile,
  onCreateEntry,
  onRenameEntry,
  onDeleteEntry,
  onStartPreview,
  onReloadPreview,
  onOpenPreviewExternal,
  onVerifyPreview,
  onNewApp,
  onTerminalInput,
  onClearTerminal,
  onStopBuild,
  lockedPaths,
  onToggleLock,
  versionsKey,
  onVersionRestored,
  previewSelect,
  console: consolePane,
  onSecretsChange,
}: AppStudioViewProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<MainTab>('preview');
  // Tiroir Console / Terminal : replié par défaut, sa barre reste visible (onglets, pastille d'erreur).
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [bottomTab, setBottomTab] = useState<DrawerTab>('terminal');
  // Montés à leur première ouverture, jamais démontés ensuite : xterm ouvert dans un hôte masqué
  // mesurerait zéro, et un démontage perdrait l'historique des commandes (flèches).
  const [drawerMounted, setDrawerMounted] = useState<Record<DrawerTab, boolean>>({ terminal: false, console: false });
  // Un autre projet repart sur l'aperçu, tiroir replié : rien de l'état visuel du précédent ne survit.
  useEffect(() => {
    setTab('preview');
    setDrawerOpen(false);
    setBottomTab('terminal');
    setDrawerMounted({ terminal: false, console: false });
  }, [workingDir]);
  const drawerTab: DrawerTab = consolePane ? bottomTab : 'terminal';
  const showDrawer = (next: DrawerTab) => {
    setBottomTab(next);
    setDrawerOpen(true);
    setDrawerMounted((current) => (current[next] ? current : { ...current, [next]: true }));
  };
  const toggleDrawer = () => {
    if (drawerOpen) setDrawerOpen(false);
    else showDrawer(drawerTab);
  };
  // Un fichier choisi depuis la bande des changements, l'arbre ou la cible jointe s'ouvre dans Code.
  const openInCode = (path: string) => {
    onOpenFile(path);
    setTab('code');
  };
  const [seedPrompt, setSeedPrompt] = useState<string | undefined>(undefined);
  const [ghBusy, setGhBusy] = useState(false);
  const [ghResult, setGhResult] = useState<GithubPushOutcome | null>(null);
  const [siteBusy, setSiteBusy] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  // Un seul bandeau pour l'archive et le dossier du site : le dernier export parle.
  const [exportResult, setExportResult] = useState<ExportOutcome | null>(null);

  // « Archive zip » : le projet entier dans un fichier .zip, au chemin choisi par
  // l'utilisateur. Le résultat — succès OU échec — est toujours affiché ; seule
  // l'annulation du dialogue reste silencieuse (rien n'a été tenté).
  const onExportZip = async () => {
    if (!workingDir || zipBusy) return;
    setZipBusy(true);
    setExportResult(null);
    try {
      const res = await window.electronAPI?.studio?.exportZip?.(workingDir);
      if (!res) setExportResult({ kind: 'zip', status: 'unavailable' });
      else if (res.ok) {
        setExportResult({ kind: 'zip', status: 'saved', ...(res.savedTo ? { savedTo: res.savedTo } : {}) });
      } else if (!res.canceled) {
        setExportResult({
          kind: 'zip',
          status: 'failed',
          raw: res.error ?? '',
          ...(res.code === 'secretLeak' && res.files ? { leak: res.files } : {}),
        });
      }
    } catch (error) {
      setExportResult({ kind: 'zip', status: 'failed', raw: String(error) });
    } finally {
      setZipBusy(false);
    }
  };

  // « Dossier du site » : exporte le site CONSTRUIT (npm run build → dist) ou les
  // fichiers du site statique dans un dossier choisi — prêt pour n'importe quel hébergeur.
  const onExportSite = async () => {
    if (!workingDir || siteBusy) return;
    setSiteBusy(true);
    setExportResult(null);
    try {
      const res = await window.electronAPI?.studio?.exportSite?.(workingDir);
      if (!res) setExportResult({ kind: 'site', status: 'unavailable' });
      else if (res.ok) {
        setExportResult({ kind: 'site', status: 'saved', built: res.data.kind === 'build', files: res.data.files, savedTo: res.data.savedTo });
      } else if (!res.canceled) {
        setExportResult({
          kind: 'site',
          status: 'failed',
          raw: res.error ?? '',
          ...(res.buildLog ? { log: res.buildLog } : {}),
          ...(res.code === 'secretLeak' && res.files ? { leak: res.files } : {}),
        });
      }
    } catch (error) {
      setExportResult({ kind: 'site', status: 'failed', raw: String(error) });
    } finally {
      setSiteBusy(false);
    }
  };

  // « Hébergeur » : le dialogue lance d'abord un essai (simulation), puis l'envoi sur demande.
  const onOpenHostDeploy = () => {
    const store = useAppStore.getState();
    store.setOneClickDeployRoot(workingDir ?? null);
    store.setShowOneClickDeploy(true);
  };
  const hasProject = tree.length > 0 || Boolean(activeFile) || Boolean(previewUrl);

  const exportText = (outcome: ExportOutcome): string => {
    if (outcome.status === 'unavailable') {
      return outcome.kind === 'zip' ? t('studio.zipUnavailable', 'Zip export unavailable.') : t('studio.siteUnavailable', 'Site export unavailable.');
    }
    if (outcome.status === 'failed') {
      // Cas connu : un secret du projet dans les fichiers exportés (raison dite dans le corps, traduite).
      if (outcome.leak) {
        const files = outcome.leak.join(', ');
        return outcome.kind === 'zip'
          ? t('studio.export.zipSecretLeak', { files, defaultValue: 'Export cancelled: a project secret appears in plain text in {{files}}.' })
          : t('studio.export.siteSecretLeak', {
              files,
              defaultValue: 'Export cancelled: a project secret ends up in the built site ({{files}}). A VITE_ variable is public once built: keep secrets out of it.',
            });
      }
      return outcome.kind === 'zip'
        ? t('studio.export.zipFailed', 'The archive could not be created.')
        : t('studio.export.siteFailed', 'The site export failed.');
    }
    if (outcome.kind === 'zip') return t('studio.zipExported', 'Archive saved:');
    return outcome.built
      ? t('studio.siteExportedBuild', { files: outcome.files, defaultValue: 'Built site exported ({{files}} files):' })
      : t('studio.siteExportedStatic', { files: outcome.files, defaultValue: 'Static site exported ({{files}} files):' });
  };

  // G3 — one-click push of the generated project to a new GitHub repo. Reuses
  // the machine's `gh` CLI in the main process; falls back to printable
  // instructions when gh is missing/unauthenticated (the escape-hatch).
  const onPushGithub = async () => {
    if (!workingDir || ghBusy) return;
    setGhBusy(true);
    setGhResult(null);
    try {
      const raw = await window.electronAPI?.studio?.github?.push?.({ root: workingDir });
      const res = raw as { ok?: boolean; data?: GithubPushOutcome; error?: string } | undefined;
      if (res?.ok && res.data) setGhResult(res.data);
      else setGhResult({ mode: 'manual', log: res?.error ?? '', instructions: [] });
    } catch (error) {
      setGhResult({ mode: 'manual', log: String(error), instructions: [] });
    } finally {
      setGhBusy(false);
    }
  };

  const tabButton = (id: MainTab, Icon: typeof Eye, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      aria-controls={`studio-panel-${id}`}
      onClick={() => setTab(id)}
      title={label}
      aria-label={label}
      className={`inline-flex h-8 min-w-0 shrink-0 items-center gap-2 rounded-md px-2 text-xs xl:px-3 ${tab === id ? 'bg-background text-foreground' : 'text-muted-foreground hover:bg-background hover:text-foreground'}`}
      data-testid={`studio-tab-${id}`}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {/* Fenêtre étroite (< 1024 px) : icône seule, le nom reste dans aria-label et l'infobulle. */}
      <span className="hidden truncate lg:inline">{label}</span>
    </button>
  );

  const drawerTabClass = (id: DrawerTab) =>
    `inline-flex items-center gap-1 rounded px-2 py-0.5 ${drawerOpen && drawerTab === id ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`;

  // L'établi (E9) — commun à l'écran avec Demandes et à l'écran sans chat : une zone principale à
  // onglets (Aperçu par défaut, Code = arbre + éditeur, Versions, Secrets) et un tiroir Console /
  // Terminal replié. Plus d'arbre permanent ni de panneau du bas permanent.
  const workbench = (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2" data-testid="studio-workbench">
      <section className="flex min-h-0 flex-1 flex-col border border-border bg-surface">
          <div
            className="flex h-10 shrink-0 items-center border-b border-border bg-muted px-2"
            data-testid="studio-toolbar"
          >
            <div className="flex min-w-0 items-center" role="tablist" aria-label={t('studio.tabs.label', 'Workbench views')}>
              {tabButton('preview', Eye, t('studio.tabs.preview', 'Preview'))}
              {tabButton('code', Code2, t('studio.tabs.code', 'Code'))}
              {tabButton('versions', HistoryIcon, t('studio.tabs.versions', 'Versions'))}
              {tabButton('secrets', KeyRound, t('studio.tabs.secrets', 'Secrets'))}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-2 pl-2">
              <button
                type="button"
                onClick={() => {
                  setTab('preview');
                  onStartPreview();
                }}
                disabled={buildPhase === 'starting' || buildPhase === 'running'}
                title={t('studio.runTitle', 'Start the preview server')}
                aria-label={t('studio.run', 'Run')}
                className="inline-flex h-8 items-center gap-2 rounded-md border border-border px-2 text-xs font-medium text-foreground hover:bg-background disabled:cursor-not-allowed disabled:opacity-50 xl:px-3"
              >
                <Play className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="hidden xl:inline">{t('studio.run', 'Run')}</span>
              </button>
              <PublishMenu
                disabled={!workingDir}
                zipBusy={zipBusy}
                siteBusy={siteBusy}
                githubBusy={ghBusy}
                onZip={() => void onExportZip()}
                onSite={() => void onExportSite()}
                onHost={onOpenHostDeploy}
                onGithub={() => void onPushGithub()}
              />
            </div>
          </div>
          {exportResult ? (
            <div
              role={exportResult.status === 'saved' ? 'status' : 'alert'}
              className="flex items-start gap-2 border-b border-border bg-muted px-3 py-2 text-xs"
              data-testid="studio-export-result"
            >
              {exportResult.status === 'saved' ? (
                exportResult.kind === 'zip' ? (
                  <Package className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <Globe className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                )
              ) : (
                <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1 text-foreground">
                <div className={exportResult.status === 'saved' ? '' : 'text-destructive'} data-testid="studio-export-message">
                  {exportText(exportResult)}
                </div>
                {exportResult.status === 'saved' && exportResult.savedTo ? (
                  <button
                    type="button"
                    onClick={() => void window.electronAPI?.showItemInFolder?.(exportResult.status === 'saved' ? exportResult.savedTo ?? '' : '')}
                    title={t('studio.showInFolder', 'Show in the file manager')}
                    className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] text-primary underline"
                    data-testid={`studio-${exportResult.kind}-open`}
                  >
                    <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                    {exportResult.savedTo}
                  </button>
                ) : null}
                {exportResult.status === 'failed' ? (
                  <TechnicalDetails
                    raw={[exportResult.raw, ...(exportResult.log ?? [])].filter(Boolean).join('\n')}
                    testId="studio-export-details"
                  />
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setExportResult(null)}
                title={t('studio.close', 'Close')}
                aria-label={t('studio.close', 'Close')}
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {ghResult ? (
            <div
              className="flex items-start gap-2 border-b border-border bg-muted px-3 py-2 text-xs"
              data-testid="studio-github-result"
            >
              <Github className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                {ghResult.mode === 'pushed' ? (
                  <div className="text-foreground">
                    {t('studio.pushed', 'Pushed to GitHub.')}{' '}
                    {ghResult.url ? (
                      <a
                        href={ghResult.url}
                        onClick={(event) => {
                          event.preventDefault();
                          void window.electronAPI?.openExternal?.(ghResult.url ?? '');
                        }}
                        className="font-medium text-primary underline"
                      >
                        {ghResult.url}
                      </a>
                    ) : (
                      t('studio.repoCreated', 'Repository created.')
                    )}
                  </div>
                ) : (
                  <div className="text-foreground" data-testid="studio-github-manual">
                    <div className="font-medium">{t('studio.github.notPushed', 'The automatic push did not complete.')}</div>
                    {ghResult.instructions && ghResult.instructions.length > 0 ? (
                      <>
                        <div className="mt-0.5">{t('studio.finishManually', 'Finish the push manually:')}</div>
                        {splitInstructions(ghResult.instructions).map((block, index) => (
                          <div key={index}>
                            {index > 0 ? <div className="mt-1">{t('studio.github.manualAlternative', 'Or, without the GitHub CLI, create the repository on github.com, then:')}</div> : null}
                            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded bg-background p-2 font-mono text-[11px] text-muted-foreground" data-testid="studio-github-commands">
                              {block.join('\n')}
                            </pre>
                          </div>
                        ))}
                      </>
                    ) : null}
                    <TechnicalDetails raw={ghResult.log} testId="studio-github-details" />
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setGhResult(null)}
                title={t('studio.dismiss', 'Dismiss')}
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
          <div className="min-h-0 flex-1">
            {/* `hidden` sur des enveloppes sans classe d'affichage : `.flex`/`.grid` l'emporteraient. */}
            <div id="studio-panel-preview" role="tabpanel" hidden={tab !== 'preview'} className="h-full min-h-0" data-testid="studio-panel-preview">
              <div className="flex h-full min-h-0 flex-col gap-1.5">
                {tree.length > 0 ? (
                  <StaticPreviewNotice mode={describePreviewMode(tree)} entry={previewEntry(tree)} />
                ) : null}
                <div className="min-h-0 flex-1">
                  <PreviewPane
                    url={previewUrl}
                    status={previewStatus}
                    onReload={onReloadPreview}
                    onOpenExternal={onOpenPreviewExternal}
                    onStart={onStartPreview}
                    {...(onVerifyPreview ? { onVerify: onVerifyPreview } : {})}
                    {...(previewSelect
                      ? {
                          selecting: previewSelect.selecting,
                          onToggleSelect: previewSelect.onToggle,
                          ...(previewSelect.onFrameLoad ? { onFrameLoad: previewSelect.onFrameLoad } : {}),
                        }
                      : {})}
                  />
                </div>
              </div>
            </div>
            <div id="studio-panel-code" role="tabpanel" hidden={tab !== 'code'} className="h-full min-h-0" data-testid="studio-panel-code">
              {/* Arbre : 240 px au plus, jamais plus de 40 % du panneau (fenêtre étroite : l'éditeur garde la place). */}
              <div className="grid h-full min-h-0 grid-cols-[minmax(140px,min(240px,40%))_minmax(0,1fr)]">
                <StudioFileTree
                  tree={tree}
                  activePath={activeFile ?? undefined}
                  onOpen={openInCode}
                  onCreate={onCreateEntry}
                  onRename={onRenameEntry}
                  onDelete={onDeleteEntry}
                  {...(lockedPaths ? { lockedPaths } : {})}
                  {...(onToggleLock ? { onToggleLock } : {})}
                />
                <div className="flex h-full min-h-0 min-w-0 flex-col">
                  {openTabs && openTabs.length > 0 ? (
                    <EditorTabs
                      tabs={openTabs}
                      activePath={activeFile}
                      onSelect={onOpenFile}
                      onClose={onCloseTab ?? (() => {})}
                    />
                  ) : null}
                  <div className="min-h-0 flex-1">
                    {activeFile ? (
                      // Une instance par fichier : la marque « modifié » et l'historique d'annulation ne passent
                      // pas d'un fichier à l'autre ; l'aller-retour Aperçu ↔ Code, lui, ne remonte rien.
                      <CodeEditorPane key={activeFile} path={activeFile} value={fileContent} onChange={onChangeFileContent} onSave={onSaveFile} />
                    ) : (
                      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
                        {t('studio.noFile', 'No file selected.')}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
            {tab === 'versions' ? (
              <div id="studio-panel-versions" role="tabpanel" className="h-full min-h-0">
                <StudioVersionsPane cwd={workingDir} refreshKey={versionsKey ?? 0} onRestored={onVersionRestored ?? onReloadPreview} />
              </div>
            ) : null}
            {tab === 'secrets' ? (
              <div id="studio-panel-secrets" role="tabpanel" className="h-full min-h-0">
                <StudioSecretsPane {...(workingDir ? { cwd: workingDir } : {})} {...(onSecretsChange ? { onChange: onSecretsChange } : {})} />
              </div>
            ) : null}
          </div>
      </section>
      <section className="flex shrink-0 flex-col border border-border bg-surface" data-testid="studio-drawer" data-state={drawerOpen ? 'open' : 'closed'}>
        <div className="flex h-8 shrink-0 items-center gap-1 px-1 text-xs">
          <div className="flex min-w-0 items-center gap-1" role="tablist" aria-label={t('studio.bottomPanel', 'Bottom panel')}>
            <button
              type="button"
              role="tab"
              aria-selected={drawerOpen && drawerTab === 'terminal'}
              aria-controls="studio-drawer-body"
              onClick={() => showDrawer('terminal')}
              data-testid="studio-bottom-terminal"
              className={drawerTabClass('terminal')}
            >
              <SquareTerminal className="h-3.5 w-3.5" aria-hidden="true" />
              {t('studio.terminal', 'Terminal')}
            </button>
            {consolePane ? (
              <button
                type="button"
                role="tab"
                aria-selected={drawerOpen && drawerTab === 'console'}
                aria-controls="studio-drawer-body"
                onClick={() => showDrawer('console')}
                data-testid="studio-bottom-console"
                className={drawerTabClass('console')}
              >
                <ScrollText className="h-3.5 w-3.5" aria-hidden="true" />
                {t('studio.console', 'Console')}
                {consolePane.browser.some((e) => e.level === 'error') ? <span className="h-1.5 w-1.5 rounded-full bg-red-500" aria-label={t('studio.consoleErrors', 'errors')} /> : null}
              </button>
            ) : null}
          </div>
          <button
            type="button"
            onClick={toggleDrawer}
            aria-expanded={drawerOpen}
            aria-controls="studio-drawer-body"
            title={drawerOpen ? t('studio.drawer.hide', 'Hide the bottom panel') : t('studio.drawer.show', 'Show the bottom panel')}
            aria-label={drawerOpen ? t('studio.drawer.hide', 'Hide the bottom panel') : t('studio.drawer.show', 'Show the bottom panel')}
            className="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
            data-testid="studio-drawer-toggle"
          >
            {drawerOpen ? <ChevronDown className="h-4 w-4" aria-hidden="true" /> : <ChevronUp className="h-4 w-4" aria-hidden="true" />}
          </button>
        </div>
        <div id="studio-drawer-body" hidden={!drawerOpen} className="h-[clamp(160px,30vh,280px)] min-h-0" data-testid="studio-drawer-body">
          {drawerMounted.terminal ? (
            <div hidden={drawerTab !== 'terminal'} className="h-full min-h-0">
              <TerminalPane output={terminalOutput} onInput={onTerminalInput} onClear={onClearTerminal} visible={drawerOpen && drawerTab === 'terminal'} />
            </div>
          ) : null}
          {consolePane && drawerMounted.console ? (
            <div hidden={drawerTab !== 'console'} className="h-full min-h-0">
              <StudioConsolePane {...consolePane} />
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );

  // bolt.new split: chat left, workbench right. Active whenever a project session
  // is driving App Studio (the chat replaces the top composer).
  if (chat) {
    return (
      <main className="flex h-full min-h-0 flex-col bg-background text-foreground" data-testid="studio-bolt">
        {onNewApp ? (
          <div className="flex shrink-0 items-center border-b border-border bg-surface px-2 py-1.5">
            <button
              type="button"
              onClick={onNewApp}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              title={t('studio.newAppTitle', 'Start a new app')}
              data-testid="studio-new-app"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {t('studio.newApp', 'New app')}
            </button>
          </div>
        ) : null}
        <BuildStatusStrip phase={buildPhase} elapsedMs={buildElapsedMs} error={buildError ?? null} note={buildNote} noteDetails={buildNoteDetails ?? null} problem={buildProblem ?? null} {...(onFixProblem ? { onFix: onFixProblem } : {})} onStop={onStopBuild} />
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(320px,380px)_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col border-r border-border bg-surface">
            {chat.plan ? <DevPlanCard plan={chat.plan} /> : null}
            <div className="min-h-0 flex-1">
              <StudioChatPanel
                messages={chat.messages}
                busy={chat.busy}
                suggestions={chat.suggestions}
                onSend={chat.onSend}
                onStop={chat.onStop}
                {...(chat.mode ? { mode: chat.mode } : {})}
                {...(chat.onModeChange ? { onModeChange: chat.onModeChange } : {})}
                {...(chat.onImplementPlan ? { onImplementPlan: chat.onImplementPlan } : {})}
                {...(chat.attachments ? { attachments: chat.attachments } : {})}
                {...(chat.onAttachImage ? { onAttachImage: chat.onAttachImage } : {})}
                {...(chat.notice !== undefined ? { notice: chat.notice } : {})}
                {...(chat.noticeDetails !== undefined ? { noticeDetails: chat.noticeDetails } : {})}
                {...(chat.contextPanel ? { contextPanel: chat.contextPanel } : {})}
                {...(chat.estimateTokens ? { estimateTokens: chat.estimateTokens } : {})}
                onOpenAttachment={openInCode}
              />
            </div>
            {chat.verifyReport ? (
              <div className="max-h-64 shrink-0 overflow-y-auto border-t border-border p-2">
                <VerifyReportCard report={chat.verifyReport} {...(onVerifyPreview ? { onRerun: onVerifyPreview } : {})} />
              </div>
            ) : null}
            {chat.changes && chat.changes.length > 0 ? (
              <div className="shrink-0 border-t border-border">
                <ChangedFilesStrip changes={chat.changes} onOpen={openInCode} />
              </div>
            ) : null}
          </div>
          {hasProject ? (
            workbench
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-center text-xs text-muted-foreground">
              {t('studio.filesPlaceholder', "Your app's files, code, and preview will appear here during generation.")}
            </div>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <StudioComposer templates={templates} onScaffold={onScaffold} onGenerateWithAI={onGenerateWithAI} onPrompt={onPrompt} busy={busy} workingDir={workingDir || destinationRoot || ''} seedPrompt={seedPrompt} />
      <BuildStatusStrip phase={buildPhase} elapsedMs={buildElapsedMs} error={buildError ?? null} note={buildNote} noteDetails={buildNoteDetails ?? null} problem={buildProblem ?? null} {...(onFixProblem ? { onFix: onFixProblem } : {})} onStop={onStopBuild} />
      {!hasProject ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-6">
          <div className="mx-auto max-w-3xl text-center">
            <PanelBottom className="mx-auto h-8 w-8 text-muted-foreground" aria-hidden="true" />
            <h2 className="mt-3 text-sm font-medium text-foreground">{t('studio.emptyTitle', 'What would you like to create?')}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(
                'studio.emptyHint',
                'Pick a type below (preview of what will be created) or describe your app above — the files, code, and preview will appear here.'
              )}
            </p>
          </div>
          <div className="mx-auto mt-5 w-full max-w-4xl">
            <TemplateGallery
              items={[...DEFAULT_TEMPLATES, ...EXTRA_GALLERY_ITEMS]}
              onSelect={(id) => {
                // Extra templates (vague Codex E) carry a full generation
                // prompt — seed it verbatim; built-ins keep the name+tagline.
                // Le texte posé dans le champ est lu par l'utilisateur : dans la langue de l'interface.
                const richPrompt = extraPromptById.get(id);
                if (richPrompt) {
                  setSeedPrompt(t(`studio.templateGallery.extraPrompts.${id}`, richPrompt));
                  return;
                }
                const item = DEFAULT_TEMPLATES.find((template) => template.id === id);
                if (item) {
                  // Le texte posé dans le champ est lu par l'utilisateur : même langue que la galerie.
                  const name = t(`studio.templateGallery.items.${item.id}.name`, item.name);
                  const tagline = t(`studio.templateGallery.items.${item.id}.tagline`, item.tagline);
                  setSeedPrompt(`${name} — ${tagline}`);
                }
              }}
            />
          </div>
          <StudioProjectHistory />
        </div>
      ) : (
        workbench
      )}
    </main>
  );
}
