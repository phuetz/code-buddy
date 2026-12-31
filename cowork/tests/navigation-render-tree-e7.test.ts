/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — reprise 4 : contrat de l'ARBRE DE RENDU du chrome.
 *
 * La reprise 3 classait les drapeaux `show*` du store. La 4e contre-revue a montré que ce n'était pas
 * l'inventaire des surcouches : le dialogue d'export vivait en état React local d'`ExportDialogHost`,
 * monté en permanence par App.tsx, et restait par-dessus la destination après Ctrl K. Même cas pour le
 * volet vocal de la barre de titre (état local, ouvert par un événement fenêtre), et pour deux
 * tiroirs pilotés par des valeurs du store qui ne sont pas des `show*` (`previewFilePath`,
 * `activeArtifact`).
 *
 * Ce test énumère donc CE QUI EST MONTÉ : chaque composant du `return` d'App.tsx et de la barre de
 * titre du nouveau shell doit être classé ici, à la main, avec la clé qui le pilote. Un composant
 * ajouté demain sans classement fait échouer la suite. Les clés « fermées » doivent être fermées ou
 * remises à zéro par la navigation (`NAVIGATION_CLOSES` / `NAVIGATION_RESETS`), et figurer dans le
 * source qui les lit (App.tsx ou le fichier indiqué) : le classement ne peut pas être inventé.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { useAppStore } from '../src/renderer/store';
import * as overlays from '../src/renderer/store/navigation-overlays';

const R = path.resolve(__dirname, '../src/renderer');
const read = (rel: string) => fs.readFileSync(path.join(R, rel), 'utf8');
const appSource = read('App.tsx');

// Lu dynamiquement : sur la tête 7aace44e40, `NAVIGATION_RESETS` n'existe pas encore et le test doit
// échouer hôte par hôte, pas à l'import.
const NAV = overlays as unknown as { NAVIGATION_CLOSES: readonly string[]; NAVIGATION_KEEPS: Record<string, string>; NAVIGATION_RESETS?: Record<string, null> };
const closedKeys = new Set<string>([...NAV.NAVIGATION_CLOSES, ...Object.keys(NAV.NAVIGATION_RESETS ?? {})]);
const storeState = useAppStore.getState() as unknown as Record<string, unknown>;

type Entry =
  /** Sans rendu propre (frontières d'erreur, Suspense, panneaux redimensionnables). */
  | { kind: 'structure' }
  /** Contenu principal ou chrome : le shell lui-même, ses barres, l'ancien shell (E13). */
  | { kind: 'shell'; note: string }
  /** Surcouche que la navigation ferme : `key` doit être fermée ou remise à zéro par `navigate()`. */
  | { kind: 'closes'; key: string; file?: string }
  /** Surcouche volontairement conservée par la navigation, avec sa raison. */
  | { kind: 'keeps'; key: string; file?: string; reason: string }
  /** Rendu qui ne peut pas recouvrir la destination : aucune couche `fixed inset-0` dans son fichier. */
  | { kind: 'non-covering'; file: string; reason: string };

/** Classement écrit à la main de CHAQUE composant monté par le `return` d'App.tsx. */
const APP_TREE: Record<string, Entry> = {
  Group: { kind: 'structure' },
  Panel: { kind: 'structure' },
  PanelErrorBoundary: { kind: 'structure' },
  Suspense: { kind: 'structure' },
  Titlebar: { kind: 'shell', note: 'barre de titre ; ses hôtes sont classés dans TITLEBAR_TREE' },
  TopMenuBar: { kind: 'shell', note: 'ancien shell seulement (`!newShellEnabled`), retiré en E13' },
  ShellNavigation: { kind: 'shell', note: 'ancien shell seulement (`!newShellEnabled`), retiré en E13' },
  NewShell: { kind: 'shell', note: 'le shell à cinq destinations' },
  DockWorkspace: { kind: 'shell', note: 'contenu de l’ancien shell (`!newShellEnabled`)' },
  SettingsPanel: { kind: 'closes', key: 'showSettings' },
  ExportDialogHost: { kind: 'closes', key: 'exportSessionId', file: 'components/ExportDialogHost.tsx' },
  EvolutionPanel: { kind: 'closes', key: 'showEvolutionPanel' },
  KnowledgePanel: { kind: 'closes', key: 'showKnowledgePanel' },
  SciencePanel: { kind: 'closes', key: 'showSciencePanel' },
  HelpDocs: { kind: 'closes', key: 'showHelpDocs' },
  WorkflowProPanel: { kind: 'closes', key: 'showWorkflowProPanel' },
  PermissionDialog: { kind: 'keeps', key: 'pendingPermission', reason: 'l’agent attend une autorisation : fermer la demande la perdrait ; flux bloquant' },
  SudoPasswordDialog: { kind: 'keeps', key: 'pendingSudoPassword', reason: 'l’agent attend un mot de passe administrateur : flux bloquant' },
  OnboardingWizard: { kind: 'keeps', key: 'showOnboarding', reason: 'assistant de premier lancement (état local d’App) : flux bloquant, la navigation ne le saute pas' },
  SubAgentDashboard: { kind: 'closes', key: 'showSubAgentDashboard' },
  DiagnosticsPanel: { kind: 'closes', key: 'showDiagnostics' },
  BtwQuickAsk: { kind: 'closes', key: 'showBtwQuickAsk' },
  ConfigModal: { kind: 'keeps', key: 'showConfigModal' , reason: 'configuration obligatoire du fournisseur : flux bloquant' },
  SandboxSetupDialog: { kind: 'keeps', key: 'sandboxSetupProgress', reason: 'installation du bac à sable en cours : flux bloquant' },
  SandboxSyncToast: { kind: 'non-covering', file: 'components/SandboxSyncToast.tsx', reason: 'toast en coin, disparaît seul' },
  GlobalNoticeToast: { kind: 'non-covering', file: 'components/GlobalNoticeToast.tsx', reason: 'bandeau de notification en haut' },
  GlobalDictationOverlay: { kind: 'non-covering', file: 'components/GlobalDictationOverlay.tsx', reason: 'pastille `pointer-events-none` de dictée système' },
  UpdateNotification: { kind: 'non-covering', file: 'components/UpdateNotification.tsx', reason: 'bannière de mise à jour' },
  CommandPalette: { kind: 'closes', key: 'showCommandPalette' },
  KeyboardShortcutsDialog: { kind: 'closes', key: 'showShortcutsDialog' },
  GlobalSearchDialog: { kind: 'closes', key: 'showGlobalSearch' },
  SessionPruneDialog: { kind: 'closes', key: 'showSessionPrune', file: 'components/SessionPruneDialog.tsx' },
  FilePreviewPane: { kind: 'closes', key: 'previewFilePath', file: 'components/FilePreviewPane.tsx' },
  ArtifactPanel: { kind: 'closes', key: 'activeArtifact', file: 'components/ArtifactPanel.tsx' },
  ComputerUseOverlay: { kind: 'keeps', key: 'showComputerUseOverlay', file: 'components/ComputerUseOverlay.tsx', reason: 'opération de l’agent en cours sur l’ordinateur ; panneau de coin' },
  BrowserOperatorOverlay: { kind: 'keeps', key: 'showBrowserOperatorOverlay', file: 'components/BrowserOperatorOverlay.tsx', reason: 'opération de l’agent en cours dans le navigateur ; panneau de coin' },
  ApprovalDialog: { kind: 'keeps', key: 'pendingApprovals', file: 'components/ApprovalDialog.tsx', reason: 'un workflow attend une approbation : flux bloquant' },
  ActivityFeed: { kind: 'closes', key: 'showActivityFeed' },
  FileActivityPanel: { kind: 'closes', key: 'showFileActivity' },
  SessionInsightsPanel: { kind: 'closes', key: 'showSessionInsights' },
  SessionResumeDialog: { kind: 'closes', key: 'showResumeChooser' },
  FocusView: { kind: 'closes', key: 'showFocusView' },
  BookmarksPanel: { kind: 'closes', key: 'showBookmarksPanel', file: 'components/BookmarksPanel.tsx' },
  SnippetsLibrary: { kind: 'closes', key: 'showSnippetsLibrary', file: 'components/SnippetsLibrary.tsx' },
  PersonaSwitcherDialog: { kind: 'closes', key: 'showPersonaSwitcher' },
  TestRunnerWrapper: { kind: 'closes', key: 'showTestRunner' },
  OneClickDeployDialog: { kind: 'closes', key: 'showOneClickDeploy' },
  MemoryPanel: { kind: 'closes', key: 'showMemoryEditor' },
  LiveLauncherPanel: { kind: 'closes', key: 'showLiveLauncher' },
  NotificationToastContainer: { kind: 'non-covering', file: 'components/NotificationToast.tsx', reason: 'pile de toasts `pointer-events-none` en haut à droite' },
  NotificationCenter: { kind: 'closes', key: 'showNotificationCenter', file: 'store/selectors.ts' },
  EnrollmentDialog: { kind: 'keeps', key: 'showEnrollmentDialog', reason: 'enrôlement d’appareil en cours : flux bloquant' },
  ModelInstallDialog: { kind: 'keeps', key: 'showModelInstallDialog', file: 'components/ModelInstallDialog.tsx', reason: 'installation de modèle en cours : flux bloquant' },
  OrchestratorLauncher: { kind: 'closes', key: 'showOrchestratorLauncher', file: 'components/OrchestratorLauncher.tsx' },
  FleetPanel: { kind: 'closes', key: 'showFleetPanel', file: 'components/FleetPanel.tsx' },
  FleetCommandCenterWrapper: { kind: 'closes', key: 'showFleetCommandCenter' },
  SkillsManagerPage: { kind: 'closes', key: 'showSkillsManager' },
  TeamWrapper: { kind: 'closes', key: 'showTeamPanel' },
  LessonCandidatePanel: { kind: 'closes', key: 'showLessonCandidatePanel', file: 'components/LessonCandidatePanel.tsx' },
  UserModelPanel: { kind: 'closes', key: 'showUserModelPanel', file: 'components/UserModelPanel.tsx' },
  SpecPanel: { kind: 'closes', key: 'showSpecPanel', file: 'components/SpecPanel.tsx' },
  MobileSupervisionPanel: { kind: 'closes', key: 'showMobileSupervisionPanel', file: 'components/MobileSupervisionPanel.tsx' },
  IdentityPanel: { kind: 'closes', key: 'showIdentityPanel', file: 'components/IdentityPanel.tsx' },
  DevicePanel: { kind: 'closes', key: 'showDevicePanel', file: 'components/DevicePanel.tsx' },
  ChannelsPanel: { kind: 'closes', key: 'showChannelsPanel', file: 'components/ChannelsPanel.tsx' },
  CompanionWrapper: { kind: 'closes', key: 'showCompanionPanel' },
  ClawMigrationWrapper: { kind: 'closes', key: 'showClawMigration' },
  KanbanWrapper: { kind: 'closes', key: 'showKanban' },
  MissionBoardWrapper: { kind: 'closes', key: 'showMissionBoard' },
  DesktopSnapshotWrapper: { kind: 'closes', key: 'showDesktopSnapshot' },
};

/** Barre de titre du nouveau shell (`ShellTitlebar`) : icônes et hôtes qu'elle monte. */
const TITLEBAR_TREE: Record<string, Entry> = {
  Search: { kind: 'structure' },
  Bell: { kind: 'structure' },
  Minus: { kind: 'structure' },
  Square: { kind: 'structure' },
  X: { kind: 'structure' },
  VoiceOverlayButton: { kind: 'closes', key: 'showVoiceChatOverlay', file: 'components/Titlebar.tsx' },
};

/** Clés conservées qui ne sont pas des drapeaux `show*` du store (leur raison est dans la table). */
const KEPT_NON_FLAGS = new Set(['pendingPermission', 'pendingSudoPassword', 'showOnboarding', 'sandboxSetupProgress', 'pendingApprovals']);

function mountedIn(source: string): string[] {
  return [...new Set([...source.matchAll(/<([A-Z][A-Za-z0-9]*)\b/g)].map((m) => m[1]!))].sort();
}

const appReturn = appSource.slice(appSource.indexOf('  return (\n    <div\n      className="h-full w-full'), appSource.indexOf('export default App;'));
const titlebarStart = read('components/Titlebar.tsx').indexOf('function ShellTitlebar');
const titlebarBody = read('components/Titlebar.tsx').slice(titlebarStart, read('components/Titlebar.tsx').indexOf('\n}\n', titlebarStart));

function check(name: string, entry: Entry, source: string) {
  if (entry.kind === 'closes') {
    expect(closedKeys.has(entry.key), `${name} : « ${entry.key} » n’est ni fermé ni remis à zéro par la navigation`).toBe(true);
    expect(entry.key in storeState, `${name} : « ${entry.key} » n’est pas une clé du store`).toBe(true);
    expect((entry.file ? read(entry.file) : source).includes(entry.key), `${name} : « ${entry.key} » absent de ${entry.file ?? 'son hôte'}`).toBe(true);
  } else if (entry.kind === 'keeps') {
    expect(entry.key in NAV.NAVIGATION_KEEPS || KEPT_NON_FLAGS.has(entry.key), `${name} : conservation non déclarée`).toBe(true);
    expect(entry.reason.length, name).toBeGreaterThan(20);
    expect((entry.file ? read(entry.file) : appSource).includes(entry.key), `${name} : « ${entry.key} » absent de son source`).toBe(true);
  } else if (entry.kind === 'non-covering') {
    expect(read(entry.file), `${name} : une couche plein écran contredit « non recouvrant »`).not.toMatch(/fixed inset-0/);
  }
}

describe('E7 reprise 4 — contrat de l’arbre de rendu du chrome', () => {
  it('l’extraction du return d’App.tsx et de ShellTitlebar ne tourne pas à vide', () => {
    expect(mountedIn(appReturn).length).toBeGreaterThan(50);
    expect(mountedIn(appReturn)).toContain('ExportDialogHost');
    expect(mountedIn(titlebarBody)).toContain('VoiceOverlayButton');
  });

  it('chaque composant monté par App.tsx est classé, et le classement ne cite aucun absent', () => {
    expect(mountedIn(appReturn).filter((n) => !(n in APP_TREE)), 'montés mais non classés').toEqual([]);
    expect(Object.keys(APP_TREE).filter((n) => !mountedIn(appReturn).includes(n)), 'classés mais plus montés').toEqual([]);
  });

  it('chaque composant monté par la barre de titre du nouveau shell est classé', () => {
    expect(mountedIn(titlebarBody).filter((n) => !(n in TITLEBAR_TREE)), 'montés mais non classés').toEqual([]);
  });

  it.each(Object.entries(APP_TREE))('App.tsx — %s : la navigation le traite comme classé', (name, entry) => {
    check(name, entry, appSource);
  });

  it.each(Object.entries(TITLEBAR_TREE))('Barre de titre — %s : la navigation le traite comme classé', (name, entry) => {
    check(name, entry, titlebarBody);
  });

  it('tout hôte ouvert par un événement fenêtre `cowork:open-*` passe par le store, jamais par un état local', () => {
    const hosts: Record<string, string> = {};
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && fs.readFileSync(p, 'utf8').includes("addEventListener('cowork:open-")) hosts[path.relative(R, p)] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(R);
    const expected: Record<string, string> = {
      [path.join('components', 'ExportDialogHost.tsx')]: 'setExportSessionId',
      [path.join('components', 'Titlebar.tsx')]: 'setShowVoiceChatOverlay',
    };
    expect(Object.keys(hosts).sort()).toEqual(Object.keys(expected).sort());
    for (const [file, setter] of Object.entries(expected)) expect(hosts[file], file).toContain(setter);
  });

  it('chrome du nouveau shell hors destination : menu de thème refermé au changement de destination, barre d’état sans couche plein écran', () => {
    expect(read('components/NewShell.tsx')).toMatch(/useEffect\(\(\) => setThemePickerOpen\(false\), \[view, section\]\)/);
    expect(read('components/shell/StatusBar.tsx')).not.toMatch(/fixed inset-0/);
  });
});
