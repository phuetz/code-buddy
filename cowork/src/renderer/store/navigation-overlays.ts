/**
 * Surcouches et navigation (plan Cowork 2.4, étape E7, reprise 3).
 *
 * Règle : une navigation, quelle qu'en soit l'origine (rail, Ctrl K, raccourci, lien interne, ancien
 * identifiant, IPC, nav-server), doit MONTRER la destination. Elle ferme donc Réglages et toutes les
 * surcouches transitoires (modales, tiroirs, panneaux plein écran) qui la recouvriraient.
 *
 * Chaque drapeau `show*` booléen du store est classé ici, soit fermé par la navigation, soit conservé
 * pour une raison écrite. Un test énumère l'état du store et refuse tout drapeau non classé : un futur
 * panneau ne peut pas échapper à la règle en silence.
 *
 * Module pur, sans store ni React.
 */

/** Fermés à chaque navigation vers une destination. */
export const NAVIGATION_CLOSES = [
  // Page Réglages (par-dessus le shell, App.tsx).
  'showSettings',
  // Modales et boîtes de dialogue.
  'showCommandPalette',
  'showShortcutsDialog',
  'showGlobalSearch',
  'showSessionPrune',
  'showResumeChooser',
  'showFocusView',
  'showSnippetsLibrary',
  'showPersonaSwitcher',
  'showTestRunner',
  'showOneClickDeploy',
  'showOrchestratorLauncher',
  'showFleetCommandCenter',
  'showClawMigration',
  'showHelpDocs',
  'showOnboardingTour',
  // Tiroirs et panneaux latéraux.
  'showConversationHistory',
  'showMemoryEditor',
  'showActivityFeed',
  'showFileActivity',
  'showSessionInsights',
  'showBookmarksPanel',
  'showLiveLauncher',
  'showNotificationCenter',
  'showFleetPanel',
  // Panneaux plein écran de l'ancien shell et des Labs.
  'showEvolutionPanel',
  'showKnowledgePanel',
  'showSciencePanel',
  'showSkillsManager',
  'showKanban',
  'showMissionBoard',
  'showDesktopSnapshot',
  'showTeamPanel',
  'showWorkflowProPanel',
  'showLessonCandidatePanel',
  'showUserModelPanel',
  'showSpecPanel',
  'showMobileSupervisionPanel',
  'showIdentityPanel',
  'showDevicePanel',
  'showChannelsPanel',
  'showLessonsGraph',
  'showCompanionPanel',
  // Anciennement état local d'App.tsx, remontés dans le store pour obéir à la même règle.
  'showSubAgentDashboard',
  'showDiagnostics',
  'showBtwQuickAsk',
  // Volet vocal de la barre de titre, anciennement état local de `VoiceOverlayButton` (reprise 4).
  'showVoiceChatOverlay',
] as const;

/** Conservés par la navigation, chacun avec sa raison. */
export const NAVIGATION_KEEPS: Readonly<Record<string, string>> = {
  showFlightPlan: 'préférence d’affichage persistée (plan de vol), pas une surcouche',
  showStudioPreview: 'préférence d’affichage d’App Studio, pas une surcouche',
  showAutonomyPanel: 'onglet ancré dans l’espace de conversation (rc-dock), ne recouvre aucune destination',
  showReasoningViewer: 'onglet ancré dans l’espace de conversation (rc-dock), ne recouvre aucune destination',
  showConfigModal: 'configuration obligatoire du fournisseur : flux bloquant, ne se ferme pas par navigation',
  showEnrollmentDialog: 'enrôlement d’appareil en cours : flux bloquant',
  showModelInstallDialog: 'installation de modèle en cours : flux bloquant',
  showComputerUseOverlay: 'opération de l’agent en cours sur l’ordinateur : reflète un état, pas une navigation',
  showBrowserOperatorOverlay: 'opération de l’agent en cours dans le navigateur : reflète un état, pas une navigation',
};

export type NavigationOverlayFlag = (typeof NAVIGATION_CLOSES)[number];

/**
 * État de surcouche qui n'est PAS un drapeau `show*` booléen (reprise 4) : la navigation le remet à
 * `null`. Dialogue d'export (anciennement état local d'`ExportDialogHost`), aperçu de fichier et
 * artefact, deux tiroirs `fixed` à droite montés par App.tsx quand aucune session n'est active.
 */
export const NAVIGATION_RESETS = {
  exportSessionId: null,
  previewFilePath: null,
  activeArtifact: null,
} as const;

export type NavigationResetKey = keyof typeof NAVIGATION_RESETS;

/**
 * Avec une session active dans le nouveau shell, l'aperçu et l'artefact ne sont plus des tiroirs
 * d'App.tsx : ils vivent DANS la conversation (rail d'aperçu de Fils). La navigation les conserve
 * alors, sinon passer de Fils/Chat à Plan puis revenir viderait l'aperçu.
 */
export const DOCKED_WITH_SESSION: readonly NavigationResetKey[] = ['previewFilePath', 'activeArtifact'];

/**
 * Patch qui ferme les surcouches ouvertes (seules les clés à `true` sont écrites, pour ne pas
 * réveiller inutilement les abonnés). `keep` laisse une surcouche ouverte : Réglages quand une
 * ancienne valeur (`assistant`, `capabilities`) l'ouvre justement.
 */
export function closeOverlaysPatch(
  state: object,
  keep: readonly NavigationOverlayFlag[] = [],
  options: { docked?: boolean } = {},
): Partial<Record<NavigationOverlayFlag, false> & Record<NavigationResetKey, null>> {
  const current = state as Partial<Record<NavigationOverlayFlag | NavigationResetKey, unknown>>;
  const patch: Partial<Record<NavigationOverlayFlag, false> & Record<NavigationResetKey, null>> = {};
  for (const flag of NAVIGATION_CLOSES) {
    if (current[flag] === true && !keep.includes(flag)) patch[flag] = false;
  }
  for (const key of Object.keys(NAVIGATION_RESETS) as NavigationResetKey[]) {
    if (options.docked && DOCKED_WITH_SESSION.includes(key)) continue;
    if (current[key] != null) patch[key] = null;
  }
  return patch;
}
